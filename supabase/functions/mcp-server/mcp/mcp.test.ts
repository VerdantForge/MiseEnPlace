/**
 * Unit tests for MCP tool input/output behaviour.
 *
 * Strategy: inject a recording mock Supabase client via requestContext, call
 * the MCP HTTP transport directly, then assert that the correct query builder
 * methods were (or weren't) chained.
 */

import { assert, assertEquals } from "jsr:@std/assert";
import { httpHandler, requestContext } from "./mcp.ts";
import type { SupabaseClient, User } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Mock fluent Supabase query builder
// ---------------------------------------------------------------------------

type MethodCall = { method: string; args: unknown[] };

interface MockBuilder {
  calls: MethodCall[];
  select: (...a: unknown[]) => MockBuilder;
  eq: (...a: unknown[]) => MockBuilder;
  neq: (...a: unknown[]) => MockBuilder;
  in: (...a: unknown[]) => MockBuilder;
  or: (...a: unknown[]) => MockBuilder;
  order: (...a: unknown[]) => MockBuilder;
  ilike: (...a: unknown[]) => MockBuilder;
  single: (...a: unknown[]) => MockBuilder;
  delete: (...a: unknown[]) => MockBuilder;
  insert: (...a: unknown[]) => MockBuilder;
  update: (...a: unknown[]) => MockBuilder;
  then<T>(resolve: (v: { data: unknown; error: null }) => T, reject?: (e: unknown) => T): Promise<T>;
}

function createMockBuilder(data: unknown): MockBuilder {
  const calls: MethodCall[] = [];
  const rec =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return builder;
    };

  const builder: MockBuilder = {
    calls,
    select: rec("select"),
    eq: rec("eq"),
    neq: rec("neq"),
    in: rec("in"),
    or: rec("or"),
    order: rec("order"),
    ilike: rec("ilike"),
    // .single() records the call AND marks that the resolved value should be
    // unwrapped from an array to the first element — matching real supabase-js.
    single: rec("single"),
    delete: rec("delete"),
    insert: rec("insert"),
    update: rec("update"),
    then<T>(
      resolve: (v: { data: unknown; error: null }) => T,
      reject?: (e: unknown) => T,
    ) {
      // If .single() was called, unwrap array → first element (mirrors supabase-js)
      const isSingle = calls.some((c) => c.method === "single");
      const resolved = isSingle && Array.isArray(data) ? data[0] ?? null : data;
      return Promise.resolve({ data: resolved, error: null }).then(resolve, reject);
    },
  };

  return builder;
}

/**
 * Creates a mock Supabase client.
 *
 * `plan` maps table names to an ordered list of response payloads — each
 * sequential call to `from(table)` consumes the next entry. The last entry is
 * reused if calls exceed the plan length.
 *
 * Optional overrides:
 *   `rpcResult`   — value returned by any `.rpc()` call (defaults to null)
 *   `authUserId`  — user id returned by `auth.getUser()` (defaults to FAKE_USER_ID)
 */
function createMockDb(
  plan: Record<string, unknown[][]>,
  opts: { rpcResult?: unknown; authUserId?: string } = {},
) {
  const counters: Record<string, number> = {};
  const log: Array<{ table: string; builder: MockBuilder }> = [];
  const rpcCalls: Array<{ fn: string; args: unknown }> = [];

  const authUserId = opts.authUserId ?? FAKE_USER_ID;

  return {
    from(table: string) {
      const n = counters[table] ?? 0;
      counters[table] = n + 1;
      const responses = plan[table] ?? [[]];
      const data = responses[Math.min(n, responses.length - 1)];
      const b = createMockBuilder(data);
      log.push({ table, builder: b });
      return b;
    },
    rpc(fn: string, args: unknown) {
      rpcCalls.push({ fn, args });
      return Promise.resolve({ data: opts.rpcResult ?? null, error: null });
    },
    auth: {
      getUser() {
        return Promise.resolve({
          data: { user: { id: authUserId } },
          error: null,
        });
      },
    },
    _log: log,
    _rpcCalls: rpcCalls,
  };
}

type MockDb = ReturnType<typeof createMockDb>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Sends an MCP tools/call request to httpHandler with the mock DB injected.
 * An initialize message is sent first to satisfy implementations that require
 * the MCP handshake before accepting tool calls.
 */
async function callTool(
  db: MockDb,
  toolName: string,
  args: Record<string, unknown>,
) {
  const mockUser = { id: "00000000-0000-0000-0000-000000000001" } as User;
  const injectDb = { supabase: db as unknown as SupabaseClient, user: mockUser };

  // Initialize (some MCP implementations require this before tools/call)
  const initReq = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "0.0.0" },
      },
    }),
  });
  await requestContext.run(injectDb, () => httpHandler(initReq));

  // Tool call
  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });

  const response = await requestContext.run(injectDb, () => httpHandler(req));
  return response.json() as Promise<{
    jsonrpc: "2.0";
    id: number;
    result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
    error?: { code: number; message: string };
  }>;
}

/** Returns the nth builder created for a table (0-indexed, in call order). */
function getBuilder(db: MockDb, table: string, callIndex = 0) {
  const entries = db._log.filter((e) => e.table === table);
  return entries[callIndex]?.builder;
}

/** True when the builder had `.eq(field, value)` called on it. */
function hadEqCall(builder: MockBuilder, field: string, value: unknown) {
  return builder.calls.some(
    (c) => c.method === "eq" && c.args[0] === field && c.args[1] === value,
  );
}

/** True when the builder never had `.eq(field, …)` called on it. */
function hadNoEqCallFor(builder: MockBuilder, field: string) {
  return !builder.calls.some((c) => c.method === "eq" && c.args[0] === field);
}

// Stable UUIDs used across tests — must be valid UUID v4 (version nibble = 4,
// variant nibble = 8-b) so Zod's strict uuid validator accepts them as tool args.
const FAKE_RECIPE_ID        = "00000000-0000-4000-8000-000000000001";
const FAKE_LIST_ID          = "00000000-0000-4000-8000-000000000099";
const FAKE_USER_ID          = "00000000-0000-4000-8000-000000000010";
const FAKE_OTHER_USER_ID    = "00000000-0000-4000-8000-000000000011";
const FAKE_SHOPPING_LIST_ID = "00000000-0000-4000-8000-000000000050";
const FAKE_ITEM_ID          = "00000000-0000-4000-8000-000000000060";
// The mock user injected by callTool via requestContext (used by getUserId()).
// Distinct from FAKE_USER_ID which is only used as authUserId for db.auth.getUser().
const MOCK_CONTEXT_USER_ID  = "00000000-0000-0000-0000-000000000001";

// ---------------------------------------------------------------------------
// listRecipes — tested filter
// ---------------------------------------------------------------------------

Deno.test("listRecipes: no tested arg — omits .eq('tested', …) call", async () => {
  const db = createMockDb({ recipes: [[]] });
  await callTool(db, "listRecipes", {});
  const b = getBuilder(db, "recipes");
  assert(b, "expected a recipes query");
  assert(hadNoEqCallFor(b, "tested"));
});

Deno.test("listRecipes: tested: true — chains .eq('tested', true)", async () => {
  const db = createMockDb({ recipes: [[]] });
  await callTool(db, "listRecipes", { tested: true });
  const b = getBuilder(db, "recipes");
  assert(b, "expected a recipes query");
  assert(hadEqCall(b, "tested", true));
});

Deno.test("listRecipes: tested: false — chains .eq('tested', false)", async () => {
  const db = createMockDb({ recipes: [[]] });
  await callTool(db, "listRecipes", { tested: false });
  const b = getBuilder(db, "recipes");
  assert(b, "expected a recipes query");
  assert(hadEqCall(b, "tested", false));
});

Deno.test("listRecipes: tested filter applies inside list_id branch", async () => {
  const db = createMockDb({
    recipe_list_items: [[{ recipe_id: FAKE_RECIPE_ID }]],
    recipes: [[]],
  });
  await callTool(db, "listRecipes", { list_id: FAKE_LIST_ID, tested: true });
  const b = getBuilder(db, "recipes");
  assert(b, "expected a recipes query after list lookup");
  assert(hadEqCall(b, "tested", true));
});

Deno.test("listRecipes: no tested arg inside list_id branch — omits .eq('tested', …)", async () => {
  const db = createMockDb({
    recipe_list_items: [[{ recipe_id: FAKE_RECIPE_ID }]],
    recipes: [[]],
  });
  await callTool(db, "listRecipes", { list_id: FAKE_LIST_ID });
  const b = getBuilder(db, "recipes");
  assert(b, "expected a recipes query after list lookup");
  assert(hadNoEqCallFor(b, "tested"));
});

// ---------------------------------------------------------------------------
// searchRecipes — tested filter
//
// searchRecipes makes two from("recipes") calls:
//   [0]  initial field search → select id, or(…)
//   [1]  final fetch          → select full fields, in(ids), eq?(tested), order
//
// The first call must return a non-empty result so execution reaches the final
// fetch; otherwise the handler short-circuits with an empty array.
// ---------------------------------------------------------------------------

Deno.test("searchRecipes: no tested arg — omits .eq('tested', …) on final fetch", async () => {
  const db = createMockDb({
    recipes: [[{ id: FAKE_RECIPE_ID }], []],
    recipe_notes: [[]],
  });
  await callTool(db, "searchRecipes", { query: "pasta" });
  const finalBuilder = getBuilder(db, "recipes", 1);
  assert(finalBuilder, "expected final recipes fetch");
  assert(hadNoEqCallFor(finalBuilder, "tested"));
});

Deno.test("searchRecipes: tested: true — chains .eq('tested', true) on final fetch", async () => {
  const db = createMockDb({
    recipes: [[{ id: FAKE_RECIPE_ID }], []],
    recipe_notes: [[]],
  });
  await callTool(db, "searchRecipes", { query: "pasta", tested: true });
  const finalBuilder = getBuilder(db, "recipes", 1);
  assert(finalBuilder, "expected final recipes fetch");
  assert(hadEqCall(finalBuilder, "tested", true));
});

Deno.test("searchRecipes: tested: false — chains .eq('tested', false) on final fetch", async () => {
  const db = createMockDb({
    recipes: [[{ id: FAKE_RECIPE_ID }], []],
    recipe_notes: [[]],
  });
  await callTool(db, "searchRecipes", { query: "pasta", tested: false });
  const finalBuilder = getBuilder(db, "recipes", 1);
  assert(finalBuilder, "expected final recipes fetch");
  assert(hadEqCall(finalBuilder, "tested", false));
});

Deno.test("searchRecipes: tested filter applies alongside list_id scope", async () => {
  const db = createMockDb({
    recipes: [[{ id: FAKE_RECIPE_ID }], []],
    recipe_notes: [[]],
    recipe_list_items: [[{ recipe_id: FAKE_RECIPE_ID }]],
  });
  await callTool(db, "searchRecipes", {
    query: "pasta",
    list_id: FAKE_LIST_ID,
    tested: true,
  });
  const finalBuilder = getBuilder(db, "recipes", 1);
  assert(finalBuilder, "expected final recipes fetch");
  assert(hadEqCall(finalBuilder, "tested", true));
});

// ---------------------------------------------------------------------------
// Shopping list tools — input schema and query builder assertions
// ---------------------------------------------------------------------------

// --- listShoppingLists ------------------------------------------------------

Deno.test("listShoppingLists: queries shopping_lists then shopping_list_items", async () => {
  const db = createMockDb({
    shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_USER_ID, name: "Weekly", created_at: "", updated_at: "" }]],
    shopping_list_shares: [[]],
    shopping_list_items: [[{ list_id: FAKE_SHOPPING_LIST_ID, acquired: false }]],
  });
  const res = await callTool(db, "listShoppingLists", {});
  assert(!res.result?.isError, "expected no error");
  const listsBuilder = getBuilder(db, "shopping_lists");
  assert(listsBuilder, "expected shopping_lists query");
  const itemsBuilder = getBuilder(db, "shopping_list_items");
  assert(itemsBuilder, "expected shopping_list_items query");
});

Deno.test("listShoppingLists: returns empty array when user has no lists", async () => {
  const db = createMockDb({ shopping_lists: [[]], shopping_list_shares: [[]] });
  const res = await callTool(db, "listShoppingLists", {});
  assert(!res.result?.isError, "expected no error");
  assertEquals(res.result?.content[0].text, "[]");
});

Deno.test("listShoppingLists: includes shared lists for the caller", async () => {
  const db = createMockDb({
    shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_OTHER_USER_ID, name: "Shared", created_at: "2026-01-01", updated_at: "2026-01-01" }]],
    shopping_list_shares: [[{ list_id: FAKE_SHOPPING_LIST_ID }]],
    shopping_list_items: [[{ list_id: FAKE_SHOPPING_LIST_ID, acquired: true }]],
  });
  const res = await callTool(db, "listShoppingLists", {});
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.length, 1);
  assertEquals(body[0].id, FAKE_SHOPPING_LIST_ID);
  assertEquals(body[0].item_count, 1);
  assertEquals(body[0].acquired_count, 1);
});

// --- createShoppingList -----------------------------------------------------

Deno.test("createShoppingList: inserts into shopping_lists with provided name", async () => {
  const db = createMockDb({
    shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_USER_ID, name: "BBQ Saturday", created_at: "" }]],
  });
  const res = await callTool(db, "createShoppingList", { name: "BBQ Saturday" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_lists");
  assert(b, "expected shopping_lists builder");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
});

Deno.test("createShoppingList: rejects empty name", async () => {
  const db = createMockDb({ shopping_lists: [[]] });
  const res = await callTool(db, "createShoppingList", { name: "" });
  // Zod validation error → MCP returns an error response
  assert(res.error || res.result?.isError, "expected validation error for empty name");
});

// --- updateShoppingList -----------------------------------------------------

Deno.test("updateShoppingList: chains .eq('id', list_id) and .update()", async () => {
  const db = createMockDb({
    shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, name: "Renamed", updated_at: "" }]],
  });
  const res = await callTool(db, "updateShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, name: "Renamed" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_lists");
  assert(b, "expected shopping_lists builder");
  assert(b.calls.some((c) => c.method === "update"), "expected update call");
  assert(hadEqCall(b, "id", FAKE_SHOPPING_LIST_ID), "expected eq on list id");
});

// --- deleteShoppingList -----------------------------------------------------

Deno.test("deleteShoppingList: chains .delete().eq('id', list_id)", async () => {
  const db = createMockDb({ shopping_lists: [[]] });
  const res = await callTool(db, "deleteShoppingList", { list_id: FAKE_SHOPPING_LIST_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_lists");
  assert(b, "expected shopping_lists builder");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "id", FAKE_SHOPPING_LIST_ID), "expected eq on list id");
});

// --- getShoppingList --------------------------------------------------------

Deno.test("getShoppingList: returns role=owner when caller is owner", async () => {
  const db = createMockDb(
    {
      shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_USER_ID, name: "Weekly", created_at: "", updated_at: "" }]],
      shopping_list_shares: [[]],
      shopping_list_items: [[{ id: FAKE_ITEM_ID, name: "Milk", acquired: false, position: 0, created_at: "", updated_at: "" }]],
    },
    { authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "getShoppingList", { list_id: FAKE_SHOPPING_LIST_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "owner");
  assertEquals(body.items.length, 1);
});

Deno.test("getShoppingList: returns role=member when caller is not owner", async () => {
  const db = createMockDb(
    {
      shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_OTHER_USER_ID, name: "Weekly", created_at: "", updated_at: "" }]],
      shopping_list_shares: [[{ user_id: FAKE_USER_ID }]],
      shopping_list_items: [[]],
    },
    { authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "getShoppingList", { list_id: FAKE_SHOPPING_LIST_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "member");
});

Deno.test("getShoppingList: items ordered by position then created_at", async () => {
  const db = createMockDb(
    {
      shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_USER_ID, name: "Weekly", created_at: "", updated_at: "" }]],
      shopping_list_shares: [[]],
      shopping_list_items: [[]],
    },
    { authUserId: FAKE_USER_ID },
  );
  await callTool(db, "getShoppingList", { list_id: FAKE_SHOPPING_LIST_ID });
  const b = getBuilder(db, "shopping_list_items");
  assert(b, "expected shopping_list_items builder");
  const orderCalls = b.calls.filter((c) => c.method === "order");
  assert(orderCalls.some((c) => c.args[0] === "position"), "expected order by position");
  assert(orderCalls.some((c) => c.args[0] === "created_at"), "expected order by created_at");
});

Deno.test("getShoppingList: returns viewer when list is not shared with caller", async () => {
  const db = createMockDb(
    {
      shopping_lists: [[{ id: FAKE_SHOPPING_LIST_ID, owner_id: FAKE_OTHER_USER_ID, name: "Weekly", created_at: "", updated_at: "" }]],
      shopping_list_shares: [[]],
      shopping_list_items: [[]],
    },
    { authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "getShoppingList", { list_id: FAKE_SHOPPING_LIST_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "viewer");
});

// --- addShoppingListItem ----------------------------------------------------

Deno.test("addShoppingListItem: inserts item with list_id and name", async () => {
  const db = createMockDb({
    shopping_list_items: [[{ id: FAKE_ITEM_ID, list_id: FAKE_SHOPPING_LIST_ID, name: "Olive oil", acquired: false, position: 0, created_at: "" }]],
  });
  const res = await callTool(db, "addShoppingListItem", { list_id: FAKE_SHOPPING_LIST_ID, name: "Olive oil" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_list_items");
  assert(b, "expected shopping_list_items builder");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
});

Deno.test("addShoppingListItem: rejects empty name", async () => {
  const db = createMockDb({ shopping_list_items: [[]] });
  const res = await callTool(db, "addShoppingListItem", { list_id: FAKE_SHOPPING_LIST_ID, name: "" });
  assert(res.error || res.result?.isError, "expected validation error for empty name");
});

Deno.test("addShoppingListItem: uses provided position", async () => {
  const db = createMockDb({
    shopping_list_items: [[{ id: FAKE_ITEM_ID, list_id: FAKE_SHOPPING_LIST_ID, name: "Eggs", acquired: false, position: 5, created_at: "" }]],
  });
  const res = await callTool(db, "addShoppingListItem", { list_id: FAKE_SHOPPING_LIST_ID, name: "Eggs", position: 5 });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_list_items");
  const insertCall = b.calls.find((c) => c.method === "insert");
  assert(insertCall, "expected insert call");
  assertEquals((insertCall.args[0] as Record<string, unknown>).position, 5);
});

// --- updateShoppingListItem -------------------------------------------------

Deno.test("updateShoppingListItem: updates acquired status", async () => {
  const db = createMockDb({
    shopping_list_items: [[{ id: FAKE_ITEM_ID, list_id: FAKE_SHOPPING_LIST_ID, name: "Milk", acquired: true, position: 0, updated_at: "" }]],
  });
  const res = await callTool(db, "updateShoppingListItem", { item_id: FAKE_ITEM_ID, acquired: true });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_list_items");
  assert(b.calls.some((c) => c.method === "update"), "expected update call");
  assert(hadEqCall(b, "id", FAKE_ITEM_ID), "expected eq on item id");
});

Deno.test("updateShoppingListItem: rejects call with no fields", async () => {
  const db = createMockDb({ shopping_list_items: [[]] });
  const res = await callTool(db, "updateShoppingListItem", { item_id: FAKE_ITEM_ID });
  assert(res.result?.isError, "expected error when no fields provided");
});

Deno.test("updateShoppingListItem: can update name, acquired, and position together", async () => {
  const db = createMockDb({
    shopping_list_items: [[{ id: FAKE_ITEM_ID, list_id: FAKE_SHOPPING_LIST_ID, name: "Butter", acquired: false, position: 2, updated_at: "" }]],
  });
  const res = await callTool(db, "updateShoppingListItem", { item_id: FAKE_ITEM_ID, name: "Butter", acquired: false, position: 2 });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_list_items");
  const updateCall = b.calls.find((c) => c.method === "update");
  assert(updateCall, "expected update call");
  const payload = updateCall.args[0] as Record<string, unknown>;
  assertEquals(payload.name, "Butter");
  assertEquals(payload.acquired, false);
  assertEquals(payload.position, 2);
});

// --- removeShoppingListItem -------------------------------------------------

Deno.test("removeShoppingListItem: chains .delete().eq('id', item_id)", async () => {
  const db = createMockDb({ shopping_list_items: [[]] });
  const res = await callTool(db, "removeShoppingListItem", { item_id: FAKE_ITEM_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "shopping_list_items");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "id", FAKE_ITEM_ID), "expected eq on item id");
});

// --- shareShoppingList ------------------------------------------------------

Deno.test("shareShoppingList: calls rpc lookup then inserts share row", async () => {
  const db = createMockDb(
    { shopping_list_shares: [[]] },
    { rpcResult: FAKE_OTHER_USER_ID, authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "shareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "other@example.com" });
  assert(!res.result?.isError, "expected no error");
  assert(db._rpcCalls.some((c) => c.fn === "lookup_user_id_by_email"), "expected rpc call");
  const b = getBuilder(db, "shopping_list_shares");
  assert(b, "expected shopping_list_shares builder");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
});

Deno.test("shareShoppingList: returns error when email not found", async () => {
  const db = createMockDb(
    { shopping_list_shares: [[]] },
    { rpcResult: null, authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "shareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "nobody@example.com" });
  assert(res.result?.isError, "expected error for unknown email");
});

Deno.test("shareShoppingList: returns error when sharing with yourself", async () => {
  const db = createMockDb(
    { shopping_list_shares: [[]] },
    { rpcResult: FAKE_USER_ID, authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "shareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "me@example.com" });
  assert(res.result?.isError, "expected error when sharing with self");
});

Deno.test("shareShoppingList: rejects invalid email format", async () => {
  const db = createMockDb({}, { rpcResult: null });
  const res = await callTool(db, "shareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "not-an-email" });
  assert(res.error || res.result?.isError, "expected validation error for invalid email");
});

// --- unshareShoppingList ----------------------------------------------------

Deno.test("unshareShoppingList: calls rpc lookup then deletes share row", async () => {
  const db = createMockDb(
    { shopping_list_shares: [[]] },
    { rpcResult: FAKE_OTHER_USER_ID },
  );
  const res = await callTool(db, "unshareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "other@example.com" });
  assert(!res.result?.isError, "expected no error");
  assert(db._rpcCalls.some((c) => c.fn === "lookup_user_id_by_email"), "expected rpc call");
  const b = getBuilder(db, "shopping_list_shares");
  assert(b, "expected shopping_list_shares builder");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "list_id", FAKE_SHOPPING_LIST_ID), "expected eq on list_id");
  assert(hadEqCall(b, "user_id", FAKE_OTHER_USER_ID), "expected eq on user_id");
});

Deno.test("unshareShoppingList: returns error when email not found", async () => {
  const db = createMockDb(
    { shopping_list_shares: [[]] },
    { rpcResult: null },
  );
  const res = await callTool(db, "unshareShoppingList", { list_id: FAKE_SHOPPING_LIST_ID, email: "nobody@example.com" });
  assert(res.result?.isError, "expected error for unknown email");
});

// ---------------------------------------------------------------------------
// Meal planning tools
// ---------------------------------------------------------------------------

const FAKE_MEAL_PLAN_ID    = "00000000-0000-4000-8000-000000000070";
const FAKE_COOKING_PLAN_ID = "00000000-0000-4000-8000-000000000080";
const FAKE_ENTRY_ID        = "00000000-0000-4000-8000-000000000090";

// --- listMealPlans ----------------------------------------------------------

Deno.test("listMealPlans: queries meal_plans and meal_plan_shares", async () => {
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_USER_ID, name: "This week", description: null, created_at: "2026-01-01", updated_at: "2026-01-01" }]],
    meal_plan_shares: [[]],
  });
  const res = await callTool(db, "listMealPlans", {});
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.length, 1);
  assertEquals(body[0].id, FAKE_MEAL_PLAN_ID);
});

Deno.test("listMealPlans: returns empty array when user has no plans", async () => {
  const db = createMockDb({ meal_plans: [[]], meal_plan_shares: [[]] });
  const res = await callTool(db, "listMealPlans", {});
  assert(!res.result?.isError, "expected no error");
  assertEquals(res.result?.content[0].text, "[]");
});

Deno.test("listMealPlans: includes shared plans for the caller", async () => {
  const db = createMockDb({
    meal_plans: [
      [{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_OTHER_USER_ID, name: "Shared", description: null, created_at: "2026-01-01", updated_at: "2026-01-01" }],
      // second call fetches the shared plan by id
      [{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_OTHER_USER_ID, name: "Shared", description: null, created_at: "2026-01-01", updated_at: "2026-01-01" }],
    ],
    meal_plan_shares: [[{ plan_id: FAKE_MEAL_PLAN_ID }]],
  });
  const res = await callTool(db, "listMealPlans", {});
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.length, 1);
  assertEquals(body[0].id, FAKE_MEAL_PLAN_ID);
});

// --- createMealPlan ---------------------------------------------------------

Deno.test("createMealPlan: inserts into meal_plans with provided name", async () => {
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_USER_ID, name: "This week", description: null, created_at: "" }]],
  });
  const res = await callTool(db, "createMealPlan", { name: "This week" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plans");
  assert(b, "expected meal_plans builder");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
});

Deno.test("createMealPlan: rejects empty name", async () => {
  const db = createMockDb({ meal_plans: [[]] });
  const res = await callTool(db, "createMealPlan", { name: "" });
  assert(res.error || res.result?.isError, "expected validation error for empty name");
});

Deno.test("createMealPlan: includes description in insert payload when provided", async () => {
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_USER_ID, name: "BBQ event", description: "Summer BBQ", created_at: "" }]],
  });
  const res = await callTool(db, "createMealPlan", { name: "BBQ event", description: "Summer BBQ" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plans");
  const insertCall = b.calls.find((c) => c.method === "insert");
  assert(insertCall, "expected insert call");
  assertEquals((insertCall.args[0] as Record<string, unknown>).description, "Summer BBQ");
});

// --- getMealPlan ------------------------------------------------------------

Deno.test("getMealPlan: returns role=owner when caller is owner", async () => {
  // getMealPlan resolves role via getUserId() which reads from requestContext.
  // callTool injects mockUser with id MOCK_CONTEXT_USER_ID, so owner_id must match that.
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: MOCK_CONTEXT_USER_ID, name: "Plan", description: null, created_at: "", updated_at: "" }]],
    meal_plan_shares: [[]],
    meal_plan_entries: [[]],
    cooking_plans: [[]],
  });
  const res = await callTool(db, "getMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "owner");
  assert(Array.isArray(body.entries), "expected entries array");
  assert(Array.isArray(body.cooking_plans), "expected cooking_plans array");
});

Deno.test("getMealPlan: returns role=member when caller is shared member", async () => {
  // owner is someone else; caller (MOCK_CONTEXT_USER_ID) appears in share rows.
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_OTHER_USER_ID, name: "Plan", description: null, created_at: "", updated_at: "" }]],
    meal_plan_shares: [[{ user_id: MOCK_CONTEXT_USER_ID }]],
    meal_plan_entries: [[]],
    cooking_plans: [[]],
  });
  const res = await callTool(db, "getMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "member");
});

Deno.test("getMealPlan: returns role=viewer when caller has no access", async () => {
  const db = createMockDb(
    {
      meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_OTHER_USER_ID, name: "Plan", description: null, created_at: "", updated_at: "" }]],
      meal_plan_shares: [[]],
      meal_plan_entries: [[]],
      cooking_plans: [[]],
    },
    { authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "getMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const body = JSON.parse(res.result!.content[0].text);
  assertEquals(body.role, "viewer");
});

Deno.test("getMealPlan: entries ordered by planned_date then meal_type", async () => {
  const db = createMockDb(
    {
      meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, owner_id: FAKE_USER_ID, name: "Plan", description: null, created_at: "", updated_at: "" }]],
      meal_plan_shares: [[]],
      meal_plan_entries: [[]],
      cooking_plans: [[]],
    },
    { authUserId: FAKE_USER_ID },
  );
  await callTool(db, "getMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  const b = getBuilder(db, "meal_plan_entries");
  assert(b, "expected meal_plan_entries builder");
  const orderCalls = b.calls.filter((c) => c.method === "order");
  assert(orderCalls.some((c) => c.args[0] === "planned_date"), "expected order by planned_date");
  assert(orderCalls.some((c) => c.args[0] === "meal_type"), "expected order by meal_type");
});

// --- updateMealPlan ---------------------------------------------------------

Deno.test("updateMealPlan: chains .update() and .eq('id', plan_id)", async () => {
  const db = createMockDb({
    meal_plans: [[{ id: FAKE_MEAL_PLAN_ID, name: "Renamed", description: null, updated_at: "" }]],
  });
  const res = await callTool(db, "updateMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, name: "Renamed" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plans");
  assert(b.calls.some((c) => c.method === "update"), "expected update call");
  assert(hadEqCall(b, "id", FAKE_MEAL_PLAN_ID), "expected eq on plan id");
});

Deno.test("updateMealPlan: rejects call with no fields", async () => {
  const db = createMockDb({ meal_plans: [[]] });
  const res = await callTool(db, "updateMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  assert(res.result?.isError, "expected error when no fields provided");
});

// --- deleteMealPlan ---------------------------------------------------------

Deno.test("deleteMealPlan: chains .delete().eq('id', plan_id)", async () => {
  const db = createMockDb({ meal_plans: [[]] });
  const res = await callTool(db, "deleteMealPlan", { plan_id: FAKE_MEAL_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plans");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "id", FAKE_MEAL_PLAN_ID), "expected eq on plan id");
});

// --- shareMealPlan ----------------------------------------------------------

Deno.test("shareMealPlan: calls rpc lookup then inserts share row", async () => {
  const db = createMockDb(
    { meal_plan_shares: [[]] },
    { rpcResult: FAKE_OTHER_USER_ID, authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "shareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "other@example.com" });
  assert(!res.result?.isError, "expected no error");
  assert(db._rpcCalls.some((c) => c.fn === "lookup_user_id_by_email"), "expected rpc call");
  const b = getBuilder(db, "meal_plan_shares");
  assert(b, "expected meal_plan_shares builder");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
});

Deno.test("shareMealPlan: returns error when email not found", async () => {
  const db = createMockDb(
    { meal_plan_shares: [[]] },
    { rpcResult: null, authUserId: FAKE_USER_ID },
  );
  const res = await callTool(db, "shareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "nobody@example.com" });
  assert(res.result?.isError, "expected error for unknown email");
});

Deno.test("shareMealPlan: returns error when sharing with yourself", async () => {
  // rpcResult must match the requestContext user id (MOCK_CONTEXT_USER_ID),
  // because shareMealPlan uses getUserId() (not db.auth.getUser()) for the self-check.
  const db = createMockDb(
    { meal_plan_shares: [[]] },
    { rpcResult: MOCK_CONTEXT_USER_ID },
  );
  const res = await callTool(db, "shareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "me@example.com" });
  assert(res.result?.isError, "expected error when sharing with self");
});

Deno.test("shareMealPlan: rejects invalid email format", async () => {
  const db = createMockDb({}, { rpcResult: null });
  const res = await callTool(db, "shareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "not-an-email" });
  assert(res.error || res.result?.isError, "expected validation error for invalid email");
});

// --- unshareMealPlan --------------------------------------------------------

Deno.test("unshareMealPlan: calls rpc lookup then deletes share row", async () => {
  const db = createMockDb(
    { meal_plan_shares: [[]] },
    { rpcResult: FAKE_OTHER_USER_ID },
  );
  const res = await callTool(db, "unshareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "other@example.com" });
  assert(!res.result?.isError, "expected no error");
  assert(db._rpcCalls.some((c) => c.fn === "lookup_user_id_by_email"), "expected rpc call");
  const b = getBuilder(db, "meal_plan_shares");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "plan_id", FAKE_MEAL_PLAN_ID), "expected eq on plan_id");
  assert(hadEqCall(b, "user_id", FAKE_OTHER_USER_ID), "expected eq on user_id");
});

Deno.test("unshareMealPlan: returns error when email not found", async () => {
  const db = createMockDb(
    { meal_plan_shares: [[]] },
    { rpcResult: null },
  );
  const res = await callTool(db, "unshareMealPlan", { plan_id: FAKE_MEAL_PLAN_ID, email: "nobody@example.com" });
  assert(res.result?.isError, "expected error for unknown email");
});

// --- addMealPlanEntry -------------------------------------------------------

Deno.test("addMealPlanEntry: inserts entry with all required fields", async () => {
  const db = createMockDb({
    meal_plan_entries: [[{
      id: FAKE_ENTRY_ID,
      plan_id: FAKE_MEAL_PLAN_ID,
      recipe_id: FAKE_RECIPE_ID,
      planned_date: "2026-07-28",
      meal_type: "dinner",
      portions: 2,
      cooking_plan_id: null,
      created_at: "",
    }]],
  });
  const res = await callTool(db, "addMealPlanEntry", {
    plan_id: FAKE_MEAL_PLAN_ID,
    recipe_id: FAKE_RECIPE_ID,
    planned_date: "2026-07-28",
    meal_type: "dinner",
    portions: 2,
  });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
  const insertCall = b.calls.find((c) => c.method === "insert");
  const payload = insertCall!.args[0] as Record<string, unknown>;
  assertEquals(payload.planned_date, "2026-07-28");
  assertEquals(payload.meal_type, "dinner");
  assertEquals(payload.portions, 2);
});

Deno.test("addMealPlanEntry: rejects invalid meal_type", async () => {
  const db = createMockDb({ meal_plan_entries: [[]] });
  const res = await callTool(db, "addMealPlanEntry", {
    plan_id: FAKE_MEAL_PLAN_ID,
    recipe_id: FAKE_RECIPE_ID,
    planned_date: "2026-07-28",
    meal_type: "brunch",
    portions: 2,
  });
  assert(res.error || res.result?.isError, "expected validation error for invalid meal_type");
});

Deno.test("addMealPlanEntry: rejects portions less than 1", async () => {
  const db = createMockDb({ meal_plan_entries: [[]] });
  const res = await callTool(db, "addMealPlanEntry", {
    plan_id: FAKE_MEAL_PLAN_ID,
    recipe_id: FAKE_RECIPE_ID,
    planned_date: "2026-07-28",
    meal_type: "lunch",
    portions: 0,
  });
  assert(res.error || res.result?.isError, "expected validation error for portions < 1");
});

Deno.test("addMealPlanEntry: accepts optional cooking_plan_id", async () => {
  const db = createMockDb({
    meal_plan_entries: [[{
      id: FAKE_ENTRY_ID, plan_id: FAKE_MEAL_PLAN_ID, recipe_id: FAKE_RECIPE_ID,
      planned_date: "2026-07-28", meal_type: "lunch", portions: 2,
      cooking_plan_id: FAKE_COOKING_PLAN_ID, created_at: "",
    }]],
  });
  const res = await callTool(db, "addMealPlanEntry", {
    plan_id: FAKE_MEAL_PLAN_ID,
    recipe_id: FAKE_RECIPE_ID,
    planned_date: "2026-07-28",
    meal_type: "lunch",
    portions: 2,
    cooking_plan_id: FAKE_COOKING_PLAN_ID,
  });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  const insertCall = b.calls.find((c) => c.method === "insert");
  assertEquals((insertCall!.args[0] as Record<string, unknown>).cooking_plan_id, FAKE_COOKING_PLAN_ID);
});

// --- updateMealPlanEntry ----------------------------------------------------

Deno.test("updateMealPlanEntry: updates portions and meal_type", async () => {
  const db = createMockDb({
    meal_plan_entries: [[{ id: FAKE_ENTRY_ID, portions: 4, meal_type: "lunch", updated_at: "" }]],
  });
  const res = await callTool(db, "updateMealPlanEntry", { entry_id: FAKE_ENTRY_ID, portions: 4, meal_type: "lunch" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  assert(b.calls.some((c) => c.method === "update"), "expected update call");
  assert(hadEqCall(b, "id", FAKE_ENTRY_ID), "expected eq on entry id");
  const updateCall = b.calls.find((c) => c.method === "update");
  const payload = updateCall!.args[0] as Record<string, unknown>;
  assertEquals(payload.portions, 4);
  assertEquals(payload.meal_type, "lunch");
});

Deno.test("updateMealPlanEntry: can assign a cooking_plan_id", async () => {
  const db = createMockDb({
    meal_plan_entries: [[{ id: FAKE_ENTRY_ID, cooking_plan_id: FAKE_COOKING_PLAN_ID, updated_at: "" }]],
  });
  const res = await callTool(db, "updateMealPlanEntry", { entry_id: FAKE_ENTRY_ID, cooking_plan_id: FAKE_COOKING_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  const updateCall = b.calls.find((c) => c.method === "update");
  assertEquals((updateCall!.args[0] as Record<string, unknown>).cooking_plan_id, FAKE_COOKING_PLAN_ID);
});

Deno.test("updateMealPlanEntry: can unassign cooking_plan_id by setting null", async () => {
  const db = createMockDb({
    meal_plan_entries: [[{ id: FAKE_ENTRY_ID, cooking_plan_id: null, updated_at: "" }]],
  });
  const res = await callTool(db, "updateMealPlanEntry", { entry_id: FAKE_ENTRY_ID, cooking_plan_id: null });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  const updateCall = b.calls.find((c) => c.method === "update");
  assertEquals((updateCall!.args[0] as Record<string, unknown>).cooking_plan_id, null);
});

Deno.test("updateMealPlanEntry: rejects call with no fields", async () => {
  const db = createMockDb({ meal_plan_entries: [[]] });
  const res = await callTool(db, "updateMealPlanEntry", { entry_id: FAKE_ENTRY_ID });
  assert(res.result?.isError, "expected error when no fields provided");
});

// --- removeMealPlanEntry ----------------------------------------------------

Deno.test("removeMealPlanEntry: chains .delete().eq('id', entry_id)", async () => {
  const db = createMockDb({ meal_plan_entries: [[]] });
  const res = await callTool(db, "removeMealPlanEntry", { entry_id: FAKE_ENTRY_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "meal_plan_entries");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "id", FAKE_ENTRY_ID), "expected eq on entry id");
});

// --- addCookingPlan ---------------------------------------------------------

Deno.test("addCookingPlan: inserts with plan_id and cook_date", async () => {
  const db = createMockDb({
    cooking_plans: [[{ id: FAKE_COOKING_PLAN_ID, plan_id: FAKE_MEAL_PLAN_ID, cook_date: "2026-07-27", notes: null, created_at: "" }]],
  });
  const res = await callTool(db, "addCookingPlan", { plan_id: FAKE_MEAL_PLAN_ID, cook_date: "2026-07-27" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "cooking_plans");
  assert(b.calls.some((c) => c.method === "insert"), "expected insert call");
  const insertCall = b.calls.find((c) => c.method === "insert");
  const payload = insertCall!.args[0] as Record<string, unknown>;
  assertEquals(payload.plan_id, FAKE_MEAL_PLAN_ID);
  assertEquals(payload.cook_date, "2026-07-27");
});

Deno.test("addCookingPlan: rejects invalid date format", async () => {
  const db = createMockDb({ cooking_plans: [[]] });
  const res = await callTool(db, "addCookingPlan", { plan_id: FAKE_MEAL_PLAN_ID, cook_date: "27-07-2026" });
  assert(res.error || res.result?.isError, "expected validation error for invalid date format");
});

Deno.test("addCookingPlan: includes optional notes in insert payload", async () => {
  const db = createMockDb({
    cooking_plans: [[{ id: FAKE_COOKING_PLAN_ID, plan_id: FAKE_MEAL_PLAN_ID, cook_date: "2026-07-27", notes: "Batch cook pasta", created_at: "" }]],
  });
  const res = await callTool(db, "addCookingPlan", { plan_id: FAKE_MEAL_PLAN_ID, cook_date: "2026-07-27", notes: "Batch cook pasta" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "cooking_plans");
  const insertCall = b.calls.find((c) => c.method === "insert");
  assertEquals((insertCall!.args[0] as Record<string, unknown>).notes, "Batch cook pasta");
});

// --- updateCookingPlan ------------------------------------------------------

Deno.test("updateCookingPlan: chains .update() and .eq('id', cooking_plan_id)", async () => {
  const db = createMockDb({
    cooking_plans: [[{ id: FAKE_COOKING_PLAN_ID, cook_date: "2026-07-28", notes: null, updated_at: "" }]],
  });
  const res = await callTool(db, "updateCookingPlan", { cooking_plan_id: FAKE_COOKING_PLAN_ID, cook_date: "2026-07-28" });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "cooking_plans");
  assert(b.calls.some((c) => c.method === "update"), "expected update call");
  assert(hadEqCall(b, "id", FAKE_COOKING_PLAN_ID), "expected eq on cooking_plan_id");
});

Deno.test("updateCookingPlan: can clear notes by setting null", async () => {
  const db = createMockDb({
    cooking_plans: [[{ id: FAKE_COOKING_PLAN_ID, cook_date: "2026-07-28", notes: null, updated_at: "" }]],
  });
  const res = await callTool(db, "updateCookingPlan", { cooking_plan_id: FAKE_COOKING_PLAN_ID, notes: null });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "cooking_plans");
  const updateCall = b.calls.find((c) => c.method === "update");
  assertEquals((updateCall!.args[0] as Record<string, unknown>).notes, null);
});

Deno.test("updateCookingPlan: rejects call with no fields", async () => {
  const db = createMockDb({ cooking_plans: [[]] });
  const res = await callTool(db, "updateCookingPlan", { cooking_plan_id: FAKE_COOKING_PLAN_ID });
  assert(res.result?.isError, "expected error when no fields provided");
});

// --- deleteCookingPlan ------------------------------------------------------

Deno.test("deleteCookingPlan: chains .delete().eq('id', cooking_plan_id)", async () => {
  const db = createMockDb({ cooking_plans: [[]] });
  const res = await callTool(db, "deleteCookingPlan", { cooking_plan_id: FAKE_COOKING_PLAN_ID });
  assert(!res.result?.isError, "expected no error");
  const b = getBuilder(db, "cooking_plans");
  assert(b.calls.some((c) => c.method === "delete"), "expected delete call");
  assert(hadEqCall(b, "id", FAKE_COOKING_PLAN_ID), "expected eq on cooking_plan_id");
});
