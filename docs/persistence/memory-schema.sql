-- Shared memory tables used by sdk/MemoryClient.js.
-- Apply this in the same Supabase project as the workflow schema.
-- Issue #132: enable RLS and deny anon/authenticated Data API access.
-- The app uses SUPABASE_SERVICE_ROLE_KEY, which bypasses RLS.

create table if not exists memory_sessions (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text,
  agent_source text not null,
  topic        text,
  status       text not null default 'active',
  created_at   timestamptz not null default now()
);

create table if not exists memory_entries (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          text,
  session_id         uuid references memory_sessions (id),
  agent_source       text not null,
  entry_type         text not null,
  title              text,
  content            text,
  related_entry_ids  jsonb not null default '[]'::jsonb,
  metadata           jsonb not null default '{}'::jsonb,
  expires_at         timestamptz,
  created_at         timestamptz not null default now()
);

create index if not exists memory_entries_tenant_id_idx on memory_entries (tenant_id);
create index if not exists memory_entries_session_id_idx on memory_entries (session_id);
create index if not exists memory_sessions_tenant_id_idx on memory_sessions (tenant_id);

alter table memory_sessions enable row level security;
alter table memory_entries enable row level security;

drop policy if exists memory_sessions_deny_anon on memory_sessions;
drop policy if exists memory_entries_deny_anon on memory_entries;

create policy memory_sessions_deny_anon on memory_sessions
  for all to anon, authenticated using (false) with check (false);
create policy memory_entries_deny_anon on memory_entries
  for all to anon, authenticated using (false) with check (false);
