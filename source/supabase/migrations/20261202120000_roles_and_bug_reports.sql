-- AnimeStudio: staff/tester ranks and in-app bug reports.
-- NOT applied yet — apply with the Supabase connector or `supabase db push`.
--
-- Ranks (profiles.role):
--   owner  — project lead: everything, no AI limits
--   admin  — staff: Pro features, higher AI quota, reads and triages bug reports
--   beta   — testers / promoters: Pro features while role_expires_at is in the future
-- Ranks are written ONLY by the server / dashboard (users can't edit their profile row).

alter table public.profiles
  add column if not exists role text check (role in ('owner', 'admin', 'beta')),
  add column if not exists role_expires_at timestamptz;

-- the old flag keeps working: is_admin users become admins
update public.profiles set role = 'admin' where is_admin and role is null;

create table if not exists public.bug_reports (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  description text not null check (char_length(description) between 3 and 4000),
  app_version text check (char_length(app_version) <= 40),
  platform text check (char_length(platform) <= 40),
  system_info jsonb,
  recent_errors text check (char_length(recent_errors) <= 20000),
  -- small JPEG (data URL) of the composition viewer, optional
  screenshot text check (char_length(screenshot) <= 600000),
  status text not null default 'new' check (status in ('new', 'reviewing', 'fixed', 'wont_fix', 'duplicate')),
  staff_note text check (char_length(staff_note) <= 2000)
);
create index if not exists bug_reports_status on public.bug_reports (status, created_at desc);

alter table public.bug_reports enable row level security;

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.role in ('owner', 'admin'));
$$;
revoke execute on function public.is_staff() from public, anon;
grant execute on function public.is_staff() to authenticated;

-- users file their own reports and see them; staff see and triage all of them
create policy "file own report" on public.bug_reports for insert to authenticated
  with check ((select auth.uid()) = user_id and status = 'new' and staff_note is null);
create policy "read own or staff" on public.bug_reports for select to authenticated
  using ((select auth.uid()) = user_id or (select public.is_staff()));
create policy "staff triage" on public.bug_reports for update to authenticated
  using ((select public.is_staff())) with check ((select public.is_staff()));

revoke all on public.bug_reports from anon;
grant select, insert on public.bug_reports to authenticated;
grant update (status, staff_note) on public.bug_reports to authenticated;

-- flood guard: at most 10 reports per user per hour
create or replace function public.bug_report_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.bug_reports b where b.user_id = new.user_id and b.created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many bug reports — try again in an hour';
  end if;
  return new;
end;
$$;
revoke execute on function public.bug_report_rate_limit() from public, anon, authenticated;
drop trigger if exists bug_report_rate_limit on public.bug_reports;
create trigger bug_report_rate_limit before insert on public.bug_reports
  for each row execute procedure public.bug_report_rate_limit();
