-- 029: orders with several products, received in parts, closed early (QA #7).
--
-- Until now an order was one product and one quantity, received or shipped
-- all at once. Now an order is a header (type, supplier or customer, status)
-- with lines in order_lines: product, quantity ordered, quantity received so
-- far, and the cost agreed when ordering (optional, inbound only).
--
--   create_order        an order and its lines in one go. The device makes
--                       the ids, so an order made offline can be received
--                       offline too, before the server has it; sent twice,
--                       it is made once
--   receive_order_line  receives (in) or ships (out) all or part of one line;
--                       the order is done once every line has all it ordered.
--                       Done offline (the goods already came or went), it is
--                       never refused
--   close_order         ends an order early: what never came stays unreceived
--   delete_order        owner only, and only while nothing has been received
--   auto_reorder        a low product becomes a line of the shop's one open
--                       auto order, instead of an order of its own
--
-- Making, receiving and closing an order go through the app's offline queue,
-- like sales: done with no internet, they are sent when it comes back.
--
-- Every existing order becomes an order with one line (received in full if
-- it was done). Its item_id and qty stay, so a phone still on the app from
-- before keeps working until it updates: the two bridge triggers below give
-- the orders it makes a line, and mark that line received when it completes
-- one with the old complete_order. A later migration closes that old way
-- (revokes complete_order, the old insert and delete grants, drops the
-- bridges), once every device runs the new app, as 028 did.

-- ---------- the lines ----------
create table public.order_lines (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null references public.shops on delete cascade,
  order_id      uuid not null references public.orders on delete cascade,
  item_id       uuid not null references public.items on delete cascade,
  qty           numeric not null check (qty > 0 and qty < 1e12),
  received      numeric not null default 0 check (received >= 0 and received < 1e12),
  -- the cost of one unit agreed when ordering, in kip; with the currency,
  -- amount and rate when it was in baht, dollars or yuan (027)
  unit_cost     numeric check (unit_cost is null or (unit_cost >= 0 and unit_cost < 1e12)),
  cost_currency text check (cost_currency is null or cost_currency in ('THB', 'USD', 'CNY')),
  cost_orig     numeric check (cost_orig is null or (cost_orig >= 0 and cost_orig < 1e12)),
  cost_rate     numeric check (cost_rate is null or (cost_rate > 0 and cost_rate < 1e9)),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index order_lines_order_idx on public.order_lines (order_id);
create index order_lines_item_idx on public.order_lines (item_id);
create index order_lines_shop_updated_idx on public.order_lines (shop_id, updated_at);

alter table public.order_lines enable row level security;
create policy order_lines_select on public.order_lines for select to authenticated
  using (public.is_member(shop_id));
-- Written only through the functions below.
revoke all on public.order_lines from anon, authenticated;
grant select on public.order_lines to authenticated;

create trigger order_lines_touch before insert or update on public.order_lines
  for each row execute function public.touch_updated_at();
create trigger order_lines_note_deleted after delete on public.order_lines
  for each row execute function public.note_deleted();
create trigger order_lines_cashier_guard before insert or update or delete on public.order_lines
  for each row execute function public.cashier_guard();

-- ---------- the order is now a header ----------
alter table public.orders alter column item_id drop not null, alter column qty drop not null;
alter table public.orders drop constraint orders_status_check;
alter table public.orders add constraint orders_status_check check (status in ('pending', 'done', 'closed'));

-- Every order so far becomes one line.
insert into public.order_lines (shop_id, order_id, item_id, qty, received, created_at)
select shop_id, id, item_id, qty, case when status = 'done' then qty else 0 end, created_at
  from public.orders
 where item_id is not null;

-- ---------- cashiers: only the auto order's lines, during a sale ----------
create or replace function public.cashier_guard()
returns trigger language plpgsql security definer set search_path = public as $$
-- Separate IF branches on purpose: an expression naming new.sale_id would not
-- even plan on a table without that column.
declare
  v_shop uuid;
  v_stop boolean := true; -- packs, pack_receipts: any change
begin
  if tg_op = 'DELETE' then v_shop := old.shop_id; else v_shop := new.shop_id; end if;
  if auth.uid() is not null and public.is_cashier(v_shop) then
    if tg_table_name = 'movements' then
      v_stop := new.sale_id is null;
    elsif tg_table_name = 'items' then
      if tg_op = 'UPDATE' then
        v_stop := (to_jsonb(new) - 'qty' - 'updated_at') is distinct from (to_jsonb(old) - 'qty' - 'updated_at');
      end if;
    elsif tg_table_name = 'lots' then
      if tg_op = 'UPDATE' then
        v_stop := new.expiry is distinct from old.expiry
               or new.batch is distinct from old.batch
               or new.price is distinct from old.price;
      end if;
    elsif tg_table_name = 'orders' then
      if tg_op = 'INSERT' then v_stop := not coalesce(new.auto, false); end if;
    elsif tg_table_name = 'order_lines' then
      if tg_op = 'INSERT' then
        v_stop := not exists (select 1 from orders where id = new.order_id and auto);
      end if;
    end if;
    if v_stop then raise exception 'cashiers can only sell' using errcode = '42501'; end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

-- ---------- making an order ----------
-- Lines: [{"item_id": "...", "qty": 50, "unit_cost": 3000}] or, in baht,
-- dollars or yuan, {"cost_currency": "THB", "cost_orig": 8, "cost_rate": 750}.
-- The cost is optional and kept only for inbound orders made by the owner.
-- p_id and each line's "id" come from the device (the offline queue, as
-- create_sale's client id does); p_at is when it was made there.
create function public.create_order(
  p_shop uuid, p_id uuid, p_type text, p_party text, p_lines jsonb, p_at timestamptz default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid := p_id;
  v_t     record;
  v_l     jsonb;
  v_qty   numeric;
  v_cur   text;
  v_kip   numeric;
  v_orig  numeric;
  v_rate  numeric;
  v_owner boolean := public.is_owner(p_shop);
begin
  if not public.can_write(p_shop) then raise exception 'shop is read-only'; end if;
  if p_id is null then raise exception 'missing client id'; end if;
  -- Sent twice (the offline queue): already made.
  if exists (select 1 from orders where id = p_id) then
    if exists (select 1 from orders where id = p_id and shop_id = p_shop) then return p_id; end if;
    raise exception 'order not found or shop is read-only';
  end if;
  if p_type is null or p_type not in ('in', 'out') then raise exception 'unknown order type'; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'an order needs at least one product' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_lines) > 500 then raise exception 'too many lines'; end if;
  select * into v_t from public.device_time(p_at);
  insert into orders (id, shop_id, type, party, created_at)
  values (v_id, p_shop, p_type, left(btrim(coalesce(p_party, '')), 200), v_t.v_at);
  for v_l in select * from jsonb_array_elements(p_lines) loop
    if not exists (select 1 from items where id = (v_l->>'item_id')::uuid and shop_id = p_shop) then
      raise exception 'item not found or shop is read-only';
    end if;
    v_qty := (v_l->>'qty')::numeric;
    if not (v_qty > 0 and v_qty < 1e12) then
      raise exception 'quantity must be more than zero' using errcode = 'P0001';
    end if;
    v_cur := nullif(v_l->>'cost_currency', '');
    v_kip := null; v_orig := null; v_rate := null;
    if p_type = 'in' and (v_l ? 'unit_cost' and v_l->>'unit_cost' is not null
                          or v_l ? 'cost_orig' and v_l->>'cost_orig' is not null) then
      if not v_owner then raise exception 'only the owner can change prices'; end if;
      v_orig := (v_l->>'cost_orig')::numeric;
      v_rate := (v_l->>'cost_rate')::numeric;
      v_kip := public.delivery_kip((v_l->>'unit_cost')::numeric, v_cur, v_orig, v_rate);
      if coalesce(v_cur, 'LAK') = 'LAK' then v_cur := null; v_orig := null; v_rate := null; end if;
    else
      v_cur := null;
    end if;
    insert into order_lines (id, shop_id, order_id, item_id, qty, unit_cost, cost_currency, cost_orig, cost_rate, created_at)
    values (coalesce((v_l->>'id')::uuid, gen_random_uuid()), p_shop, v_id, (v_l->>'item_id')::uuid, v_qty,
            v_kip, v_cur, v_orig, v_rate, v_t.v_at);
  end loop;
  return v_id;
end $$;

-- ---------- receiving (or shipping) a line, all or part ----------
-- p_qty may be more than is still to come: what really arrived is recorded.
-- The cost (owner only, inbound) is averaged into the product's cost over the
-- p_qty received, as 026/027 do; the batch no. is set in the same transaction.
-- p_offline: done with no internet, so the goods already came or went. Then
-- it is never refused: a shipment goes out even with too little stock shown
-- (flagged short, as an offline sale), and a line of an order closed or done
-- meanwhile on another device is still recorded (the order stays as it is).
create function public.receive_order_line(
  p_line uuid, p_qty numeric, p_expiry date, p_batch text,
  p_unit_cost numeric, p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric,
  p_client_id text, p_at timestamptz default null, p_offline boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_oid  uuid;
  v_o    orders%rowtype;
  v_l    order_lines%rowtype;
  v_in   boolean;
  v_cost boolean;
  v_kip  numeric;
  v_item items;
  v_off  boolean := coalesce(p_offline, false);
  v_t    record;
begin
  select order_id into v_oid from order_lines where id = p_line;
  -- Locked order first, then line, then product: no deadlock.
  select * into v_o from orders where id = v_oid for update;
  if not found or not public.can_write(v_o.shop_id) then
    raise exception 'order not found or shop is read-only';
  end if;
  select * into v_l from order_lines where id = p_line for update;
  if not public.first_time(v_o.shop_id, p_client_id, 'order') then return; end if;
  if not v_off and v_o.status = 'closed' then raise exception 'order is closed' using errcode = 'P0001'; end if;
  if not v_off and v_o.status <> 'pending' then raise exception 'order already completed' using errcode = 'P0001'; end if;
  if not (p_qty > 0 and p_qty < 1e12) then
    raise exception 'quantity must be more than zero' using errcode = 'P0001';
  end if;
  v_in := v_o.type = 'in';
  v_cost := v_in and (p_unit_cost is not null or p_cost_orig is not null);
  if v_cost then
    v_kip := public.delivery_kip(p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
    v_item := public.cost_start(v_l.item_id, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  end if;
  select * into v_t from public.device_time(p_at);
  perform public.stock_move(v_l.item_id, case when v_in then p_qty else -p_qty end, 'order',
                            case when v_in then p_expiry end, null, v_off, v_t.v_at);
  if v_cost then
    perform public.cost_end(v_item, p_qty, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  end if;
  if v_in and nullif(btrim(coalesce(p_batch, '')), '') is not null then
    perform public.set_lot_batch(v_l.item_id, p_expiry, p_batch, true);
  end if;
  update order_lines set received = received + p_qty where id = p_line;
  if v_o.status = 'pending' and not exists (select 1 from order_lines where order_id = v_o.id and received < qty) then
    update orders set status = 'done', completed_at = now() where id = v_o.id;
  end if;
end $$;

-- ---------- ending an order early ----------
create function public.close_order(p_order uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_o orders%rowtype;
begin
  select * into v_o from orders where id = p_order for update;
  if not found or not public.can_write(v_o.shop_id) then
    raise exception 'order not found or shop is read-only';
  end if;
  -- Already closed or done (sent twice, or finished on another device): nothing to do.
  if v_o.status <> 'pending' then return; end if;
  update orders set status = 'closed', completed_at = now() where id = p_order;
end $$;

-- ---------- deleting one made by mistake ----------
-- Once something came in or went out, the order is part of the stock's
-- history: close it instead.
create function public.delete_order(p_order uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_o orders%rowtype;
begin
  select * into v_o from orders where id = p_order for update;
  if not found or not public.can_write(v_o.shop_id) then
    raise exception 'order not found or shop is read-only';
  end if;
  if not public.is_owner(v_o.shop_id) then raise exception 'only the owner can delete orders'; end if;
  if v_o.status = 'done' or exists (select 1 from order_lines where order_id = p_order and received > 0) then
    raise exception 'order already received' using errcode = 'P0001';
  end if;
  delete from orders where id = p_order;
end $$;

-- ---------- auto reorder: one open auto order collects the low products ----------
create or replace function public.auto_reorder(p_item uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_item items%rowtype; v_auto boolean; v_order uuid;
begin
  select * into v_item from items where id = p_item;
  select auto_reorder into v_auto from settings where shop_id = v_item.shop_id;
  if not (v_auto and v_item.qty < v_item.min_qty) then return; end if;
  if exists (select 1 from order_lines l join orders o on o.id = l.order_id
              where l.item_id = p_item and o.type = 'in' and o.status = 'pending' and l.received < l.qty) then
    return;
  end if;
  select id into v_order from orders
   where shop_id = v_item.shop_id and auto and type = 'in' and status = 'pending' and item_id is null
   order by created_at limit 1 for update;
  if not found then
    insert into orders (shop_id, type, party, auto)
    values (v_item.shop_id, 'in', 'Auto-reorder', true) returning id into v_order;
  end if;
  insert into order_lines (shop_id, order_id, item_id, qty)
  values (v_item.shop_id, v_order, p_item, v_item.min_qty * 2 - v_item.qty);
end $$;

-- ---------- bridges for the app from before (closed in a later migration) ----------
-- An order made the old way (one product) gets its line.
create function public.order_bridge_insert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.item_id is not null then
    insert into order_lines (shop_id, order_id, item_id, qty) values (new.shop_id, new.id, new.item_id, new.qty);
  end if;
  return new;
end $$;
create trigger orders_bridge_insert after insert on public.orders
  for each row execute function public.order_bridge_insert();

-- An order completed the old way (complete_order) has its line received.
create function public.order_bridge_done()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.item_id is not null and new.status = 'done' and old.status = 'pending' then
    update order_lines set received = qty where order_id = new.id and received < qty;
  end if;
  return new;
end $$;
create trigger orders_bridge_done after update on public.orders
  for each row execute function public.order_bridge_done();

-- ---------- devices download the lines (023's sync_changes, with order_lines) ----------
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
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- grants ----------
revoke execute on function public.order_bridge_insert(), public.order_bridge_done() from public, anon, authenticated;
revoke execute on function public.create_order(uuid, uuid, text, text, jsonb, timestamptz) from public, anon;
revoke execute on function public.receive_order_line(uuid, numeric, date, text, numeric, text, numeric, numeric, text, timestamptz, boolean) from public, anon;
revoke execute on function public.close_order(uuid) from public, anon;
revoke execute on function public.delete_order(uuid) from public, anon;
grant execute on function public.create_order(uuid, uuid, text, text, jsonb, timestamptz) to authenticated;
grant execute on function public.receive_order_line(uuid, numeric, date, text, numeric, text, numeric, numeric, text, timestamptz, boolean) to authenticated;
grant execute on function public.close_order(uuid) to authenticated;
grant execute on function public.delete_order(uuid) to authenticated;

-- ---------- realtime ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.order_lines;
  end if;
end $$;
