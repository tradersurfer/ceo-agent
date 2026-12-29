-- Priority 5a — persistent workflow store + audit log (Supabase / Postgres).
--
-- Apply this in your Supabase project when SUPABASE_URL and
-- SUPABASE_SERVICE_ROLE_KEY are configured. When those env vars are absent,
-- CEO Agent falls back to WorkflowRuntime's in-memory store/audit and these
-- tables are not required. Consistent with the existing memory_entries /
-- memory_sessions tables referenced by sdk/MemoryClient.js, the schema is
-- operator-provisioned rather than auto-migrated by the app.

-- Workflow run records. One row per WorkflowRuntime run, keyed by run id.
-- The full run record is stored in `record` (jsonb) for fidelity; the top-level
-- columns exist for indexing/observability.
create table if not exists workflow_runs (
  id          text primary key,
  workflow_id text not null,
  status      text not null,
  tenant_id   text,
  record      jsonb not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists workflow_runs_workflow_id_idx on workflow_runs (workflow_id);
create index if not exists workflow_runs_status_idx      on workflow_runs (status);
create index if not exists workflow_runs_tenant_id_idx   on workflow_runs (tenant_id);

-- Workflow audit log. Append-only; queryable by tenant / run / workflow / agent
-- / date range (see core/persistence/SupabaseAuditLog.js `query`).
create table if not exists workflow_audit (
  id          bigint generated always as identity primary key,
  event       text not null,
  workflow_id text,
  run_id      text,
  step_id     text,
  tenant_id   text,
  agent_id    text,
  event_time  timestamptz not null default now(),
  data        jsonb not null default '{}'::jsonb
);

create index if not exists workflow_audit_run_id_idx      on workflow_audit (run_id);
create index if not exists workflow_audit_workflow_id_idx on workflow_audit (workflow_id);
create index if not exists workflow_audit_tenant_id_idx   on workflow_audit (tenant_id);
create index if not exists workflow_audit_agent_id_idx    on workflow_audit (agent_id);
create index if not exists workflow_audit_event_time_idx  on workflow_audit (event_time);

-- Skill-execution audit log (Priority 5e follow-up, issue #52). Logically
-- separate from workflow_audit rather than a shared table: nothing in this
-- codebase invokes a skill from a workflow step, so there is no
-- workflow_id/run_id/step_id to correlate, and this table gets its own
-- natural columns instead of three columns that would always be null.
-- Append-only; queryable by tenant / agent / skill / status / date range
-- (see core/persistence/SupabaseAuditLog.js `query`).
create table if not exists skill_audit (
  id          bigint generated always as identity primary key,
  event       text not null,
  skill_name  text,
  status      text,
  reason      text,
  tenant_id   text,
  agent_id    text,
  event_time  timestamptz not null default now(),
  data        jsonb not null default '{}'::jsonb
);

create index if not exists skill_audit_skill_name_idx on skill_audit (skill_name);
create index if not exists skill_audit_tenant_id_idx  on skill_audit (tenant_id);
create index if not exists skill_audit_agent_id_idx   on skill_audit (agent_id);
create index if not exists skill_audit_event_time_idx on skill_audit (event_time);

-- Model-usage audit log (issue #51). Chat completions bypass both
-- workflow_audit and skill_audit entirely (bin/chat.js and
-- app/api/chat/route.ts call OpenRouterClient#chatCompletion directly, not
-- through WorkflowRuntime or SkillExecutor), so this is its own table for
-- the same reason skill_audit is separate from workflow_audit: no
-- cross-table correlation to preserve, own natural columns instead.
-- Token counts, the pricing snapshot used to estimate cost, and the
-- estimated cost itself live in `data` (jsonb) rather than as first-class
-- columns — they're aggregated on read (see core/UsageTracker.js
-- `summarizeUsage`), not filtered on individually. `estimated_cost_usd` is
-- an estimate against OpenRouter's documented (not independently verified
-- from this environment) per-token pricing contract — see
-- core/ModelResolver.js `extractPricing`.
-- Append-only; queryable by tenant / agent / model / date range (see
-- core/persistence/SupabaseAuditLog.js `query`).
create table if not exists model_usage (
  id          bigint generated always as identity primary key,
  event       text not null,
  model       text,
  role        text,
  cost_tier   text,
  tenant_id   text,
  agent_id    text,
  event_time  timestamptz not null default now(),
  data        jsonb not null default '{}'::jsonb
);

create index if not exists model_usage_model_idx      on model_usage (model);
create index if not exists model_usage_tenant_id_idx  on model_usage (tenant_id);
create index if not exists model_usage_agent_id_idx   on model_usage (agent_id);
create index if not exists model_usage_event_time_idx on model_usage (event_time);

-- Issue #132: tables in public are reachable through the Data API with the
-- anon key unless RLS is on. Deny anon/authenticated; the app uses the
-- service-role key, which bypasses RLS.
alter table workflow_runs enable row level security;
alter table workflow_audit enable row level security;
alter table skill_audit enable row level security;
alter table model_usage enable row level security;

drop policy if exists workflow_runs_deny_anon on workflow_runs;
drop policy if exists workflow_audit_deny_anon on workflow_audit;
drop policy if exists skill_audit_deny_anon on skill_audit;
drop policy if exists model_usage_deny_anon on model_usage;

create policy workflow_runs_deny_anon on workflow_runs
  for all to anon, authenticated using (false) with check (false);
create policy workflow_audit_deny_anon on workflow_audit
  for all to anon, authenticated using (false) with check (false);
create policy skill_audit_deny_anon on skill_audit
  for all to anon, authenticated using (false) with check (false);
create policy model_usage_deny_anon on model_usage
  for all to anon, authenticated using (false) with check (false);

revoke update, delete on workflow_audit from anon, authenticated, public;
revoke update, delete on skill_audit from anon, authenticated, public;
revoke update, delete on model_usage from anon, authenticated, public;

create or replace function forbid_audit_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'audit tables are append-only';
end;
$$;

drop trigger if exists workflow_audit_append_only on workflow_audit;
create trigger workflow_audit_append_only
  before update or delete on workflow_audit
  for each row execute procedure forbid_audit_mutation();

drop trigger if exists skill_audit_append_only on skill_audit;
create trigger skill_audit_append_only
  before update or delete on skill_audit
  for each row execute procedure forbid_audit_mutation();

drop trigger if exists model_usage_append_only on model_usage;
create trigger model_usage_append_only
  before update or delete on model_usage
  for each row execute procedure forbid_audit_mutation();
