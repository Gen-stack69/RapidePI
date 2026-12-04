-- 033: places, update 2 (after 032): moving stock between places, and
-- orders received or shipped through a place.
--
-- Moving (move_stock): some of a product goes from one place to another, or
-- from / to "Not placed". The shop's total (items.qty) does not change, so no
-- movement is written and the in / out reports never count it twice. Each
-- move is kept in transfers (who, when, from, to, how many).
--
-- Orders (receive_order_line): a new version with p_location after 029's
-- arguments, with no default (see 031 for why). Received goods go into the
-- place, up to the stock there is; shipped goods leave it first. Apps from
-- before 033 keep reaching 029's version; trim_places (032) keeps their
-- places in line.
--
-- Counting one shelf is done by the app with move_stock and 032's
-- adjust_stock, so it needs nothing new here.

-- ---------- moves between places ----------
-- A null place is "Not placed".
create table public.transfers (
  id               uuid primary key default gen_random_uuid(),
  shop_id          uuid not null references public.shops on delete cascade,
  item_id          uuid not null references public.items on delete cascade,
  from_location_id uuid references public.locations on delete cascade,
  to_location_id   uuid references public.locations on delete cascade,
  qty              numeric not null check (qty > 0 and qty < 1e12),
  client_id        text,
  created_by       uuid default auth.uid(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint transfers_two_places check (from_location_id is distinct from to_location_id)
);
create index transfers_shop_created_idx on public.transfers (shop_id, created_at);
create index transfers_shop_updated_idx on public.transfers (shop_id, updated_at);
create index transfers_item_idx on public.transfers (item_id);

-- Read by the shop's members; written only by move_stock.
alter table public.transfers enable row level security;
create policy transfers_select on public.transfers for select to authenticated using (public.is_member(shop_id));
revoke all on public.transfers from anon, authenticated;
grant select on public.transfers to authenticated;

create trigger transfers_touch before insert or update on public.transfers
  for each row execute function public.touch_updated_at();
create trigger transfers_note_deleted after delete on public.transfers
  for each row execute function public.note_deleted();

-- Move p_qty of a product from p_from to p_to (null: Not placed). Owners and
-- managers. A resent move (same client id) is done once. Never more than
-- p_from holds; the total stays as it is.
create function public.move_stock(
  p_item uuid, p_from uuid, p_to uuid, p_qty numeric, p_client_id text, p_at timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare v_it items%rowtype; v_have numeric; v_t record;
begin
  -- The product locked first: trim_places and place_put see the same stock.
  select * into v_it from items where id = p_item for update;
  if not found or not public.can_write(v_it.shop_id) or public.is_cashier(v_it.shop_id) then
    raise exception 'only the owner or a manager can move stock';
  end if;
  if not public.first_time(v_it.shop_id, p_client_id, 'move') then return; end if;
  perform public.check_place(v_it.shop_id, p_from);
  perform public.check_place(v_it.shop_id, p_to);
  if p_from is not distinct from p_to then raise exception 'same place' using errcode = 'P0001'; end if;
  if not (p_qty > 0 and p_qty < 1e12) then
    raise exception 'quantity must be more than zero' using errcode = 'P0001';
  end if;
  if p_from is null then
    v_have := greatest(v_it.qty, 0) - coalesce((select sum(qty) from item_places where item_id = p_item), 0);
  else
    select coalesce(sum(qty), 0) into v_have from item_places where item_id = p_item and location_id = p_from;
  end if;
  if p_qty > v_have then raise exception 'not enough in that place: %', v_have using errcode = 'P0001'; end if;
  if p_from is not null then perform public.place_take(p_item, p_from, p_qty); end if;
  if p_to is not null then perform public.place_put(p_item, p_to, p_qty); end if;
  select * into v_t from public.device_time(p_at);
  insert into transfers (shop_id, item_id, from_location_id, to_location_id, qty, client_id, created_at)
  values (v_it.shop_id, p_item, p_from, p_to, p_qty, p_client_id, v_t.v_at);
end $$;

-- ---------- orders through a place ----------
-- Received (in) into p_location, or shipped (out) from it first. A resent
-- line (same client id) touches no place.
create function public.receive_order_line(
  p_line uuid, p_qty numeric, p_expiry date, p_batch text,
  p_unit_cost numeric, p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric,
  p_client_id text, p_at timestamptz, p_offline boolean, p_location uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_l order_lines%rowtype; v_o orders%rowtype; v_loc uuid; v_new boolean;
begin
  select * into v_l from order_lines where id = p_line;
  select * into v_o from orders where id = v_l.order_id;
  if not found or not public.can_write(v_o.shop_id) then
    raise exception 'order not found or shop is read-only';
  end if;
  v_loc := public.check_place(v_o.shop_id, p_location);
  v_new := not exists (select 1 from applied_ops where shop_id = v_o.shop_id and client_id = p_client_id);
  if v_new and v_loc is not null then
    perform set_config('rapide.location', v_loc::text, true);
    if v_o.type = 'out' and p_qty > 0 then perform public.place_take(v_l.item_id, v_loc, p_qty); end if;
  end if;
  perform public.receive_order_line(p_line, p_qty, p_expiry, p_batch, p_unit_cost, p_cost_currency,
    p_cost_orig, p_cost_rate, p_client_id, p_at, p_offline);
  if v_new and v_loc is not null and v_o.type = 'in' then perform public.place_put(v_l.item_id, v_loc, p_qty); end if;
  perform set_config('rapide.location', '', true);
end $$;

-- ---------- devices download moves (032's sync_changes, with transfers) ----------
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
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- grants ----------
revoke execute on function public.move_stock(uuid, uuid, uuid, numeric, text, timestamptz) from public, anon;
revoke execute on function public.receive_order_line(uuid, numeric, date, text, numeric, text, numeric, numeric, text, timestamptz, boolean, uuid) from public, anon;
grant execute on function public.move_stock(uuid, uuid, uuid, numeric, text, timestamptz) to authenticated;
grant execute on function public.receive_order_line(uuid, numeric, date, text, numeric, text, numeric, numeric, text, timestamptz, boolean, uuid) to authenticated;

-- ---------- realtime ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.transfers;
  end if;
end $$;
