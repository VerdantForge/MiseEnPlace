-- ---------------------------------------------------------------------------
-- Meal planning feature
--
-- Introduces four tables:
--   meal_plans         — named containers, shareable like shopping_lists
--   meal_plan_shares   — many-to-many sharing (mirrors shopping_list_shares)
--   cooking_plans      — a cooking session on a specific date within a plan
--   meal_plan_entries  — a planned meal: recipe + date + meal type + portions
--
-- Permission model:
--   • owner: full control including sharing and deleting the plan
--   • member (shared): read + add/modify/remove entries and cooking plans
--
-- RLS recursion is avoided with the same SECURITY DEFINER helper pattern used
-- by shopping lists (see 20260429000000_fix_shopping_list_rls_recursion.sql).
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- meal_plans: owned by one user, visible to owner + shared members
-- ---------------------------------------------------------------------------

create table public.meal_plans (
  id          uuid        primary key default gen_random_uuid(),
  owner_id    uuid        not null default auth.uid() references auth.users(id) on delete cascade,
  name        text        not null,
  description text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.meal_plans enable row level security;

create trigger meal_plans_updated_at
  before update on public.meal_plans
  for each row execute function public.handle_updated_at();

-- ---------------------------------------------------------------------------
-- meal_plan_shares: records which users a plan has been shared with.
-- Only the owner may read or manage shares for their plans.
-- ---------------------------------------------------------------------------

create table public.meal_plan_shares (
  plan_id   uuid        not null references public.meal_plans(id) on delete cascade,
  user_id   uuid        not null references auth.users(id) on delete cascade,
  shared_at timestamptz not null default now(),
  primary key (plan_id, user_id)
);

alter table public.meal_plan_shares enable row level security;

-- ---------------------------------------------------------------------------
-- Helper: returns true if the calling user is a shared (non-owner) member of
-- the meal plan. SECURITY DEFINER + search_path = '' breaks the RLS recursion
-- cycle: this function touches only meal_plan_shares (no meal_plans subquery).
-- ---------------------------------------------------------------------------

create or replace function public.is_shared_meal_plan_member(p_plan_id uuid)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1 from public.meal_plan_shares
    where plan_id = p_plan_id and user_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------------
-- Helper: returns true if the calling user owns OR is a shared member of the
-- meal plan. Used by RLS policies on cooking_plans and meal_plan_entries.
-- Avoids recursion by delegating the shares check to the SECURITY DEFINER
-- function above (rather than querying meal_plans again inside the subquery).
-- ---------------------------------------------------------------------------

create or replace function public.is_meal_plan_member(p_plan_id uuid)
returns boolean
language sql
stable
as $$
  select exists (
    select 1 from public.meal_plans
    where id = p_plan_id and owner_id = auth.uid()
  )
  or public.is_shared_meal_plan_member(p_plan_id);
$$;

-- meal_plans RLS policies
-- SELECT uses direct column reference (owner_id) + shares helper to avoid recursion.
create policy "Members can read meal plans"
  on public.meal_plans for select
  using (
    owner_id = auth.uid()
    or public.is_shared_meal_plan_member(id)
  );

create policy "Users can create own meal plans"
  on public.meal_plans for insert
  with check (auth.uid() = owner_id);

create policy "Owner can update meal plan"
  on public.meal_plans for update
  using (auth.uid() = owner_id)
  with check (auth.uid() = owner_id);

create policy "Owner can delete meal plan"
  on public.meal_plans for delete
  using (auth.uid() = owner_id);

-- meal_plan_shares RLS policies (owner-only)
create policy "Owner can read meal plan shares"
  on public.meal_plan_shares for select
  using (
    exists (
      select 1 from public.meal_plans
      where id = plan_id and owner_id = auth.uid()
    )
  );

create policy "Owner can add meal plan shares"
  on public.meal_plan_shares for insert
  with check (
    exists (
      select 1 from public.meal_plans
      where id = plan_id and owner_id = auth.uid()
    )
  );

create policy "Owner can remove meal plan shares"
  on public.meal_plan_shares for delete
  using (
    exists (
      select 1 from public.meal_plans
      where id = plan_id and owner_id = auth.uid()
    )
  );

-- ---------------------------------------------------------------------------
-- cooking_plans: a cooking session (date + optional notes) within a meal plan.
-- Owner and shared members may read/write/delete cooking plans.
-- ---------------------------------------------------------------------------

create table public.cooking_plans (
  id         uuid        primary key default gen_random_uuid(),
  plan_id    uuid        not null references public.meal_plans(id) on delete cascade,
  cook_date  date        not null,
  notes      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.cooking_plans enable row level security;

create trigger cooking_plans_updated_at
  before update on public.cooking_plans
  for each row execute function public.handle_updated_at();

create index cooking_plans_plan_id_idx on public.cooking_plans(plan_id);
create index cooking_plans_cook_date_idx on public.cooking_plans(cook_date);

create policy "Members can read cooking plans"
  on public.cooking_plans for select
  using (public.is_meal_plan_member(plan_id));

create policy "Members can add cooking plans"
  on public.cooking_plans for insert
  with check (public.is_meal_plan_member(plan_id));

create policy "Members can update cooking plans"
  on public.cooking_plans for update
  using  (public.is_meal_plan_member(plan_id))
  with check (public.is_meal_plan_member(plan_id));

create policy "Members can delete cooking plans"
  on public.cooking_plans for delete
  using (public.is_meal_plan_member(plan_id));

-- ---------------------------------------------------------------------------
-- meal_plan_entries: a planned meal — recipe + date + meal_type + portions.
-- cooking_plan_id is nullable: null = not yet assigned to a cooking session.
-- Deleting a cooking_plan sets cooking_plan_id to NULL (ON DELETE SET NULL).
-- ---------------------------------------------------------------------------

create table public.meal_plan_entries (
  id              uuid        primary key default gen_random_uuid(),
  plan_id         uuid        not null references public.meal_plans(id) on delete cascade,
  recipe_id       uuid        not null references public.recipes(id) on delete cascade,
  planned_date    date        not null,
  meal_type       text        not null check (meal_type in ('breakfast', 'lunch', 'dinner', 'snack')),
  portions        integer     not null default 1 check (portions > 0),
  cooking_plan_id uuid        references public.cooking_plans(id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

alter table public.meal_plan_entries enable row level security;

create trigger meal_plan_entries_updated_at
  before update on public.meal_plan_entries
  for each row execute function public.handle_updated_at();

create index meal_plan_entries_plan_id_idx        on public.meal_plan_entries(plan_id);
create index meal_plan_entries_planned_date_idx    on public.meal_plan_entries(planned_date);
create index meal_plan_entries_cooking_plan_id_idx on public.meal_plan_entries(cooking_plan_id);

create policy "Members can read meal plan entries"
  on public.meal_plan_entries for select
  using (public.is_meal_plan_member(plan_id));

create policy "Members can add meal plan entries"
  on public.meal_plan_entries for insert
  with check (public.is_meal_plan_member(plan_id));

create policy "Members can update meal plan entries"
  on public.meal_plan_entries for update
  using  (public.is_meal_plan_member(plan_id))
  with check (public.is_meal_plan_member(plan_id));

create policy "Members can delete meal plan entries"
  on public.meal_plan_entries for delete
  using (public.is_meal_plan_member(plan_id));
