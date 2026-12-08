-- 037: staff names for the reports, and deliveries checked lately reach every device.
--
-- 1. staff_names: everyone who works or has worked in a shop, with their email
--    and role. A row stays when the person leaves (left_at), so reports still
--    say who did what (ISO 9001: records of who did the work). Kept up to date
--    by a trigger on members; filled once from today's members and from
--    everyone found in the shop's records. Read only through staff_names(),
--    by the owner and managers; cashiers can't.
-- 2. sync_changes (036's, one line changed): a delivery scanned more than 30
--    days ago but checked within them now comes down to the other devices
--    (before, they kept showing it as waiting until a full download).

create table public.staff_names (
  shop_id   uuid not null references public.shops on delete cascade,
  user_id   uuid not null,
  email     text,
  role      text,
  joined_at timestamptz,
  left_at   timestamptz,
  primary key (shop_id, user_id)
);
-- No policies: nobody reads the table itself, only staff_names() below.
alter table public.staff_names enable row level security;
revoke all on public.staff_names from public, anon, authenticated;

create or replace function public.staff_names_keep()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    update staff_names set left_at = now() where shop_id = old.shop_id and user_id = old.user_id;
    return old;
  end if;
  insert into staff_names (shop_id, user_id, email, role, joined_at, left_at)
  values (new.shop_id, new.user_id, (select email from auth.users where id = new.user_id), new.role, new.created_at, null)
  on conflict (shop_id, user_id) do update
    set role = excluded.role, email = coalesce(excluded.email, staff_names.email),
        joined_at = coalesce(staff_names.joined_at, excluded.joined_at), left_at = null;
  return new;
end $$;
revoke execute on function public.staff_names_keep() from public, anon, authenticated;

create trigger members_staff_names after insert or update or delete on public.members
  for each row execute function public.staff_names_keep();

-- Today's members, then everyone else found in the shop's records (they left).
insert into public.staff_names (shop_id, user_id, email, role, joined_at)
select m.shop_id, m.user_id, u.email, m.role, m.created_at
from public.members m left join auth.users u on u.id = m.user_id
on conflict do nothing;

insert into public.staff_names (shop_id, user_id, email, left_at)
select x.shop_id, x.uid, u.email, now()
from (
  select shop_id, created_by uid from public.movements where created_by is not null
  union select shop_id, cashier from public.sales where cashier is not null
  union select shop_id, voided_by from public.sales where voided_by is not null
  union select shop_id, created_by from public.returns where created_by is not null
  union select shop_id, created_by from public.deliveries_waiting where created_by is not null
  union select shop_id, checked_by from public.deliveries_waiting where checked_by is not null
  union select shop_id, created_by from public.transfers where created_by is not null
) x
join auth.users u on u.id = x.uid
on conflict do nothing;

-- The owner and managers: who is or was in the shop, for the reports.
create or replace function public.staff_names(p_shop uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from members where shop_id = p_shop and user_id = auth.uid() and role in ('owner', 'staff')) then
    raise exception 'only the owner and managers can see staff names';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('user_id', user_id, 'email', email, 'role', role, 'left_at', left_at)
                     order by left_at nulls first, email)
    from staff_names where shop_id = p_shop), '[]'::jsonb);
end $$;
revoke execute on function public.staff_names(uuid) from public, anon;
grant execute on function public.staff_names(uuid) to authenticated;

-- ---------- devices download deliveries checked lately (036's, one line changed) ----------
-- Everything still waiting, and deliveries scanned or checked in the last 30 days.
create or replace function public.sync_changes(p_shop uuid, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_from   timestamptz := p_since - interval '2 minutes';
  v_window timestamptz := now() - interval '30 days';
  v_n      bigint;
begin
  if not public.is_member(p_shop) then raise exception 'not a member of this shop'; end if;
  if p_since is null then return jsonb_build_object('now', now()); end if;
  select (select count(*) from items where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from lots where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from movements where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from sale_lines where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from item_places where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from transfers where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from returns where shop_id = p_shop and updated_at > v_from)
       + (select count(*) from deliveries_waiting where shop_id = p_shop and updated_at > v_from)
    into v_n;
  if v_n > 5000 then return jsonb_build_object('now', now(), 'too_many', true); end if;
  return jsonb_build_object(
    'now', now(),
    'items',         (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from items x where shop_id = p_shop and updated_at > v_from),
    'orders',        (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from orders x where shop_id = p_shop and updated_at > v_from),
    'order_lines',   (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from order_lines x where shop_id = p_shop and updated_at > v_from),
    'movements',     (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from movements x
                       where shop_id = p_shop and updated_at > v_from and created_at >= v_window),
    'settings',      (select to_jsonb(x) from settings x where shop_id = p_shop and updated_at > v_from),
    'lots',          (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from lots x where shop_id = p_shop and updated_at > v_from),
    'sales',         (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from sales x
                       where shop_id = p_shop and updated_at > v_from and created_at >= v_window),
    'sale_lines',    (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from sale_lines x
                       where shop_id = p_shop and updated_at > v_from and created_at >= v_window),
    'tills',         (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from tills x where shop_id = p_shop and updated_at > v_from),
    'packs',         (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from packs x where shop_id = p_shop and updated_at > v_from),
    'pack_receipts', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from pack_receipts x
                       where shop_id = p_shop and updated_at > v_from and (size is null or created_at >= v_window)),
    'customers',     (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from customers x where shop_id = p_shop and updated_at > v_from),
    'locations',     (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from locations x where shop_id = p_shop and updated_at > v_from),
    'item_places',   (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from item_places x where shop_id = p_shop and updated_at > v_from),
    'transfers',     (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from transfers x
                       where shop_id = p_shop and updated_at > v_from and created_at >= v_window),
    'returns',       (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from returns x
                       where shop_id = p_shop and updated_at > v_from and created_at >= v_window),
    'deliveries_waiting', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from deliveries_waiting x
                       where shop_id = p_shop and updated_at > v_from
                         and (status = 'waiting' or created_at >= v_window or checked_at >= v_window)),
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;
