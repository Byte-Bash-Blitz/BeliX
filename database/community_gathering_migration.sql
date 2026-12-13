-- Community Gathering Tracker: clan-wise fixed slots and cancellation support.
-- Run this migration in the Supabase SQL editor; legacy rows without clan IDs stay unassigned.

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
    alter table public.community_gathering_config alter column clan_id drop not null;
  end if;
end $$;

create unique index if not exists idx_community_gathering_config_clan
  on public.community_gathering_config (guild_id, clan_id)
  where clan_id is not null;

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
    alter table public.community_clan_members alter column clan_id drop not null;
  end if;
end $$;

create index if not exists idx_community_clan_members_active
  on public.community_clan_members (clan_id, active);

create unique index if not exists idx_community_clan_members_clan
  on public.community_clan_members (discord_user_id, clan_id)
  where clan_id is not null;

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
  slot_booking_id text null,
  status text not null default 'live',
  cancelled_by text null,
  cancelled_at timestamp with time zone null,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_gathering_sessions_status_check
    check (status in ('live', 'completed', 'interrupted'))
);

alter table public.community_gathering_sessions
  drop constraint if exists community_gathering_sessions_status_check;

alter table public.community_gathering_sessions
  add column if not exists cancelled_by text null;

alter table public.community_gathering_sessions
  add column if not exists cancelled_at timestamp with time zone null;

alter table public.community_gathering_sessions
  add constraint community_gathering_sessions_status_check
  check (status in ('live', 'completed', 'interrupted', 'cancelled'));

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.community_gathering_sessions'::regclass
      and conname = 'community_gathering_sessions_clan_id_required'
  ) then
    alter table public.community_gathering_sessions
      add constraint community_gathering_sessions_clan_id_required
      check (clan_id is not null) not valid;
  end if;
end $$;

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

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.community_gathering_attendance'::regclass
      and conname = 'community_gathering_attendance_clan_id_required'
  ) then
    alter table public.community_gathering_attendance
      add constraint community_gathering_attendance_clan_id_required
      check (clan_id is not null) not valid;
  end if;
end $$;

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

create table if not exists public.community_gathering_slot_bookings (
  booking_id text primary key,
  community_server_id text not null,
  clan_id text not null,
  clan_name text not null,
  meeting_date date not null,
  start_time time without time zone not null,
  timezone text not null default 'Asia/Kolkata',
  status text not null default 'confirmed',
  confirmed_by text not null,
  cancelled_by text null,
  cancelled_at timestamp with time zone null,
  gathering_id text null references public.community_gathering_sessions(gathering_id) on delete set null,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint community_gathering_slot_bookings_status_check
    check (status in ('booked', 'confirmed', 'completed', 'cancelled'))
);

alter table public.community_gathering_sessions
  add column if not exists slot_booking_id text null;

create unique index if not exists idx_community_gathering_slot_bookings_active
  on public.community_gathering_slot_bookings
    (community_server_id, clan_id, meeting_date, start_time)
  where status in ('booked', 'confirmed');

create index if not exists idx_community_gathering_slot_bookings_clan_date
  on public.community_gathering_slot_bookings (community_server_id, clan_id, meeting_date);

create table if not exists public.community_gathering_submissions (
  submission_id text primary key,
  gathering_id text null references public.community_gathering_sessions(gathering_id) on delete set null,
  community_server_id text not null,
  clan_id text not null,
  channel_id text not null,
  message_id text not null unique,
  submitted_by text not null,
  screenshot_url text not null,
  description text not null,
  qualified_member_count integer not null default 0,
  total_participant_count integer not null default 0,
  min_members_required integer not null default 5,
  min_member_seconds_required integer not null default 3600,
  eligible boolean not null default false,
  verification_status text not null default 'rejected_no_session',
  created_at timestamp with time zone not null default now()
);

create index if not exists idx_community_gathering_submissions_clan_date
  on public.community_gathering_submissions (clan_id, created_at desc);
