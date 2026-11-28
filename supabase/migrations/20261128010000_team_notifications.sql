begin;

create table public.team_notifications (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id text not null references public.app_users(user_id) on delete cascade,
  task_id uuid references public.team_tasks(id) on delete cascade,
  remark_id uuid references public.team_task_remarks(id) on delete cascade,
  kind text not null check (kind in ('assigned','reassigned','deadline','urgent','mention','reply','checked')),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  check ((task_id is null) <> (remark_id is null))
);
create index team_notifications_user_date on public.team_notifications(user_id, created_at desc);
create index team_notifications_task on public.team_notifications(task_id, user_id);
create index team_notifications_remark on public.team_notifications(remark_id, user_id);
alter table public.team_notifications enable row level security;
revoke all on public.team_notifications from public,anon,authenticated;

create function app_private.notify_team_task() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  actor text := coalesce(auth.jwt()->>'sub',new.updated_by);
  old_assignee text := case when tg_op='UPDATE' then old.assignee_id end;
  assigned boolean := tg_op='INSERT' or new.assignee_id is distinct from old_assignee;
  deadline boolean := tg_op='UPDATE' and new.due_date is distinct from old.due_date;
begin
  insert into public.team_notifications(team_id,user_id,task_id,kind)
  select new.team_id,m.user_id,new.id,
    case when assigned and m.user_id in (new.assignee_id,old_assignee)
      then case when tg_op='INSERT' then 'assigned' else 'reassigned' end
      else 'deadline' end
  from public.team_members m
  where m.team_id=new.team_id and m.user_id is distinct from actor and (
    (assigned and m.user_id in (new.assignee_id,old_assignee)) or
    (deadline and m.user_id in (new.assignee_id,new.created_by))
  );
  return new;
end;
$$;

create trigger notify_team_task after insert or update of assignee_id,due_date on public.team_tasks
for each row execute function app_private.notify_team_task();

create function app_private.notify_team_remark() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' then
    if old.checked_at is null and new.checked_at is not null and new.author_id<>new.checked_by then
      insert into public.team_notifications(team_id,user_id,remark_id,kind)
      select new.team_id,m.user_id,new.id,'checked'
      from public.team_members m where m.team_id=new.team_id and m.user_id=new.author_id;
    end if;
    return new;
  end if;
  insert into public.team_notifications(team_id,user_id,remark_id,kind)
  select new.team_id,m.user_id,new.id,
    case when mentioned.yes then 'mention' when new.urgent then 'urgent' else 'reply' end
  from public.team_members m join public.app_users u on u.user_id=m.user_id
  cross join lateral (
    select exists (
      select 1 from regexp_matches(new.body, '(^|[[:space:](])@([^@[:space:](),;<>]+@[^@[:space:](),;<>]+)', 'gi') match
      where lower(rtrim(match[2],'.!:?'))=lower(u.email)
    ) as yes
  ) mentioned
  where m.team_id=new.team_id and m.user_id<>new.author_id and
    (mentioned.yes or new.urgent or exists (
      select 1 from public.team_task_remarks r where r.id=new.parent_id and r.author_id=m.user_id
    ));
  return new;
end;
$$;

create trigger notify_team_remark after insert or update of checked_at on public.team_task_remarks
for each row execute function app_private.notify_team_remark();

create function public.team_task_notifications()
returns jsonb language sql stable security definer set search_path='' as $$
  with me as (select (app_private.require_active()).user_id as id)
  select coalesce(jsonb_agg(to_jsonb(x) order by x.latest desc),'[]'::jsonb)
  from (
    select t.id as team_id,t.name as team_name,k.id,k.title,count(*) as unread,
      (array_agg(n.kind order by n.created_at desc,n.id))[1] as kind,max(n.created_at) as latest,
      jsonb_agg(n.id) as notification_ids
    from me join public.team_notifications n on n.user_id=me.id
    join public.team_members m on m.team_id=n.team_id and m.user_id=me.id
    join public.teams t on t.id=n.team_id join public.team_tasks k on k.id=n.task_id
    where n.read_at is null and n.created_at>=m.added_at group by t.id,k.id
  ) x;
$$;

create function public.team_notification_read(p_team_id uuid,p_ids jsonb,p_checked_ids jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare me public.app_users := app_private.require_active();
begin
  perform app_private.require_team_member(p_team_id,me);
  update public.team_notifications n set read_at=now()
  where n.team_id=p_team_id and n.user_id=me.user_id and n.read_at is null and (
    (n.task_id is not null and p_ids ? n.id::text) or (n.kind='checked' and p_checked_ids ? n.remark_id::text)
  );
end;
$$;

-- Ordinary remarks and event-specific remarks share their existing read receipt.
create function app_private.unread_remark_events(p_user text)
returns table (team_id uuid, root_id uuid, kind text, created_at timestamptz)
language sql stable security definer set search_path='' as $$
  select r.team_id,coalesce(r.parent_id,r.id),n.kind,r.created_at
  from public.team_members m
  join public.team_task_remarks r on r.team_id=m.team_id and r.author_id<>p_user
  left join public.team_notifications n on n.remark_id=r.id and n.user_id=p_user and n.kind<>'checked'
  where m.user_id=p_user and not exists (
    select 1 from public.team_remark_reads rr where rr.remark_id=r.id and rr.user_id=p_user
  )
  union all
  select n.team_id,n.remark_id,n.kind,n.created_at
  from public.team_notifications n join public.team_members m on m.team_id=n.team_id and m.user_id=p_user
  where n.user_id=p_user and n.kind='checked' and n.read_at is null and n.created_at>=m.added_at;
$$;

create or replace function public.team_remark_notifications()
returns jsonb language sql stable security definer set search_path='' as $$
  with me as (select (app_private.require_active()).user_id as id)
  select coalesce(jsonb_agg(to_jsonb(x) order by x.latest desc),'[]'::jsonb)
  from (
    select r.id,t.id as team_id,t.name as team_name,coalesce(k.title,r.body) as title,count(*) as unread,
           string_agg(distinct n.kind,', ' order by n.kind) as kind,max(n.created_at) as latest
    from me cross join lateral app_private.unread_remark_events(me.id) n
    join public.team_task_remarks r on r.id=n.root_id join public.teams t on t.id=n.team_id
    left join public.team_tasks k on k.id=r.task_id
    group by r.id,t.id,k.id
  ) x;
$$;

create or replace function public.team_remark_inbox(p_team_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare me public.app_users := app_private.require_active();
begin
  perform app_private.require_team_member(p_team_id,me);
  return coalesce((
    with unread as (
      select e.root_id,count(*) as n from app_private.unread_remark_events(me.user_id) e
      where e.team_id=p_team_id group by e.root_id
    )
    select jsonb_agg(jsonb_build_object('id',r.id,'task_id',r.task_id,'task_title',t.title,'body',r.body,
      'author',app_private.person(r.author_id),'at',r.created_at,'urgent',r.urgent,'checked_at',r.checked_at,
      'unread',coalesce(u.n,0)) order by m.latest desc,r.id)
    from public.team_task_remarks r
    left join public.team_tasks t on t.id=r.task_id left join unread u on u.root_id=r.id
    cross join lateral (
      select max(x.created_at) as latest from public.team_task_remarks x where x.id=r.id or x.parent_id=r.id
    ) m where r.team_id=p_team_id and r.parent_id is null
  ),'[]'::jsonb);
end;
$$;

create or replace function public.team_unread()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare me public.app_users := app_private.require_active();
begin
  return (
    select jsonb_build_object('total', coalesce(sum(x.n), 0)::int,
                              'teams', coalesce(jsonb_object_agg(x.team_id, x.n) filter (where x.n > 0), '{}'::jsonb),
                              'invites', (select count(*) from public.team_invites i
                                           where auth.jwt()->'https://daily-workspace/email_verified' = 'true'::jsonb
                                             and i.email = lower(auth.jwt()->>'https://daily-workspace/email')
                                             and i.status in ('pending', 'sent') and i.expires_at > now()
                                             and not app_private.is_member(i.team_id, me.user_id))::int)
      from (select m.team_id,
                   (select count(*) from public.team_tasks k
                     where k.team_id = m.team_id and k.created_by <> me.user_id
                       and k.created_at > coalesce(s.seen_at, m.added_at)
                       and not exists (select 1 from public.team_notifications n
                         where n.task_id=k.id and n.user_id=me.user_id and n.kind='assigned'))::int as n
              from public.team_members m
              left join public.team_task_seen s on s.user_id = me.user_id and s.team_id = m.team_id
             where m.user_id = me.user_id) x);
end;
$$;

revoke all on function app_private.notify_team_task(), app_private.notify_team_remark(),
  app_private.unread_remark_events(text), public.team_task_notifications(),
  public.team_notification_read(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.team_task_notifications(), public.team_notification_read(uuid,jsonb,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
