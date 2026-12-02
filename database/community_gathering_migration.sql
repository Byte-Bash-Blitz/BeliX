-- Community Gathering Tracker (Phase 1)
-- Run this migration in the Supabase SQL editor.

create table if not exists public.community_gathering_config (
  guild_id text not null,
  gathering_voice_channel_id text not null,
  report_channel_id text null,
  screenshot_channel_id text null,
  clan_id text not null,
  clan_name text not null,
  enabled boolean not null default false,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_gathering_config_pkey primary key (guild_id, clan_id)
);

-- Upgrade an earlier single-clan version of this table if it was already created.
alter table public.community_gathering_config
  add column if not exists clan_id text;

update public.community_gathering_config
set clan_id = 'AURA7F'
where clan_id is null;

alter table public.community_gathering_config
  alter column clan_id set not null;

do $$
declare
  primary_key_name text;
  primary_key_definition text;
begin
  select conname, pg_get_constraintdef(oid)
    into primary_key_name, primary_key_definition
  from pg_constraint
  where conrelid = 'public.community_gathering_config'::regclass
    and contype = 'p';

  if primary_key_name is not null
    and primary_key_definition <> 'PRIMARY KEY (guild_id, clan_id)' then
    execute format('alter table public.community_gathering_config drop constraint %I', primary_key_name);
    primary_key_name := null;
  end if;

  if primary_key_name is null then
    alter table public.community_gathering_config
      add constraint community_gathering_config_pkey primary key (guild_id, clan_id);
  end if;
end $$;

create table if not exists public.community_clan_members (
  discord_user_id text not null,
  clan_id text not null,
  clan_name text not null,
  active boolean not null default true,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_clan_members_pkey primary key (discord_user_id, clan_id)
);

alter table public.community_clan_members
  add column if not exists clan_id text;

update public.community_clan_members
set clan_id = 'AURA7F'
where clan_id is null;

alter table public.community_clan_members
  alter column clan_id set not null;

do $$
declare
  primary_key_name text;
  primary_key_definition text;
begin
  select conname, pg_get_constraintdef(oid)
    into primary_key_name, primary_key_definition
  from pg_constraint
  where conrelid = 'public.community_clan_members'::regclass
    and contype = 'p';

  if primary_key_name is not null
    and primary_key_definition <> 'PRIMARY KEY (discord_user_id, clan_id)' then
    execute format('alter table public.community_clan_members drop constraint %I', primary_key_name);
    primary_key_name := null;
  end if;

  if primary_key_name is null then
    alter table public.community_clan_members
      add constraint community_clan_members_pkey primary key (discord_user_id, clan_id);
  end if;
end $$;

create index if not exists idx_community_clan_members_active
  on public.community_clan_members (clan_id, active);

create table if not exists public.community_gathering_sessions (
  gathering_id text primary key,
  community_server_id text not null,
  clan_id text null,
  clan_name text not null,
  voice_channel_id text not null,
  start_time timestamp with time zone not null,
  end_time timestamp with time zone null,
  duration_seconds integer not null default 0,
  total_clan_members_participated integer not null default 0,
  status text not null default 'live',
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_gathering_sessions_status_check
    check (status in ('live', 'completed', 'interrupted'))
);

create index if not exists idx_community_gathering_sessions_live
  on public.community_gathering_sessions (status, community_server_id, clan_id);

create unique index if not exists idx_community_gathering_sessions_one_live_per_clan
  on public.community_gathering_sessions (community_server_id, clan_id)
  where status = 'live';

create table if not exists public.community_gathering_attendance (
  attendance_id text primary key,
  gathering_id text not null references public.community_gathering_sessions(gathering_id) on delete cascade,
  discord_user_id text not null,
  clan_id text null,
  first_join_time timestamp with time zone not null,
  last_leave_time timestamp with time zone null,
  total_attendance_seconds integer not null default 0,
  rejoin_count integer not null default 0,
  current_voice_status text not null default 'outside',
  attendance_status text not null default 'present',
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_gathering_attendance_unique
    unique (gathering_id, discord_user_id)
);

create table if not exists public.community_gathering_intervals (
  interval_id text primary key,
  gathering_id text not null references public.community_gathering_sessions(gathering_id) on delete cascade,
  discord_user_id text not null,
  joined_at timestamp with time zone not null,
  left_at timestamp with time zone null,
  duration_seconds integer not null default 0,
  created_at timestamp with time zone not null default now(),
  constraint community_gathering_intervals_time_check
    check (left_at is null or left_at >= joined_at),
  constraint community_gathering_intervals_unique_join
    unique (gathering_id, discord_user_id, joined_at)
);

create index if not exists idx_community_gathering_intervals_live
  on public.community_gathering_intervals (gathering_id, left_at);
