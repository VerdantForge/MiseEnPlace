import { createClient, type EmailOtpType } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
const SUPABASE_AUTH_BASE_URL = `${SUPABASE_URL}/auth/v1`;

const RESET_PASSWORD_PATH = "/reset-password";
const FORGOT_PASSWORD_PATH = "/forgot-password";
const ACCOUNT_PATH = "/account";
const AUTHORIZE_PATH = "/authorize";
const AUTH_RETURN_KEY = "mcp_auth_return_authorization_id";
const RECOVERY_PENDING_KEY = "mcp_auth_password_recovery";
const MIN_PASSWORD_LENGTH = 6;

// Capture callback parameters before the Auth client consumes and strips them.
const BOOT_AUTH_PARAMS = readAuthParams(window.location.href);
const BOOT_PATH = normalizePath(window.location.pathname);

// ---------------------------------------------------------------------------
// Types (mirroring the Supabase Auth OAuth API responses)
// ---------------------------------------------------------------------------

interface AuthorizationDetails {
  authorization_id?: string;
  redirect_uri?: string;
  client?: {
    id?: string;
    name?: string;
    uri?: string;
    logo_uri?: string;
  };
  user?: {
    id?: string;
    email?: string;
  };
  scope?: string;
  /** Present when the authorization is already approved — redirect immediately */
  redirect_url?: string;
}

interface ConsentResponse {
  redirect_url?: string;
}

type ConsentAction = "approve" | "deny";

interface AuthUrlParams {
  code: string | null;
  tokenHash: string | null;
  type: string | null;
  error: string | null;
  errorDescription: string | null;
}

// ---------------------------------------------------------------------------
// Supabase client (singleton)
// ---------------------------------------------------------------------------

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, storageKey: "mcp_auth" },
});

let passwordRecoveryEvent = false;

supabase.auth.onAuthStateChange((event) => {
  if (event === "PASSWORD_RECOVERY") {
    passwordRecoveryEvent = true;
  }
});

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const app = document.getElementById("app")!;

function setTitle(title: string) {
  document.title = `${title} — MiseEnPlace`;
}

function renderError(message: string) {
  setTitle("Error");
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP</p>
    <h1>Authorization error</h1>
    <p class="error">${escapeHtml(message)}</p>
  `;
}

function renderEnvError() {
  renderError(
    "Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. " +
    "Copy site/.env.example to site/.env and fill in the values.",
  );
}

function authNav(options: { authorizationId?: string; includeForgot?: boolean } = {}) {
  const forgotHref = options.authorizationId
    ? `${FORGOT_PASSWORD_PATH}?authorization_id=${encodeURIComponent(options.authorizationId)}`
    : FORGOT_PASSWORD_PATH;
  const accountHref = options.authorizationId
    ? `${ACCOUNT_PATH}?authorization_id=${encodeURIComponent(options.authorizationId)}`
    : ACCOUNT_PATH;

  return `
    <p class="form-links">
      ${options.includeForgot === false ? "" : `<a href="${forgotHref}">Forgot password?</a>`}
      <a href="${accountHref}">Change password</a>
    </p>
  `;
}

function renderSignIn(authorizationId: string, errorMessage?: string) {
  setTitle("Sign in to continue");
  rememberAuthorizationId(authorizationId);
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · OAuth consent</p>
    <h1>Sign in to continue</h1>
    <p>Sign in with your Supabase account to review and approve this authorization request.</p>
    ${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ""}
    <form id="sign-in-form" class="stack-form">
      <input type="hidden" name="authorization_id" value="${escapeHtml(authorizationId)}" />
      <label class="field">
        <span>Email</span>
        <input type="email" name="email" autocomplete="email" required />
      </label>
      <label class="field">
        <span>Password</span>
        <input type="password" name="password" autocomplete="current-password" required />
      </label>
      <button type="submit">Sign in</button>
    </form>
    ${authNav({ authorizationId })}
    <footer>
      After sign-in, this page will resume the pending authorization request.
    </footer>
  `;

  document.getElementById("sign-in-form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const email = (form.elements.namedItem("email") as HTMLInputElement).value;
    const password = (form.elements.namedItem("password") as HTMLInputElement).value;
    handleSignIn(authorizationId, email, password);
  });
}

function renderConsent(details: AuthorizationDetails, authorizationId: string) {
  const scopes = details.scope?.split(/\s+/).filter(Boolean) ?? [];
  const clientName = details.client?.name ?? "Unknown application";
  const clientUri = details.client?.uri;
  const userEmail = details.user?.email ?? "Unknown user";
  const redirectUri = details.redirect_uri ?? "Unknown redirect URI";

  setTitle(`Authorize ${clientName}`);
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · OAuth consent</p>
    <h1>Authorize ${escapeHtml(clientName)}</h1>
    <p>This application is requesting access to your MiseEnPlace MCP server through Supabase Auth.</p>
    <div id="consent-error"></div>
    <dl>
      <dt>Signed in as</dt>
      <dd>${escapeHtml(userEmail)}</dd>
      <dt>Redirect URI</dt>
      <dd>${escapeHtml(redirectUri)}</dd>
      <dt>Application URL</dt>
      <dd>${clientUri ? escapeHtml(clientUri) : "Not provided"}</dd>
    </dl>
    <section>
      <h2>Requested scopes</h2>
      <ul>
        ${scopes.length > 0
          ? scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("")
          : "<li>No scopes were requested.</li>"}
      </ul>
    </section>
    <form id="consent-form">
      <button type="submit" name="action" value="approve">Approve access</button>
      <button type="button" id="deny-btn">Deny</button>
    </form>
    ${authNav({ authorizationId, includeForgot: false })}
    <footer>
      This page delegates OAuth state handling to Supabase Auth.
    </footer>
  `;

  document.getElementById("consent-form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    handleConsent(authorizationId, "approve");
  });

  document.getElementById("deny-btn")!.addEventListener("click", () => {
    handleConsent(authorizationId, "deny");
  });
}

function renderForgotPassword(options: {
  authorizationId?: string;
  errorMessage?: string;
  successMessage?: string;
} = {}) {
  setTitle("Forgot password");
  if (options.authorizationId) rememberAuthorizationId(options.authorizationId);

  const backHref = options.authorizationId
    ? `${AUTHORIZE_PATH}?authorization_id=${encodeURIComponent(options.authorizationId)}`
    : ACCOUNT_PATH;

  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · Account</p>
    <h1>Forgot password</h1>
    <p>Enter the email for your account. If it matches an existing user, we will send a reset link.</p>
    ${options.errorMessage ? `<p class="error">${escapeHtml(options.errorMessage)}</p>` : ""}
    ${options.successMessage ? `<p class="success">${escapeHtml(options.successMessage)}</p>` : ""}
    <form id="forgot-password-form" class="stack-form">
      <label class="field">
        <span>Email</span>
        <input type="email" name="email" autocomplete="email" required />
      </label>
      <button type="submit">Send reset link</button>
    </form>
    <p class="form-links">
      <a href="${backHref}">Back to sign in</a>
      <a href="${ACCOUNT_PATH}">Change password</a>
    </p>
  `;

  document.getElementById("forgot-password-form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const email = (form.elements.namedItem("email") as HTMLInputElement).value.trim();
    handleForgotPassword(email, options.authorizationId);
  });
}

function renderResetPassword(options: {
  email?: string;
  errorMessage?: string;
  successMessage?: string;
  hideForm?: boolean;
} = {}) {
  setTitle("Choose a new password");
  const showForm = !options.successMessage && !options.hideForm;
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · Account</p>
    <h1>Choose a new password</h1>
    <p>${options.email
      ? `Set a new password for ${escapeHtml(options.email)}.`
      : "Set a new password for your account."}</p>
    ${options.errorMessage ? `<p class="error">${escapeHtml(options.errorMessage)}</p>` : ""}
    ${options.successMessage ? `<p class="success">${escapeHtml(options.successMessage)}</p>` : ""}
    ${options.successMessage ? renderPostPasswordActions() : ""}
    ${showForm ? `
      <form id="reset-password-form" class="stack-form">
        <label class="field">
          <span>New password</span>
          <input type="password" name="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required />
        </label>
        <label class="field">
          <span>Confirm new password</span>
          <input type="password" name="confirm" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required />
        </label>
        <button type="submit">Update password</button>
      </form>
    ` : ""}
    <p class="form-links">
      <a href="${FORGOT_PASSWORD_PATH}">Request a new reset link</a>
    </p>
  `;

  const form = document.getElementById("reset-password-form");
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const current = e.currentTarget as HTMLFormElement;
    const password = (current.elements.namedItem("password") as HTMLInputElement).value;
    const confirm = (current.elements.namedItem("confirm") as HTMLInputElement).value;
    handlePasswordUpdate({
      password,
      confirm,
      mode: "recovery",
      email: options.email,
    });
  });
}

function renderAccountSignIn(errorMessage?: string) {
  setTitle("Sign in");
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · Account</p>
    <h1>Sign in to manage your password</h1>
    <p>Sign in with your email and password to set or rotate your password without sending an email.</p>
    ${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ""}
    <form id="account-sign-in-form" class="stack-form">
      <label class="field">
        <span>Email</span>
        <input type="email" name="email" autocomplete="email" required />
      </label>
      <label class="field">
        <span>Password</span>
        <input type="password" name="password" autocomplete="current-password" required />
      </label>
      <button type="submit">Sign in</button>
    </form>
    ${authNav()}
  `;

  document.getElementById("account-sign-in-form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const email = (form.elements.namedItem("email") as HTMLInputElement).value;
    const password = (form.elements.namedItem("password") as HTMLInputElement).value;
    handleAccountSignIn(email, password);
  });
}

function renderChangePassword(options: {
  email?: string;
  errorMessage?: string;
  successMessage?: string;
} = {}) {
  setTitle("Change password");
  app.innerHTML = `
    <p class="muted">MiseEnPlace MCP · Account</p>
    <h1>Change password</h1>
    <p>${options.email
      ? `Signed in as ${escapeHtml(options.email)}. Choose a new password for this account.`
      : "Choose a new password for the signed-in account."}</p>
    ${options.errorMessage ? `<p class="error">${escapeHtml(options.errorMessage)}</p>` : ""}
    ${options.successMessage ? `<p class="success">${escapeHtml(options.successMessage)}</p>` : ""}
    ${options.successMessage ? renderPostPasswordActions() : `
      <form id="change-password-form" class="stack-form">
        <label class="field">
          <span>Current password</span>
          <input type="password" name="current_password" autocomplete="current-password" />
          <span class="muted">Leave blank if this account does not have a password yet.</span>
        </label>
        <label class="field">
          <span>New password</span>
          <input type="password" name="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required />
        </label>
        <label class="field">
          <span>Confirm new password</span>
          <input type="password" name="confirm" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required />
        </label>
        <button type="submit">Update password</button>
      </form>
    `}
    <p class="form-links">
      <button type="button" id="sign-out-btn">Sign out</button>
      <a href="${FORGOT_PASSWORD_PATH}">Forgot password?</a>
    </p>
  `;

  const form = document.getElementById("change-password-form");
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const current = e.currentTarget as HTMLFormElement;
    const currentPassword = (current.elements.namedItem("current_password") as HTMLInputElement).value;
    const password = (current.elements.namedItem("password") as HTMLInputElement).value;
    const confirm = (current.elements.namedItem("confirm") as HTMLInputElement).value;
    handlePasswordUpdate({
      password,
      confirm,
      currentPassword,
      mode: "signed-in",
      email: options.email,
    });
  });

  document.getElementById("sign-out-btn")?.addEventListener("click", async () => {
    await supabase.auth.signOut();
    clearAuthorizationId();
    renderAccountSignIn("You have been signed out.");
  });
}

function renderPostPasswordActions() {
  const authorizationId = readRememberedAuthorizationId();
  const continueHref = authorizationId
    ? `${AUTHORIZE_PATH}?authorization_id=${encodeURIComponent(authorizationId)}`
    : ACCOUNT_PATH;
  const continueLabel = authorizationId ? "Continue authorization" : "Back to account";

  return `
    <p class="form-links">
      <a class="button-link" href="${continueHref}">${continueLabel}</a>
    </p>
  `;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// URL / session helpers
// ---------------------------------------------------------------------------

function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function readAuthParams(href: string): AuthUrlParams {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);
  const pick = (key: string) => url.searchParams.get(key) ?? hash.get(key);

  return {
    code: pick("code"),
    tokenHash: pick("token_hash"),
    type: pick("type"),
    error: pick("error"),
    errorDescription: pick("error_description"),
  };
}

function passwordResetRedirectTo(): string {
  return `${window.location.origin}${RESET_PASSWORD_PATH}`;
}

function rememberAuthorizationId(authorizationId: string) {
  sessionStorage.setItem(AUTH_RETURN_KEY, authorizationId);
}

function readRememberedAuthorizationId(): string | null {
  return sessionStorage.getItem(AUTH_RETURN_KEY);
}

function clearAuthorizationId() {
  sessionStorage.removeItem(AUTH_RETURN_KEY);
}

function currentAuthorizationId(): string | undefined {
  const fromQuery = new URLSearchParams(window.location.search).get("authorization_id") ?? undefined;
  if (fromQuery) {
    rememberAuthorizationId(fromQuery);
    return fromQuery;
  }
  return undefined;
}

function stripAuthCallbackParams() {
  const url = new URL(window.location.href);
  for (const key of ["code", "token_hash", "type", "error", "error_code", "error_description"]) {
    url.searchParams.delete(key);
  }
  url.hash = "";
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", next);
}

function validateNewPassword(password: string, confirm: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password !== confirm) {
    return "Passwords do not match.";
  }
  return null;
}

function isRecoveryLanding(): boolean {
  return (
    passwordRecoveryEvent ||
    BOOT_AUTH_PARAMS.type === "recovery" ||
    BOOT_PATH === RESET_PASSWORD_PATH ||
    sessionStorage.getItem(RECOVERY_PENDING_KEY) === "1"
  );
}

// ---------------------------------------------------------------------------
// Auth actions
// ---------------------------------------------------------------------------

async function handleSignIn(authorizationId: string, email: string, password: string) {
  const submitBtn = app.querySelector<HTMLButtonElement>("button[type='submit']");
  if (submitBtn) submitBtn.disabled = true;

  const { error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    renderSignIn(authorizationId, error.message);
    return;
  }

  // Session is now stored by the SDK; re-run the flow
  await runFlow(authorizationId);
}

async function handleAccountSignIn(email: string, password: string) {
  const submitBtn = app.querySelector<HTMLButtonElement>("button[type='submit']");
  if (submitBtn) submitBtn.disabled = true;

  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    renderAccountSignIn(error.message);
    return;
  }

  await showAccountPage();
}

async function handleForgotPassword(email: string, authorizationId?: string) {
  const submitBtn = app.querySelector<HTMLButtonElement>("button[type='submit']");
  if (submitBtn) submitBtn.disabled = true;

  if (!email) {
    renderForgotPassword({ authorizationId, errorMessage: "Enter the email address for your account." });
    return;
  }

  sessionStorage.setItem(RECOVERY_PENDING_KEY, "1");

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: passwordResetRedirectTo(),
  });

  if (error) {
    sessionStorage.removeItem(RECOVERY_PENDING_KEY);
    renderForgotPassword({ authorizationId, errorMessage: error.message });
    return;
  }

  renderForgotPassword({
    authorizationId,
    successMessage:
      "If an account exists for that email, we sent a password reset link. Check your inbox and spam folder.",
  });
}

async function handlePasswordUpdate(options: {
  password: string;
  confirm: string;
  currentPassword?: string;
  mode: "recovery" | "signed-in";
  email?: string;
}) {
  const submitBtn = app.querySelector<HTMLButtonElement>("button[type='submit']");
  if (submitBtn) submitBtn.disabled = true;

  const validationError = validateNewPassword(options.password, options.confirm);
  const rerender = (message: string) => {
    if (options.mode === "recovery") {
      renderResetPassword({ email: options.email, errorMessage: message });
    } else {
      renderChangePassword({ email: options.email, errorMessage: message });
    }
  };

  if (validationError) {
    rerender(validationError);
    return;
  }

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    if (options.mode === "recovery") {
      renderResetPassword({
        errorMessage: "This reset link is invalid or has expired. Request a new password reset email.",
        hideForm: true,
      });
    } else {
      renderAccountSignIn("Your session expired. Please sign in again.");
    }
    return;
  }

  const { error } = await supabase.auth.updateUser(
    options.mode === "signed-in" && options.currentPassword
      ? { password: options.password, current_password: options.currentPassword }
      : { password: options.password },
  );

  if (error) {
    rerender(error.message);
    return;
  }

  sessionStorage.removeItem(RECOVERY_PENDING_KEY);
  const successMessage = "Password updated. You can continue with your new password.";
  if (options.mode === "recovery") {
    renderResetPassword({ email: options.email, successMessage });
  } else {
    renderChangePassword({ email: options.email, successMessage });
  }
}

async function handleConsent(authorizationId: string, action: ConsentAction) {
  const errorEl = document.getElementById("consent-error");
  if (errorEl) errorEl.innerHTML = "";

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    await supabase.auth.signOut();
    renderSignIn(authorizationId, "Your session expired. Please sign in again.");
    return;
  }

  let response: Response;
  try {
    response = await fetch(
      `${SUPABASE_AUTH_BASE_URL}/oauth/authorizations/${encodeURIComponent(authorizationId)}/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${session.access_token}`,
          "apikey": SUPABASE_ANON_KEY,
        },
        body: JSON.stringify({ action }),
      },
    );
  } catch {
    if (errorEl) errorEl.innerHTML = `<p class="error">Network error — could not reach Supabase Auth.</p>`;
    return;
  }

  if (response.status === 401 || response.status === 403) {
    await supabase.auth.signOut();
    renderSignIn(authorizationId, "Your session expired. Please sign in again.");
    return;
  }

  const data = await response.json() as ConsentResponse;

  if (!response.ok || !data.redirect_url) {
    const msg = "Supabase Auth could not process the consent decision.";
    if (errorEl) errorEl.innerHTML = `<p class="error">${escapeHtml(msg)}</p>`;
    return;
  }

  window.location.href = data.redirect_url;
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

async function runFlow(authorizationId: string) {
  const { data: { session } } = await supabase.auth.getSession();

  if (!session) {
    renderSignIn(authorizationId);
    return;
  }

  let response: Response;
  try {
    response = await fetch(
      `${SUPABASE_AUTH_BASE_URL}/oauth/authorizations/${encodeURIComponent(authorizationId)}`,
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${session.access_token}`,
          "apikey": SUPABASE_ANON_KEY,
        },
      },
    );
  } catch {
    renderError("Network error — could not reach Supabase Auth.");
    return;
  }

  if (response.status === 401 || response.status === 403) {
    await supabase.auth.signOut();
    renderSignIn(authorizationId, "Your session expired. Please sign in again.");
    return;
  }

  if (!response.ok) {
    renderError(`Supabase Auth returned an unexpected error (HTTP ${response.status}).`);
    return;
  }

  const details = await response.json() as AuthorizationDetails;

  // Already approved — redirect immediately
  if (details.redirect_url) {
    window.location.href = details.redirect_url;
    return;
  }

  renderConsent(details, authorizationId);
}

function currentAuthParams(): AuthUrlParams {
  const live = readAuthParams(window.location.href);
  return {
    code: live.code ?? BOOT_AUTH_PARAMS.code,
    tokenHash: live.tokenHash ?? BOOT_AUTH_PARAMS.tokenHash,
    type: live.type ?? BOOT_AUTH_PARAMS.type,
    error: live.error ?? BOOT_AUTH_PARAMS.error,
    errorDescription: live.errorDescription ?? BOOT_AUTH_PARAMS.errorDescription,
  };
}

async function establishRecoverySession(): Promise<string | null> {
  const params = currentAuthParams();
  const initResult = await supabase.auth.initialize();
  if (initResult.error && (isRecoveryLanding() || params.type === "recovery" || params.error)) {
    return initResult.error.message;
  }

  const remaining = readAuthParams(window.location.href);

  if (remaining.code) {
    const { error } = await supabase.auth.exchangeCodeForSession(remaining.code);
    if (error) return error.message;
    passwordRecoveryEvent = true;
  }

  if (remaining.tokenHash && remaining.type === "recovery") {
    const { error } = await supabase.auth.verifyOtp({
      type: remaining.type as EmailOtpType,
      token_hash: remaining.tokenHash,
    });
    if (error) return error.message;
    passwordRecoveryEvent = true;
  }

  // PASSWORD_RECOVERY is emitted on a timeout after the session is stored.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return params.errorDescription ?? params.error;
}

async function showResetPasswordPage(callbackError?: string | null) {
  if (callbackError) {
    renderResetPassword({
      errorMessage: callbackError,
      hideForm: true,
    });
    return;
  }

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    renderResetPassword({
      errorMessage: "This reset link is invalid or has expired. Request a new password reset email.",
      hideForm: true,
    });
    return;
  }

  renderResetPassword({ email: session.user.email });
}

async function showAccountPage() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    renderAccountSignIn();
    return;
  }
  renderChangePassword({ email: session.user.email });
}

async function routeApp() {
  const callbackError = await establishRecoverySession();
  const params = currentAuthParams();
  if (params.code || params.tokenHash || params.type || params.error) {
    stripAuthCallbackParams();
  }

  const authorizationId = currentAuthorizationId();
  const path = normalizePath(window.location.pathname);

  const recoveryCallback = Boolean(
    passwordRecoveryEvent ||
    params.type === "recovery" ||
    params.code ||
    (params.tokenHash && params.type === "recovery") ||
    (sessionStorage.getItem(RECOVERY_PENDING_KEY) === "1" && (params.code || params.tokenHash || params.type === "recovery")),
  );

  if (path === RESET_PASSWORD_PATH || recoveryCallback || (callbackError && isRecoveryLanding())) {
    if (path !== RESET_PASSWORD_PATH) {
      window.history.replaceState(window.history.state, "", RESET_PASSWORD_PATH);
    }
    await showResetPasswordPage(callbackError);
    return;
  }

  if (path === FORGOT_PASSWORD_PATH) {
    renderForgotPassword({ authorizationId });
    return;
  }

  if (path === ACCOUNT_PATH || path === "/") {
    if (authorizationId && path === "/") {
      await runFlow(authorizationId);
      return;
    }
    await showAccountPage();
    return;
  }

  if (!authorizationId) {
    renderError("Missing authorization_id query parameter.");
    return;
  }

  await runFlow(authorizationId);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function main() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    renderEnvError();
    return;
  }

  void routeApp();
}

main();
