-- Admin gate: also require that the login session still exists (a JWT stays valid up to 1 h after
-- logout / ban / idle end, the session row does not), and return the email for the panel header.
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
  -- the login session must still exist (logout, ban or an ended admin session delete it), even if
  -- the access token has not expired yet
  if not exists (select 1 from auth.sessions x where x.id = p_session and x.user_id = v_actor) then
    return jsonb_build_object('error', 'session_ended', 'message', 'La sesión terminó. Entrá de nuevo.');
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
    return jsonb_build_object('ok', true, 'role', v_role, 'idle_seconds', 900, 'email', (select email from auth.users where id = v_actor));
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
  return jsonb_build_object('ok', true, 'role', v_role, 'idle_seconds', 900, 'email', (select email from auth.users where id = v_actor));
end;
$$;
revoke execute on function public.admin_gate(jsonb, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.admin_gate(jsonb, uuid, text, boolean) to service_role;

