begin;

create table public.team_summary_preferences (
  user_id text primary key references public.app_users(user_id) on delete cascade,
  email text not null,
  enabled_at timestamptz not null
);
create table public.team_summary_claims (
  user_id text not null references public.app_users(user_id) on delete cascade,
  day date not null,
  primary key (user_id,day)
);
alter table public.team_summary_preferences enable row level security;
alter table public.team_summary_claims enable row level security;
revoke all on public.team_summary_preferences,public.team_summary_claims from public,anon,authenticated;

create function public.team_summary_preference(p_enabled boolean default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  me public.app_users := app_private.require_active();
  verified_email text := lower(nullif(btrim(auth.jwt()->>'https://daily-workspace/email'),''));
begin
  if p_enabled then
    if verified_email is null or (auth.jwt()->'https://daily-workspace/email_verified') is distinct from 'true'::jsonb then
      raise exception 'Verify your email before turning on the daily summary.' using errcode='42501';
    end if;
    insert into public.team_summary_preferences as p(user_id,email,enabled_at) values(me.user_id,verified_email,now())
    on conflict(user_id) do update set email=excluded.email,enabled_at=excluded.enabled_at where p.email<>excluded.email;
  elsif p_enabled=false then
    delete from public.team_summary_preferences where user_id=me.user_id;
  end if;
  return exists(select 1 from public.team_summary_preferences p where p.user_id=me.user_id and p.email=verified_email);
end;
$$;

-- Re-evaluate membership and preference for each recipient just before delivery.
-- Reserve the UTC date permanently before calling the provider, even when its response is ambiguous.
create function public.team_summary_claim()
returns jsonb language sql volatile security definer set search_path='' as $$
  with candidate as (
    select u.user_id,u.email,items.entries
    from public.team_summary_preferences p join public.app_users u on u.user_id=p.user_id
    cross join lateral (
      select jsonb_agg(to_jsonb(x) order by x.at desc) as entries
      from (
        select t.id as team_id,t.name as team_name,n.task_id,coalesce(r.parent_id,r.id) as thread_id,
               left(coalesce(k.title,root.body),160) as title,n.kind,n.created_at as at
        from public.team_notifications n
        join public.team_members m on m.team_id=n.team_id and m.user_id=u.user_id
        join public.teams t on t.id=m.team_id
        left join public.team_tasks k on k.id=n.task_id
        left join public.team_task_remarks r on r.id=n.remark_id
        left join public.team_task_remarks root on root.id=coalesce(r.parent_id,r.id)
        where n.user_id=u.user_id and n.created_at>=greatest(p.enabled_at,m.added_at,now()-interval '24 hours')
        union all
        select t.id,t.name,k.id,null::uuid,left(k.title,160),'overdue',now()
        from public.team_tasks k join public.team_members m on m.team_id=k.team_id and m.user_id=u.user_id
        join public.teams t on t.id=m.team_id
        where k.assignee_id=u.user_id and k.status<>'done' and k.due_date<(now() at time zone 'UTC')::date
        order by at desc limit 30
      ) x
    ) items
    where u.status='active' and u.email_verified and lower(u.email)=p.email and items.entries is not null
      and not exists (select 1 from public.team_summary_claims c
        where c.user_id=u.user_id and c.day=(now() at time zone 'UTC')::date)
    order by p.user_id limit 1 for update of p skip locked
  ), claimed as (
    insert into public.team_summary_claims(user_id,day)
    select c.user_id,(now() at time zone 'UTC')::date from candidate c
    on conflict do nothing returning user_id,day
  )
  select jsonb_build_object('user_id',c.user_id,'email',c.email,'items',c.entries,'day',a.day)
  from candidate c join claimed a on a.user_id=c.user_id;
$$;

revoke all on function public.team_summary_preference(boolean),public.team_summary_claim() from public,anon,authenticated;
grant execute on function public.team_summary_preference(boolean) to authenticated;
grant execute on function public.team_summary_claim() to service_role;
notify pgrst,'reload schema';
commit;
