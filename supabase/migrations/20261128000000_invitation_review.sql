begin;

create or replace function public.team_invite_create(p_team_id uuid, p_email text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.app_users := app_private.require_access('admin');
  e text := lower(btrim(coalesce(p_email, '')));
  t public.teams;
  tok text;
  inv public.team_invites;
begin
  if app_private.team_access(p_team_id, me) <> 'owner' then
    raise exception 'Only the team owner can invite people.' using errcode = '42501';
  end if;
  if length(e) > 254 or e !~ '^[^@\s<>",;]+@[^@\s<>",;]+\.[a-z]{2,}$' then
    raise exception 'Enter the full email address, like name@example.com.' using errcode = '22023';
  end if;
  -- Members' emails are already shown to the owner in People, so this reveals nothing new.
  if exists (select 1 from public.team_members m join public.app_users u on u.user_id = m.user_id
              where m.team_id = p_team_id and lower(u.email) = e) then
    raise exception 'Someone with that email is already in this team.' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('invite-owner:' || me.user_id, 0));
  if (select count(*) from public.team_invites i where i.invited_by = me.user_id and i.created_at > now() - interval '24 hours') >= 50 then
    raise exception 'You sent a lot of invites today. Try again tomorrow.' using errcode = 'P0001';
  end if;
  select * into t from public.teams where id = p_team_id;
  update public.team_invites set status = 'revoked'
   where team_id = p_team_id and email = e and status in ('created', 'pending', 'sent');
  tok := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.team_invites (team_id, email, token_hash, invited_by, status)
  values (p_team_id, e, app_private.token_hash(tok), me.user_id, 'pending') returning * into inv;
  perform app_private.log_team(p_team_id, me.user_id, 'member_invited', e);
  return jsonb_build_object('id', inv.id, 'token', tok, 'email', e, 'expires_at', inv.expires_at,
                            'team_name', t.name, 'inviter_name', (app_private.person(me.user_id)) ->> 'name');
end;
$$;

create or replace function app_private.invite_join(inv public.team_invites, me public.app_users)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if inv.status = 'accepted' then raise exception 'This invite was already used.' using errcode = 'P0001'; end if;
  if inv.status = 'declined' then raise exception 'This invite was declined. Ask the team owner for a new one.' using errcode = 'P0001'; end if;
  if inv.status = 'revoked' then raise exception 'This invite was cancelled. Ask the team owner for a new one.' using errcode = 'P0001'; end if;
  if inv.status not in ('pending', 'sent') then raise exception 'This invite link isn''t valid.' using errcode = 'PT404'; end if;
  if inv.expires_at <= now() then raise exception 'This invite has expired. Ask the team owner for a new one.' using errcode = 'P0001'; end if;
  if lower(coalesce(auth.jwt()->>'https://daily-workspace/email', '')) <> inv.email then
    raise exception 'This invite is for a different email address. Sign in with the email it was sent to.' using errcode = '42501';
  end if;
  if (auth.jwt()->'https://daily-workspace/email_verified') is distinct from 'true'::jsonb then
    raise exception 'Confirm your email address first, then try again.' using errcode = '42501';
  end if;
  update public.team_invites set status = 'accepted', accepted_at = now(), accepted_by = me.user_id where id = inv.id;
  if not app_private.is_member(inv.team_id, me.user_id) then
    insert into public.team_members (team_id, user_id, added_by) values (inv.team_id, me.user_id, inv.invited_by);
    perform app_private.log_team(inv.team_id, me.user_id, 'invite_accepted', (app_private.person(me.user_id)) ->> 'name');
  end if;
  return jsonb_build_object('team_id', inv.team_id);
end;
$$;

create or replace function public.team_invite_peek(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.app_users := app_private.require_active();
  inv public.team_invites;
  t public.teams;
  st text;
  email text := auth.jwt()->>'https://daily-workspace/email';
  verified boolean := coalesce(auth.jwt()->'https://daily-workspace/email_verified' = 'true'::jsonb, false);
begin
  select * into inv from public.team_invites where token_hash = app_private.token_hash(p_token);
  if not found or inv.status in ('created', 'failed') then
    return jsonb_build_object('state', 'invalid');
  end if;
  select * into t from public.teams where id = inv.team_id;
  st := case when inv.status = 'accepted' then 'used' when inv.status = 'declined' then 'declined' when inv.status = 'revoked' then 'revoked'
             when inv.expires_at <= now() then 'expired' else 'ok' end;
  if st <> 'ok' then
    return jsonb_build_object('state', st, 'team_name', t.name);
  end if;
  return jsonb_build_object('state', 'ok', 'team_id', t.id, 'team_name', t.name,
    'inviter_name', (app_private.person(inv.invited_by)) ->> 'name', 'expires_at', inv.expires_at,
    'invited_email', app_private.mask_email(inv.email),
    'my_email', email, 'my_email_verified', verified,
    'email_matches', lower(coalesce(email, '')) = inv.email,
    'already_member', app_private.is_member(t.id, me.user_id));
end;
$$;

create function app_private.invite_decline(inv public.team_invites)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me public.app_users := app_private.require_active();
begin
  if inv.id is null or inv.email <> lower(coalesce(auth.jwt()->>'https://daily-workspace/email', ''))
     or (auth.jwt()->'https://daily-workspace/email_verified') is distinct from 'true'::jsonb then
    raise exception 'Invite not found' using errcode = 'PT404';
  end if;
  if inv.status not in ('pending', 'sent') or inv.expires_at <= now() then
    raise exception 'This invitation is no longer open.' using errcode = 'P0001';
  end if;
  update public.team_invites set status = 'declined', declined_at = now() where id = inv.id;
  perform app_private.log_team(inv.team_id, me.user_id, 'invite_declined', inv.email);
  return jsonb_build_object('id', inv.id, 'status', 'declined');
end;
$$;

create or replace function public.my_invite_decline(p_invite_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare inv public.team_invites;
begin
  perform app_private.require_active();
  select * into inv from public.team_invites where id=p_invite_id for update;
  return app_private.invite_decline(inv);
end;
$$;

create function public.team_invite_decline(p_token text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare inv public.team_invites;
begin
  perform app_private.require_active();
  select * into inv from public.team_invites where token_hash=app_private.token_hash(p_token) for update;
  return app_private.invite_decline(inv);
end;
$$;

create or replace function public.my_invites()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  me public.app_users := app_private.require_active();
  e text := lower(coalesce(auth.jwt()->>'https://daily-workspace/email', ''));
  waiting int;
begin
  if e = '' then return jsonb_build_object('email_verified', false, 'waiting', 0, 'invites', '[]'::jsonb); end if;
  if (auth.jwt()->'https://daily-workspace/email_verified') is distinct from 'true'::jsonb then
    select count(*) into waiting from public.team_invites i
     where i.email = e and i.status in ('pending', 'sent') and i.expires_at > now();
    return jsonb_build_object('email_verified', false, 'waiting', waiting, 'invites', '[]'::jsonb);
  end if;
  return jsonb_build_object('email_verified', true, 'invites', coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id, 'team_id', t.id, 'team_name', t.name,
                                        'inviter', app_private.person(i.invited_by), 'invited_at', i.created_at,
                                        'expires_at', i.expires_at)
           order by i.created_at desc)
      from public.team_invites i join public.teams t on t.id = i.team_id
     where i.email = e and i.status in ('pending', 'sent') and i.expires_at > now()
       and not app_private.is_member(t.id, me.user_id)), '[]'::jsonb));
end;
$$;

revoke all on function app_private.invite_decline(public.team_invites),
  public.team_invite_decline(text) from public,anon,authenticated;
grant execute on function public.team_invite_decline(text) to authenticated;
notify pgrst,'reload schema';
commit;
