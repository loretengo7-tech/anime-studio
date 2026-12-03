-- AnimeStudio: admin panel (owner / admin), plans Básico / Full, free plan grants, AI quotas in the
-- database, append-only audit log, server-side inactivity for admin sessions.
--
-- Every admin request goes through the Edge Function "admin", which checks the session, the rank in
-- `profiles`, 2FA (aal2) and inactivity, then calls admin_query / admin_exec with the service role.
-- Those functions check the actor's rank AGAIN, apply the per-action rules and write the audit log in
-- the same transaction. Nothing here is callable by anon / authenticated users.

-- ------------------------------------------------------------------ tighten existing grants
revoke update, delete, truncate, trigger, references on public.bug_reports from authenticated;
grant update (status, staff_note) on public.bug_reports to authenticated;
revoke truncate, trigger, references on public.profiles, public.subscriptions, public.ai_usage from authenticated;

-- roto IA usage is counted too (the app will log it)
alter table public.ai_usage drop constraint ai_usage_kind_check;
alter table public.ai_usage add constraint ai_usage_kind_check check (kind in ('template', 'chat', 'roto'));

-- ------------------------------------------------------------------ effective rank
-- owner / admin / beta, with expiry for every rank; the old is_admin flag counts as admin
create or replace function public.admin_effective_role(p_user uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p.role is not null and (p.role_expires_at is null or p.role_expires_at > now()) then p.role
    when p.role is null and p.is_admin then 'admin'
  end
  from public.profiles p
  where p.id = p_user
$$;
revoke execute on function public.admin_effective_role(uuid) from public, anon, authenticated;

-- staff policies on bug_reports now also require 2FA (aal2) and a rank that has not expired
create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2'
     and coalesce(public.admin_effective_role((select auth.uid())) in ('owner', 'admin'), false);
$$;
revoke execute on function public.is_staff() from public, anon;
grant execute on function public.is_staff() to authenticated;

-- ------------------------------------------------------------------ plans: Básico / Full
update public.subscriptions set plan = 'full' where plan = 'pro';
alter table public.subscriptions alter column plan set default 'full';
alter table public.subscriptions add constraint subscriptions_plan_check check (plan in ('basic', 'full'));
alter table public.subscriptions
  add column if not exists billing text check (billing in ('month', 'year')),
  add column if not exists price_id text,
  add column if not exists cancel_at_period_end boolean not null default false;

-- prices (owner only changes them; synced to Paddle once it is connected)
create table public.prices (
  id text primary key check (id in ('basic_month', 'basic_year', 'full_month', 'full_year')),
  tier text not null check (tier in ('basic', 'full')),
  billing text not null check (billing in ('month', 'year')),
  amount_cents integer not null check (amount_cents between 100 and 100000),
  currency text not null default 'USD',
  paddle_price_id text,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into public.prices (id, tier, billing, amount_cents) values
  ('basic_month', 'basic', 'month', 1300), ('basic_year', 'basic', 'year', 12900),
  ('full_month', 'full', 'month', 2500), ('full_year', 'full', 'year', 21900);

-- discounts for events, with dates
create table public.discount_events (
  id bigint generated always as identity primary key,
  name text not null check (char_length(name) between 1 and 80),
  code text not null unique check (code ~ '^[A-Z0-9_-]{3,24}$'),
  percent integer not null check (percent between 1 and 90),
  applies_to text[] not null default array['basic_month', 'basic_year', 'full_month', 'full_year'],
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  active boolean not null default true,
  paddle_discount_id text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

-- free plan for a while (given / removed by owner and admins)
create table public.plan_grants (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  tier text not null check (tier in ('basic', 'full')),
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null,
  reason text check (char_length(reason) <= 300),
  granted_by uuid,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by uuid,
  check (ends_at > starts_at)
);
create index plan_grants_user on public.plan_grants (user_id, ends_at desc);

-- ------------------------------------------------------------------ AI quotas (per month)
-- null = unlimited. Owner is always unlimited.
create table public.ai_limits (
  scope text primary key check (scope in ('basic', 'full', 'beta', 'admin')),
  template integer check (template between 0 and 1000000),
  chat integer check (chat between 0 and 1000000),
  roto integer check (roto between 0 and 1000000),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into public.ai_limits (scope, template, chat, roto) values
  ('basic', 25, 300, 25),
  ('full', 100, 1000, null),
  ('beta', 25, 150, null),
  ('admin', 100, 500, null);

-- per-user override: a non-null value replaces the plan/rank value for that kind
create table public.ai_limit_overrides (
  user_id uuid primary key references auth.users (id) on delete cascade,
  template integer check (template between 0 and 1000000),
  chat integer check (chat between 0 and 1000000),
  roto integer check (roto between 0 and 1000000),
  expires_at timestamptz,
  note text check (char_length(note) <= 300),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ downloads (GitHub Releases), saved daily
create table public.release_stats (
  day date not null default current_date,
  version text not null,
  asset text not null,
  downloads integer not null,
  published_at timestamptz,
  fetched_at timestamptz not null default now(),
  primary key (day, version, asset)
);

-- ------------------------------------------------------------------ audit log (append-only)
-- no foreign keys on purpose: deleting a user must not touch the log
create table public.admin_audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id uuid,
  actor_email text,
  actor_role text,
  action text not null,
  outcome text not null default 'ok' check (outcome in ('ok', 'denied', 'error')),
  target_user_id uuid,
  target_email text,
  details jsonb not null default '{}',
  ip text,
  user_agent text
);
create index admin_audit_at on public.admin_audit_log (at desc);
create index admin_audit_actor on public.admin_audit_log (actor_id, at desc);
create index admin_audit_target on public.admin_audit_log (target_user_id, at desc);

create or replace function public.admin_audit_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'admin_audit_log is append-only';
end;
$$;
create trigger admin_audit_no_update before update or delete on public.admin_audit_log
  for each row execute function public.admin_audit_immutable();
create trigger admin_audit_no_truncate before truncate on public.admin_audit_log
  for each statement execute function public.admin_audit_immutable();
revoke execute on function public.admin_audit_immutable() from public, anon, authenticated;

-- ------------------------------------------------------------------ admin sessions (inactivity)
create table public.admin_sessions (
  session_id uuid primary key,
  user_id uuid not null,
  started_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text,
  ip text,
  user_agent text
);

-- ------------------------------------------------------------------ lock the new tables
alter table public.prices enable row level security;
alter table public.discount_events enable row level security;
alter table public.plan_grants enable row level security;
alter table public.ai_limits enable row level security;
alter table public.ai_limit_overrides enable row level security;
alter table public.release_stats enable row level security;
alter table public.admin_audit_log enable row level security;
alter table public.admin_sessions enable row level security;
revoke all on public.prices, public.discount_events, public.plan_grants, public.ai_limits, public.ai_limit_overrides,
  public.release_stats, public.admin_audit_log, public.admin_sessions from anon, authenticated;
-- (no policies: only the server, through the functions below, reads or writes them)
-- prices are public (the website will show them); only the server writes them
grant select on public.prices to anon, authenticated;
create policy "public prices" on public.prices for select to anon, authenticated using (true);

-- ------------------------------------------------------------------ ranks: nobody changes their own; only the owner
create or replace function public.protect_profile_rank()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid;
begin
  if new.role is not distinct from old.role
     and new.role_expires_at is not distinct from old.role_expires_at
     and new.is_admin is not distinct from old.is_admin then
    return new;
  end if;
  -- direct SQL by the project owner (dashboard, migrations) has no API request context
  if coalesce(current_setting('request.jwt.claims', true), '') = '' then
    return new;
  end if;
  -- through the API: only inside admin_exec('set_role'), with an owner as actor
  v_actor := nullif(current_setting('app.rank_actor', true), '')::uuid;
  if v_actor is null then
    raise exception 'ranks can only be changed by the owner from the admin panel';
  end if;
  if v_actor = new.id then
    raise exception 'nobody can change their own rank';
  end if;
  if public.admin_effective_role(v_actor) is distinct from 'owner' then
    raise exception 'only the owner can change ranks';
  end if;
  if new.role = 'owner' or old.role = 'owner' then
    raise exception 'the owner rank is only managed with SQL';
  end if;
  return new;
end;
$$;
revoke execute on function public.protect_profile_rank() from public, anon, authenticated;
create trigger protect_profile_rank before update on public.profiles
  for each row execute function public.protect_profile_rank();

-- ------------------------------------------------------------------ account status (single source of truth)
-- Used by the "ai" function (the app) and by the admin panel.
create or replace function public.account_status(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := public.admin_effective_role(p_user);
  v_role_exp timestamptz;
  v_sub public.subscriptions%rowtype;
  v_has_sub boolean;
  v_paid_tier text;
  v_grant public.plan_grants%rowtype;
  v_has_grant boolean;
  v_tier text;
  v_source text;
  v_scopes text[] := '{}';
  v_lt integer; v_lc integer; v_lr integer;
  v_ovr public.ai_limit_overrides%rowtype;
  v_used_t integer; v_used_c integer; v_used_r integer;
  v_banned boolean;
  v_month timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
begin
  select role_expires_at into v_role_exp from public.profiles where id = p_user;

  select * into v_sub from public.subscriptions where user_id = p_user;
  v_has_sub := found;
  if v_has_sub and (v_sub.status in ('active', 'trialing')
      or (v_sub.status = 'canceled' and v_sub.current_period_end > now())) then
    v_paid_tier := v_sub.plan;
  end if;

  select * into v_grant from public.plan_grants g
   where g.user_id = p_user and g.revoked_at is null and g.starts_at <= now() and g.ends_at > now()
   order by (g.tier = 'full') desc, g.ends_at desc
   limit 1;
  v_has_grant := found;

  -- plan tier: the best of paid subscription, free grant, rank (any rank = Full features)
  if v_paid_tier = 'full' then v_tier := 'full'; v_source := 'paddle';
  elsif v_has_grant and v_grant.tier = 'full' then v_tier := 'full'; v_source := 'grant';
  elsif v_role is not null then v_tier := 'full'; v_source := 'role';
  elsif v_paid_tier = 'basic' then v_tier := 'basic'; v_source := 'paddle';
  elsif v_has_grant then v_tier := 'basic'; v_source := 'grant';
  end if;

  -- quotas: the most generous of the paid/grant plan and the rank (null = unlimited)
  if v_paid_tier is not null then v_scopes := v_scopes || v_paid_tier; end if;
  if v_has_grant then v_scopes := v_scopes || v_grant.tier; end if;
  if v_role in ('admin', 'beta') then v_scopes := v_scopes || v_role; end if;
  if cardinality(v_scopes) = 0 then
    v_lt := 0; v_lc := 0; v_lr := 0;
  else
    select case when bool_or(template is null) then null else max(template) end,
           case when bool_or(chat is null) then null else max(chat) end,
           case when bool_or(roto is null) then null else max(roto) end
      into v_lt, v_lc, v_lr
      from public.ai_limits where scope = any (v_scopes);
  end if;
  select * into v_ovr from public.ai_limit_overrides o
   where o.user_id = p_user and (o.expires_at is null or o.expires_at > now());
  if found then
    v_lt := coalesce(v_ovr.template, v_lt);
    v_lc := coalesce(v_ovr.chat, v_lc);
    v_lr := coalesce(v_ovr.roto, v_lr);
  end if;

  select count(*) filter (where kind = 'template'), count(*) filter (where kind = 'chat'), count(*) filter (where kind = 'roto')
    into v_used_t, v_used_c, v_used_r
    from public.ai_usage where user_id = p_user and created_at >= v_month;

  select coalesce(u.banned_until > now(), false) into v_banned from auth.users u where u.id = p_user;

  return jsonb_build_object(
    'role', v_role,
    'isAdmin', coalesce(v_role in ('owner', 'admin'), false),
    'pro', v_tier is not null,
    'tier', v_tier,
    'source', v_source,
    'status', case when v_has_sub then v_sub.status else 'none' end,
    'billing', case when v_has_sub then v_sub.billing end,
    'periodEnd', case when v_has_sub then v_sub.current_period_end end,
    'cancelAtPeriodEnd', case when v_has_sub then v_sub.cancel_at_period_end else false end,
    'grantEnd', case when v_has_grant then v_grant.ends_at end,
    'grantTier', case when v_has_grant then v_grant.tier end,
    'roleExpiresAt', case when v_role is not null then v_role_exp end,
    'banned', coalesce(v_banned, false),
    'used', jsonb_build_object('template', v_used_t, 'chat', v_used_c, 'roto', v_used_r),
    'limits', case when v_role = 'owner' then null
                   else jsonb_build_object('template', v_lt, 'chat', v_lc, 'roto', v_lr) end
  );
end;
$$;
revoke execute on function public.account_status(uuid) from public, anon, authenticated;
grant execute on function public.account_status(uuid) to service_role;

-- ------------------------------------------------------------------ audit helpers
create or replace function public.admin_log(p_ctx jsonb, p_action text, p_outcome text, p_target uuid, p_details jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := nullif(p_ctx ->> 'actor', '')::uuid;
  v_id bigint;
begin
  insert into public.admin_audit_log (actor_id, actor_email, actor_role, action, outcome, target_user_id, target_email, details, ip, user_agent)
  values (v_actor, (select email from auth.users where id = v_actor), public.admin_effective_role(v_actor),
          left(p_action, 60), coalesce(p_outcome, 'ok'), p_target, (select email from auth.users where id = p_target),
          coalesce(p_details, '{}'::jsonb), left(p_ctx ->> 'ip', 100), left(p_ctx ->> 'ua', 300))
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.admin_log(jsonb, text, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.admin_log(jsonb, text, text, uuid, jsonb) to service_role;

create or replace function public.admin_deny(p_ctx jsonb, p_action text, p_target uuid, p_msg text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.admin_log(p_ctx, p_action, 'denied', p_target, jsonb_build_object('why', p_msg));
  return jsonb_build_object('error', 'forbidden', 'message', p_msg);
end;
$$;
revoke execute on function public.admin_deny(jsonb, text, uuid, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ gate for every admin request
-- rank (owner/admin, not expired, not banned) + 2FA (aal2) + admin session: starts only with a TOTP
-- code from the last 15 minutes, ends after 15 minutes without requests or 8 hours in total.
-- When it ends, the login session itself is deleted (its refresh token stops working).
create or replace function public.admin_gate(p_ctx jsonb, p_session uuid, p_aal text, p_end boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (p_ctx ->> 'actor')::uuid;
  v_role text := public.admin_effective_role(v_actor);
  v_mfa boolean;
  v_totp timestamptz;
  s public.admin_sessions%rowtype;
  v_reason text;
begin
  if v_role is null or v_role not in ('owner', 'admin')
     or exists (select 1 from auth.users u where u.id = v_actor and u.banned_until > now()) then
    -- log denied access at most once every 10 minutes per user (no audit spam)
    if not exists (select 1 from public.admin_audit_log a where a.actor_id = v_actor and a.action = 'access'
                   and a.outcome = 'denied' and a.at > now() - interval '10 minutes') then
      perform public.admin_log(p_ctx, 'access', 'denied', null, jsonb_build_object('why', 'not staff'));
    end if;
    return jsonb_build_object('error', 'forbidden', 'message', 'Esta cuenta no tiene acceso al panel.');
  end if;

  v_mfa := exists (select 1 from auth.mfa_factors f where f.user_id = v_actor and f.status = 'verified');
  if coalesce(p_aal, '') <> 'aal2' then
    return jsonb_build_object('error', 'mfa_required', 'enrolled', v_mfa,
      'message', 'Falta la verificación en dos pasos.');
  end if;
  if p_session is null then
    return jsonb_build_object('error', 'session', 'message', 'Sesión inválida.');
  end if;

  select * into s from public.admin_sessions where session_id = p_session for update;
  if not found then
    if p_end then return jsonb_build_object('ok', true, 'ended', true); end if;
    -- a new admin session needs a fresh 2FA code (last 15 min) on this login session
    select max(greatest(c.created_at, c.updated_at)) into v_totp
      from auth.mfa_amr_claims c where c.session_id = p_session and c.authentication_method = 'totp';
    if v_totp is null or v_totp < now() - interval '15 minutes' then
      return jsonb_build_object('error', 'reauth', 'message', 'Volvé a poner el código de verificación.');
    end if;
    insert into public.admin_sessions (session_id, user_id, ip, user_agent)
    values (p_session, v_actor, left(p_ctx ->> 'ip', 100), left(p_ctx ->> 'ua', 300));
    perform public.admin_log(p_ctx, 'session_start', 'ok', null, jsonb_build_object('session', p_session));
    return jsonb_build_object('ok', true, 'role', v_role, 'idle_seconds', 900);
  end if;

  if s.user_id <> v_actor or s.ended_at is not null then
    return jsonb_build_object('error', 'session_ended', 'message', 'La sesión del panel terminó. Entrá de nuevo.');
  end if;
  v_reason := case
    when p_end then 'logout'
    when s.last_seen < now() - interval '15 minutes' then 'idle'
    when s.started_at < now() - interval '8 hours' then 'max_age' end;
  if v_reason is not null then
    update public.admin_sessions set ended_at = now(), end_reason = v_reason where session_id = p_session;
    delete from auth.sessions where id = p_session and user_id = v_actor;  -- also revokes its refresh tokens
    perform public.admin_log(p_ctx, 'session_end', 'ok', null, jsonb_build_object('session', p_session, 'reason', v_reason));
    if p_end then return jsonb_build_object('ok', true, 'ended', true); end if;
    return jsonb_build_object('error', 'session_ended', 'reason', v_reason,
      'message', case v_reason when 'idle' then 'Se cerró la sesión por inactividad (15 min).'
                               else 'La sesión del panel venció (8 h). Entrá de nuevo.' end);
  end if;
  update public.admin_sessions set last_seen = now() where session_id = p_session;
  return jsonb_build_object('ok', true, 'role', v_role, 'idle_seconds', 900);
end;
$$;
revoke execute on function public.admin_gate(jsonb, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.admin_gate(jsonb, uuid, text, boolean) to service_role;

-- ------------------------------------------------------------------ admin reads
create or replace function public.admin_query(p_ctx jsonb, p_query text, p_args jsonb default '{}')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (p_ctx ->> 'actor')::uuid;
  v_role text := public.admin_effective_role(v_actor);
  v_target uuid := nullif(p_args ->> 'user_id', '')::uuid;
  v_limit integer := least(greatest(coalesce((p_args ->> 'limit')::integer, 50), 1), 200);
  v_offset integer := greatest(coalesce((p_args ->> 'offset')::integer, 0), 0);
  v_q text := nullif(trim(p_args ->> 'q'), '');
  v_like text;
  v_month timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
  v_out jsonb;
begin
  if v_role is null or v_role not in ('owner', 'admin') then
    return jsonb_build_object('error', 'forbidden', 'message', 'Solo owner y admin.');
  end if;
  if v_q is not null then
    v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  case p_query
  when 'overview' then
    select jsonb_build_object(
      'users', jsonb_build_object(
        'total', (select count(*) from auth.users),
        'last7', (select count(*) from auth.users where created_at > now() - interval '7 days'),
        'last30', (select count(*) from auth.users where created_at > now() - interval '30 days'),
        'banned', (select count(*) from auth.users where banned_until > now()),
        'confirmed', (select count(*) from auth.users where email_confirmed_at is not null)),
      'signups', (select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'n', d.n) order by d.day), '[]'::jsonb)
                  from (select gs::date as day, (select count(*) from auth.users u where u.created_at::date = gs::date) as n
                          from generate_series(current_date - 29, current_date, interval '1 day') gs) d),
      'staff', (select jsonb_build_object(
                  'owner', count(*) filter (where r = 'owner'), 'admin', count(*) filter (where r = 'admin'),
                  'beta', count(*) filter (where r = 'beta'),
                  'staff_without_2fa', count(*) filter (where r in ('owner', 'admin') and not exists (
                      select 1 from auth.mfa_factors f where f.user_id = x.id and f.status = 'verified')))
                from (select p.id, public.admin_effective_role(p.id) as r from public.profiles p) x),
      'paid', (select jsonb_build_object(
                  'basic_month', count(*) filter (where plan = 'basic' and billing = 'month'),
                  'basic_year', count(*) filter (where plan = 'basic' and billing = 'year'),
                  'full_month', count(*) filter (where plan = 'full' and billing = 'month'),
                  'full_year', count(*) filter (where plan = 'full' and billing = 'year'),
                  'total', count(*),
                  'past_due', (select count(*) from public.subscriptions where status = 'past_due'))
               from public.subscriptions
               where status in ('active', 'trialing') or (status = 'canceled' and current_period_end > now())),
      'grants', (select jsonb_build_object('basic', count(*) filter (where tier = 'basic'), 'full', count(*) filter (where tier = 'full'))
                 from public.plan_grants where revoked_at is null and starts_at <= now() and ends_at > now()),
      'mrr_cents', (select coalesce(sum(case when s.billing = 'year' then pr.amount_cents / 12.0 else pr.amount_cents end), 0)::integer
                    from public.subscriptions s join public.prices pr on pr.tier = s.plan and pr.billing = s.billing
                    where s.status in ('active', 'trialing')),
      'ai', (select jsonb_build_object(
                'template', count(*) filter (where kind = 'template'), 'chat', count(*) filter (where kind = 'chat'),
                'roto', count(*) filter (where kind = 'roto'),
                'input_tokens', coalesce(sum(input_tokens), 0), 'output_tokens', coalesce(sum(output_tokens), 0),
                'users', count(distinct user_id))
             from public.ai_usage where created_at >= v_month),
      'ai_top', (select coalesce(jsonb_agg(t order by t.n desc), '[]'::jsonb) from (
                   select a.user_id, u.email, count(*) as n from public.ai_usage a join auth.users u on u.id = a.user_id
                   where a.created_at >= v_month group by a.user_id, u.email order by count(*) desc limit 5) t),
      'bugs', (select jsonb_object_agg(status, n) from (select status, count(*) as n from public.bug_reports group by status) b),
      'downloads', (select jsonb_build_object('total', coalesce(sum(downloads), 0), 'day', max(day))
                    from public.release_stats where day = (select max(day) from public.release_stats)),
      'paddle', false,
      'month_start', v_month
    ) into v_out;
    return v_out;

  when 'users' then
    select jsonb_build_object('rows', coalesce(jsonb_agg(r order by r.created_at desc), '[]'::jsonb), 'limit', v_limit, 'offset', v_offset)
      into v_out
      from (
        select u.id, u.email, p.display_name, u.created_at, u.last_sign_in_at, u.banned_until,
               public.admin_effective_role(u.id) as role, p.role_expires_at,
               (public.account_status(u.id) ->> 'tier') as tier,
               (public.account_status(u.id) ->> 'source') as source,
               u.email_confirmed_at is not null as confirmed,
               exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified') as mfa
          from auth.users u left join public.profiles p on p.id = u.id
         where (v_like is null or u.email ilike v_like or p.display_name ilike v_like or u.id::text = v_q)
           and case coalesce(p_args ->> 'filter', 'all')
                 when 'staff' then public.admin_effective_role(u.id) is not null
                 when 'banned' then u.banned_until > now()
                 when 'plan' then (public.account_status(u.id) ->> 'source') in ('paddle', 'grant')
                 else true end
         order by u.created_at desc
         limit v_limit offset v_offset) r;
    return v_out;

  when 'user' then
    if v_target is null or not exists (select 1 from auth.users where id = v_target) then
      return jsonb_build_object('error', 'not_found', 'message', 'Ese usuario no existe.');
    end if;
    select jsonb_build_object(
      'user', (select jsonb_build_object('id', u.id, 'email', u.email, 'created_at', u.created_at,
                 'last_sign_in_at', u.last_sign_in_at, 'banned_until', u.banned_until,
                 'providers', u.raw_app_meta_data -> 'providers', 'confirmed', u.email_confirmed_at is not null,
                 'mfa', exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified'))
               from auth.users u where u.id = v_target),
      'profile', (select jsonb_build_object('display_name', p.display_name, 'role', p.role, 'role_expires_at', p.role_expires_at)
                  from public.profiles p where p.id = v_target),
      'account', public.account_status(v_target),
      'subscription', (select to_jsonb(s) - 'user_id' from public.subscriptions s where s.user_id = v_target),
      'grants', (select coalesce(jsonb_agg(to_jsonb(g) - 'user_id' order by g.created_at desc), '[]'::jsonb)
                 from public.plan_grants g where g.user_id = v_target),
      'limits_override', (select to_jsonb(o) - 'user_id' from public.ai_limit_overrides o where o.user_id = v_target),
      'bugs', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'created_at', b.created_at, 'status', b.status,
                 'description', left(b.description, 200)) order by b.created_at desc), '[]'::jsonb)
               from (select * from public.bug_reports where user_id = v_target order by created_at desc limit 10) b),
      'activity', (select coalesce(jsonb_agg(to_jsonb(a) - 'user_agent' order by a.at desc), '[]'::jsonb)
                   from (select * from public.admin_audit_log where target_user_id = v_target order by at desc limit 20) a)
    ) into v_out;
    return v_out;

  when 'subscriptions' then
    select jsonb_build_object(
      'paid', (select coalesce(jsonb_agg(jsonb_build_object('user_id', s.user_id, 'email', u.email, 'plan', s.plan,
                 'billing', s.billing, 'status', s.status, 'current_period_end', s.current_period_end,
                 'cancel_at_period_end', s.cancel_at_period_end, 'provider_subscription_id', s.provider_subscription_id)
                 order by s.updated_at desc), '[]'::jsonb)
               from public.subscriptions s join auth.users u on u.id = s.user_id where s.status <> 'none'),
      'grants', (select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'user_id', g.user_id, 'email', u.email, 'tier', g.tier,
                   'starts_at', g.starts_at, 'ends_at', g.ends_at, 'reason', g.reason, 'granted_by', gb.email,
                   'revoked_at', g.revoked_at) order by g.ends_at desc), '[]'::jsonb)
                 from public.plan_grants g join auth.users u on u.id = g.user_id left join auth.users gb on gb.id = g.granted_by
                 where g.revoked_at is null and g.ends_at > now()),
      'paddle', false
    ) into v_out;
    return v_out;

  when 'staff' then
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'email', u.email, 'display_name', p.display_name,
             'role', p.role, 'effective_role', public.admin_effective_role(p.id), 'role_expires_at', p.role_expires_at,
             'mfa', exists (select 1 from auth.mfa_factors f where f.user_id = p.id and f.status = 'verified'))
             order by array_position(array['owner', 'admin', 'beta'], p.role), u.email), '[]'::jsonb)
      into v_out
      from public.profiles p join auth.users u on u.id = p.id
     where p.role is not null or p.is_admin;
    return jsonb_build_object('rows', v_out);

  when 'bugs' then
    select jsonb_build_object('rows', coalesce(jsonb_agg(r order by r.created_at desc), '[]'::jsonb))
      into v_out
      from (select b.id, b.created_at, b.status, left(b.description, 240) as description, b.app_version, b.platform,
                   b.staff_note, u.email, b.screenshot is not null as has_screenshot
              from public.bug_reports b left join auth.users u on u.id = b.user_id
             where (p_args ->> 'status' is null or b.status = p_args ->> 'status')
               and (v_like is null or b.description ilike v_like or u.email ilike v_like)
             order by b.created_at desc limit v_limit offset v_offset) r;
    return v_out;

  when 'bug' then
    select to_jsonb(b) || jsonb_build_object('email', u.email) into v_out
      from public.bug_reports b left join auth.users u on u.id = b.user_id
     where b.id = (p_args ->> 'id')::bigint;
    if v_out is null then return jsonb_build_object('error', 'not_found', 'message', 'Ese reporte no existe.'); end if;
    return v_out;

  when 'limits' then
    return jsonb_build_object(
      'ranks', (select coalesce(jsonb_agg(to_jsonb(l) order by array_position(array['basic', 'full', 'beta', 'admin'], l.scope)), '[]'::jsonb)
                from public.ai_limits l),
      'overrides', (select coalesce(jsonb_agg(to_jsonb(o) || jsonb_build_object('email', u.email) order by o.updated_at desc), '[]'::jsonb)
                    from public.ai_limit_overrides o join auth.users u on u.id = o.user_id));

  when 'prices' then
    return jsonb_build_object(
      'prices', (select coalesce(jsonb_agg(to_jsonb(p) order by array_position(array['basic_month', 'basic_year', 'full_month', 'full_year'], p.id)), '[]'::jsonb)
                 from public.prices p),
      'discounts', (select coalesce(jsonb_agg(to_jsonb(d) order by d.starts_at desc), '[]'::jsonb) from public.discount_events d),
      'paddle', false);

  when 'audit' then
    select jsonb_build_object('rows', coalesce(jsonb_agg(to_jsonb(a) order by a.id desc), '[]'::jsonb))
      into v_out
      from (select * from public.admin_audit_log a
             where (p_args ->> 'before_id' is null or a.id < (p_args ->> 'before_id')::bigint)
               and (p_args ->> 'outcome' is null or a.outcome = p_args ->> 'outcome')
               and (v_like is null or a.action ilike v_like or a.actor_email ilike v_like or a.target_email ilike v_like)
             order by a.id desc limit v_limit) a;
    return v_out;

  when 'releases' then
    return jsonb_build_object('rows', (select coalesce(jsonb_agg(to_jsonb(r) order by r.published_at desc nulls last, r.asset), '[]'::jsonb)
                                         from public.release_stats r where r.day = (select max(day) from public.release_stats)),
                              'history', (select coalesce(jsonb_agg(jsonb_build_object('day', h.day, 'total', h.total) order by h.day), '[]'::jsonb)
                                            from (select day, sum(downloads) as total from public.release_stats
                                                  where day > current_date - 60 group by day) h));
  else
    return jsonb_build_object('error', 'unknown_query');
  end case;
end;
$$;
revoke execute on function public.admin_query(jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_query(jsonb, text, jsonb) to service_role;

-- ------------------------------------------------------------------ admin actions (rules + audit, one transaction)
create or replace function public.admin_exec(p_ctx jsonb, p_action text, p_args jsonb default '{}')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (p_ctx ->> 'actor')::uuid;
  v_role text := public.admin_effective_role(v_actor);
  v_target uuid := nullif(p_args ->> 'user_id', '')::uuid;
  v_target_role text;
  v_before jsonb;
  v_after jsonb;
  v_id bigint;
  v_ts timestamptz;
  v_txt text;
  v_int integer;
  g public.plan_grants%rowtype;
  d public.discount_events%rowtype;
begin
  if v_role is null or v_role not in ('owner', 'admin') then
    return public.admin_deny(p_ctx, p_action, v_target, 'Solo owner y admin.');
  end if;
  if v_target is not null then
    if not exists (select 1 from auth.users where id = v_target) then
      return jsonb_build_object('error', 'not_found', 'message', 'Ese usuario no existe.');
    end if;
    v_target_role := public.admin_effective_role(v_target);
  end if;

  case p_action

  -- ---------------------------------------------------------- ranks (owner only)
  when 'set_role' then
    if v_role <> 'owner' then return public.admin_deny(p_ctx, p_action, v_target, 'Solo el owner cambia roles.'); end if;
    if v_target is null then return jsonb_build_object('error', 'bad_request', 'message', 'Falta el usuario.'); end if;
    if v_target = v_actor then return public.admin_deny(p_ctx, p_action, v_target, 'Nadie puede cambiar su propio rol.'); end if;
    if (select role from public.profiles where id = v_target) = 'owner' then
      return public.admin_deny(p_ctx, p_action, v_target, 'El rol owner solo se cambia por SQL.');
    end if;
    v_txt := nullif(p_args ->> 'role', '');
    if v_txt is not null and v_txt not in ('admin', 'beta') then
      return public.admin_deny(p_ctx, p_action, v_target, 'Desde el panel solo se asigna admin o beta.');
    end if;
    v_ts := nullif(p_args ->> 'expires_at', '')::timestamptz;
    if v_ts is not null and v_ts <= now() then return jsonb_build_object('error', 'bad_request', 'message', 'El vencimiento tiene que ser futuro.'); end if;
    select jsonb_build_object('role', role, 'role_expires_at', role_expires_at, 'is_admin', is_admin) into v_before from public.profiles where id = v_target;
    perform set_config('app.rank_actor', v_actor::text, true);
    update public.profiles set role = v_txt, role_expires_at = case when v_txt is null then null else v_ts end, is_admin = false
     where id = v_target;
    perform set_config('app.rank_actor', '', true);
    v_after := jsonb_build_object('role', v_txt, 'role_expires_at', case when v_txt is null then null else v_ts end);
    perform public.admin_log(p_ctx, p_action, 'ok', v_target, jsonb_build_object('before', v_before, 'after', v_after));
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- free plan for a while
  when 'grant_plan' then
    if v_target is null then return jsonb_build_object('error', 'bad_request', 'message', 'Falta el usuario.'); end if;
    if v_target = v_actor then return public.admin_deny(p_ctx, p_action, v_target, 'No podés darte un plan a vos mismo.'); end if;
    if v_role = 'admin' and v_target_role in ('owner', 'admin') then
      return public.admin_deny(p_ctx, p_action, v_target, 'Un admin no puede dar planes a owner ni admins.');
    end if;
    v_txt := p_args ->> 'tier';
    if v_txt is null or v_txt not in ('basic', 'full') then return jsonb_build_object('error', 'bad_request', 'message', 'Plan inválido.'); end if;
    v_ts := coalesce(nullif(p_args ->> 'ends_at', '')::timestamptz, now() + make_interval(days => coalesce((p_args ->> 'days')::integer, 0)));
    if v_ts <= now() + interval '1 hour' then return jsonb_build_object('error', 'bad_request', 'message', 'La duración tiene que ser de al menos un día.'); end if;
    if v_role = 'admin' and v_ts > now() + interval '90 days 1 hour' then
      return public.admin_deny(p_ctx, p_action, v_target, 'Un admin puede dar hasta 90 días.');
    end if;
    if v_ts > now() + interval '10 years' then return jsonb_build_object('error', 'bad_request', 'message', 'Máximo 10 años.'); end if;
    insert into public.plan_grants (user_id, tier, ends_at, reason, granted_by)
    values (v_target, v_txt, v_ts, left(nullif(trim(p_args ->> 'reason'), ''), 300), v_actor)
    returning id into v_id;
    perform public.admin_log(p_ctx, p_action, 'ok', v_target,
      jsonb_build_object('grant_id', v_id, 'tier', v_txt, 'ends_at', v_ts, 'reason', p_args ->> 'reason'));
    return jsonb_build_object('ok', true, 'grant_id', v_id);

  when 'revoke_grant' then
    select * into g from public.plan_grants where id = (p_args ->> 'grant_id')::bigint for update;
    if not found then return jsonb_build_object('error', 'not_found', 'message', 'Ese plan regalado no existe.'); end if;
    v_target := g.user_id;
    v_target_role := public.admin_effective_role(g.user_id);
    if v_target = v_actor then return public.admin_deny(p_ctx, p_action, v_target, 'No podés tocar tu propio plan.'); end if;
    if v_role = 'admin' and v_target_role in ('owner', 'admin') then
      return public.admin_deny(p_ctx, p_action, v_target, 'Un admin no puede quitar planes a owner ni admins.');
    end if;
    if g.revoked_at is not null then return jsonb_build_object('error', 'conflict', 'message', 'Ya estaba quitado.'); end if;
    update public.plan_grants set revoked_at = now(), revoked_by = v_actor where id = g.id;
    perform public.admin_log(p_ctx, p_action, 'ok', v_target, jsonb_build_object('grant_id', g.id, 'tier', g.tier, 'ends_at', g.ends_at));
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- bans
  when 'ban_user', 'unban_user' then
    if v_target is null then return jsonb_build_object('error', 'bad_request', 'message', 'Falta el usuario.'); end if;
    if v_target = v_actor then return public.admin_deny(p_ctx, p_action, v_target, 'No podés banearte a vos mismo.'); end if;
    if v_target_role = 'owner' then return public.admin_deny(p_ctx, p_action, v_target, 'Al owner no se lo puede banear.'); end if;
    if v_role = 'admin' and v_target_role is not null then
      return public.admin_deny(p_ctx, p_action, v_target, 'Un admin solo puede banear usuarios sin rol.');
    end if;
    if p_action = 'ban_user' then
      v_int := nullif(p_args ->> 'hours', '')::integer;
      if v_int is not null and (v_int < 1 or v_int > 87600) then return jsonb_build_object('error', 'bad_request', 'message', 'Duración inválida.'); end if;
      v_ts := case when v_int is null then now() + interval '100 years' else now() + make_interval(hours => v_int) end;
      update auth.users set banned_until = v_ts where id = v_target;
      delete from auth.sessions where user_id = v_target; -- also ends the refresh tokens
      perform public.admin_log(p_ctx, p_action, 'ok', v_target,
        jsonb_build_object('until', v_ts, 'hours', v_int, 'reason', left(p_args ->> 'reason', 300)));
    else
      update auth.users set banned_until = null where id = v_target;
      perform public.admin_log(p_ctx, p_action, 'ok', v_target, jsonb_build_object('reason', left(p_args ->> 'reason', 300)));
    end if;
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- AI quotas
  when 'set_user_limits' then
    if v_target is null then return jsonb_build_object('error', 'bad_request', 'message', 'Falta el usuario.'); end if;
    if v_target = v_actor then return public.admin_deny(p_ctx, p_action, v_target, 'No podés cambiar tus propias cuotas.'); end if;
    if v_role = 'admin' and v_target_role in ('owner', 'admin') then
      return public.admin_deny(p_ctx, p_action, v_target, 'Un admin no puede cambiar cuotas de owner ni admins.');
    end if;
    select to_jsonb(o) - 'user_id' into v_before from public.ai_limit_overrides o where o.user_id = v_target;
    if coalesce((p_args ->> 'clear')::boolean, false) then
      delete from public.ai_limit_overrides where user_id = v_target;
      v_after := null;
    else
      v_ts := nullif(p_args ->> 'expires_at', '')::timestamptz;
      if v_ts is not null and v_ts <= now() then return jsonb_build_object('error', 'bad_request', 'message', 'El vencimiento tiene que ser futuro.'); end if;
      insert into public.ai_limit_overrides (user_id, template, chat, roto, expires_at, note, updated_by, updated_at)
      values (v_target, nullif(p_args ->> 'template', '')::integer, nullif(p_args ->> 'chat', '')::integer,
              nullif(p_args ->> 'roto', '')::integer, v_ts, left(nullif(trim(p_args ->> 'note'), ''), 300), v_actor, now())
      on conflict (user_id) do update set template = excluded.template, chat = excluded.chat, roto = excluded.roto,
        expires_at = excluded.expires_at, note = excluded.note, updated_by = excluded.updated_by, updated_at = now();
      select to_jsonb(o) - 'user_id' into v_after from public.ai_limit_overrides o where o.user_id = v_target;
    end if;
    perform public.admin_log(p_ctx, p_action, 'ok', v_target, jsonb_build_object('before', v_before, 'after', v_after));
    return jsonb_build_object('ok', true);

  when 'set_rank_limits' then
    v_txt := p_args ->> 'scope';
    if v_txt is null or v_txt not in ('basic', 'full', 'beta', 'admin') then return jsonb_build_object('error', 'bad_request', 'message', 'Rango inválido.'); end if;
    if v_txt = 'admin' and v_role <> 'owner' then
      return public.admin_deny(p_ctx, p_action, null, 'Solo el owner cambia las cuotas de los admins.');
    end if;
    select to_jsonb(l) into v_before from public.ai_limits l where scope = v_txt;
    update public.ai_limits set template = nullif(p_args ->> 'template', '')::integer, chat = nullif(p_args ->> 'chat', '')::integer,
      roto = nullif(p_args ->> 'roto', '')::integer, updated_at = now(), updated_by = v_actor
     where scope = v_txt;
    select to_jsonb(l) into v_after from public.ai_limits l where scope = v_txt;
    perform public.admin_log(p_ctx, p_action, 'ok', null, jsonb_build_object('scope', v_txt, 'before', v_before, 'after', v_after));
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- bug reports
  when 'bug_update' then
    v_txt := p_args ->> 'status';
    if v_txt is null or v_txt not in ('new', 'reviewing', 'fixed', 'wont_fix', 'duplicate') then
      return jsonb_build_object('error', 'bad_request', 'message', 'Estado inválido.');
    end if;
    select jsonb_build_object('status', status, 'staff_note', staff_note), user_id into v_before, v_target
      from public.bug_reports where id = (p_args ->> 'id')::bigint;
    if v_before is null then return jsonb_build_object('error', 'not_found', 'message', 'Ese reporte no existe.'); end if;
    update public.bug_reports set status = v_txt, staff_note = left(nullif(trim(p_args ->> 'staff_note'), ''), 2000)
     where id = (p_args ->> 'id')::bigint;
    perform public.admin_log(p_ctx, p_action, 'ok', v_target, jsonb_build_object('bug_id', (p_args ->> 'id')::bigint, 'before', v_before,
      'after', jsonb_build_object('status', v_txt, 'staff_note', left(nullif(trim(p_args ->> 'staff_note'), ''), 2000))));
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- prices (owner only) and discounts
  when 'set_price' then
    if v_role <> 'owner' then return public.admin_deny(p_ctx, p_action, null, 'Solo el owner cambia precios.'); end if;
    v_int := (p_args ->> 'amount_cents')::integer;
    if v_int is null or v_int < 100 or v_int > 100000 then return jsonb_build_object('error', 'bad_request', 'message', 'Precio inválido (entre $1 y $1000).'); end if;
    select to_jsonb(p) into v_before from public.prices p where id = p_args ->> 'id';
    if v_before is null then return jsonb_build_object('error', 'not_found', 'message', 'Ese precio no existe.'); end if;
    update public.prices set amount_cents = v_int, updated_at = now(), updated_by = v_actor where id = p_args ->> 'id';
    perform public.admin_log(p_ctx, p_action, 'ok', null, jsonb_build_object('price', p_args ->> 'id',
      'before_cents', v_before -> 'amount_cents', 'after_cents', v_int));
    return jsonb_build_object('ok', true, 'paddle_synced', false);

  when 'discount_save' then
    v_txt := upper(trim(p_args ->> 'code'));
    if v_txt is null or v_txt !~ '^[A-Z0-9_-]{3,24}$' then return jsonb_build_object('error', 'bad_request', 'message', 'Código: 3 a 24 letras, números, - o _.'); end if;
    if (p_args ->> 'starts_at') is null or (p_args ->> 'ends_at') is null
       or (p_args ->> 'ends_at')::timestamptz <= (p_args ->> 'starts_at')::timestamptz then
      return jsonb_build_object('error', 'bad_request', 'message', 'Fechas inválidas: el fin tiene que ser después del inicio.');
    end if;
    if nullif(p_args ->> 'id', '') is null then
      insert into public.discount_events (name, code, percent, applies_to, starts_at, ends_at, active, created_by)
      values (left(trim(p_args ->> 'name'), 80), v_txt, (p_args ->> 'percent')::integer,
              coalesce((select array_agg(x) from jsonb_array_elements_text(p_args -> 'applies_to') x),
                       array['basic_month', 'basic_year', 'full_month', 'full_year']),
              (p_args ->> 'starts_at')::timestamptz, (p_args ->> 'ends_at')::timestamptz, true, v_actor)
      returning * into d;
      v_before := null;
    else
      select to_jsonb(x) into v_before from public.discount_events x where id = (p_args ->> 'id')::bigint;
      if v_before is null then return jsonb_build_object('error', 'not_found', 'message', 'Ese descuento no existe.'); end if;
      update public.discount_events set name = left(trim(p_args ->> 'name'), 80), code = v_txt, percent = (p_args ->> 'percent')::integer,
        applies_to = coalesce((select array_agg(x) from jsonb_array_elements_text(p_args -> 'applies_to') x), applies_to),
        starts_at = (p_args ->> 'starts_at')::timestamptz, ends_at = (p_args ->> 'ends_at')::timestamptz,
        active = coalesce((p_args ->> 'active')::boolean, active), updated_at = now()
       where id = (p_args ->> 'id')::bigint
      returning * into d;
    end if;
    if exists (select 1 from unnest(d.applies_to) x where x not in ('basic_month', 'basic_year', 'full_month', 'full_year')) then
      raise exception 'applies_to: unknown price';
    end if;
    perform public.admin_log(p_ctx, p_action, 'ok', null, jsonb_build_object('discount_id', d.id, 'before', v_before, 'after', to_jsonb(d)));
    return jsonb_build_object('ok', true, 'id', d.id);

  when 'discount_end' then
    update public.discount_events set active = false, updated_at = now() where id = (p_args ->> 'id')::bigint returning * into d;
    if not found then return jsonb_build_object('error', 'not_found', 'message', 'Ese descuento no existe.'); end if;
    perform public.admin_log(p_ctx, p_action, 'ok', null, jsonb_build_object('discount_id', d.id, 'code', d.code));
    return jsonb_build_object('ok', true);

  -- ---------------------------------------------------------- downloads (the function reads GitHub, saves here)
  when 'save_releases' then
    insert into public.release_stats (day, version, asset, downloads, published_at, fetched_at)
    select current_date, left(r ->> 'version', 60), left(r ->> 'asset', 200), (r ->> 'downloads')::integer,
           nullif(r ->> 'published_at', '')::timestamptz, now()
      from jsonb_array_elements(coalesce(p_args -> 'rows', '[]'::jsonb)) r
     limit 500
    on conflict (day, version, asset) do update set downloads = excluded.downloads, fetched_at = now();
    get diagnostics v_int = row_count;
    perform public.admin_log(p_ctx, p_action, 'ok', null, jsonb_build_object('rows', v_int));
    return jsonb_build_object('ok', true, 'rows', v_int);

  -- ---------------------------------------------------------- Paddle (not connected yet)
  when 'refund' then
    if v_role <> 'owner' then return public.admin_deny(p_ctx, p_action, v_target, 'Solo el owner hace reembolsos.'); end if;
    return jsonb_build_object('error', 'paddle_not_connected', 'message', 'Los reembolsos se hacen cuando conectemos Paddle.');
  when 'cancel_subscription' then
    return jsonb_build_object('error', 'paddle_not_connected', 'message', 'Cancelar suscripciones pagas requiere Paddle (todavía no conectado).');

  else
    return jsonb_build_object('error', 'unknown_action', 'message', 'Acción desconocida.');
  end case;
end;
$$;
revoke execute on function public.admin_exec(jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_exec(jsonb, text, jsonb) to service_role;
