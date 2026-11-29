-- 026: stock received at a cost updates the product's cost (weighted average).
-- QA pass of 2026-11-28, issue 6.
--
-- Until now a product's cost only changed when the owner edited it, so stock
-- value, margins and the "below cost" warning drifted as supplier prices
-- changed. Receiving can now say what one unit of the delivery cost:
--
--   new cost = (qty on hand x cost + qty received x delivery cost)
--              / (qty on hand + qty received)
--
-- e.g. 10 at 2,000 on hand, 10 received at 3,000: the cost becomes 2,500.
-- With nothing on hand (or no cost known yet) the delivery's cost is the cost.
-- The "in" movement keeps the delivery's own cost (movements.unit_cost).
--
-- New versions of adjust_stock, receive_pack and complete_order take
-- p_unit_cost (owner only: costs are the owner's, 008). Every parameter is
-- required, so a call without p_unit_cost still reaches the version before,
-- which the app already on phones, and work still queued on them, call.
-- A record sent twice from the offline queue adds stock once, and so moves
-- the cost once.

alter table public.movements
  add column unit_cost numeric check (unit_cost is null or (unit_cost >= 0 and unit_cost < 1e12));

-- The weighted average, to 2 decimals (the app's avgCost() is the same).
create function public.avg_cost(p_qty numeric, p_cost numeric, p_in numeric, p_in_cost numeric)
returns numeric language sql immutable set search_path = public as $$
  select case when coalesce(p_qty, 0) <= 0 or coalesce(p_cost, 0) <= 0 then round(p_in_cost, 2)
              else round((p_qty * p_cost + p_in * p_in_cost) / (p_qty + p_in), 2) end;
$$;

-- The delivery's cost onto the "in" movement written in this transaction.
create function public.move_cost()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.type = 'in' and new.unit_cost is null then
    new.unit_cost := nullif(current_setting('rapide.unit_cost', true), '')::numeric;
  end if;
  return new;
end $$;
create trigger movements_cost before insert on public.movements
  for each row execute function public.move_cost();

-- Checks the cost and locks the product: its stock and cost before the delivery.
create function public.cost_start(p_item uuid, p_unit_cost numeric)
returns items language plpgsql security definer set search_path = public as $$
declare v_item items%rowtype;
begin
  if not (p_unit_cost >= 0 and p_unit_cost < 1e12) then
    raise exception 'cost must be zero or more';
  end if;
  select * into v_item from items where id = p_item for update;
  if not found or not public.can_write(v_item.shop_id) then
    raise exception 'item not found or shop is read-only';
  end if;
  if not public.is_owner(v_item.shop_id) then raise exception 'only the owner can change prices'; end if;
  perform set_config('rapide.unit_cost', p_unit_cost::text, true);
  return v_item;
end $$;

-- After the stock went in: average the cost, if stock was really added
-- (a record sent twice adds nothing the second time).
create function public.cost_end(v_item items, p_in numeric, p_unit_cost numeric)
returns void language plpgsql security definer set search_path = public as $$
declare v_now numeric; v_cost numeric;
begin
  perform set_config('rapide.unit_cost', '', true);
  select qty into v_now from items where id = v_item.id;
  if p_in is null or p_in <= 0 or v_now is distinct from v_item.qty + p_in then return; end if;
  v_cost := public.avg_cost(v_item.qty, v_item.cost, p_in, p_unit_cost);
  -- Unchanged (the usual cost again): a cost typed in baht or dollars stays so.
  if v_cost is distinct from v_item.cost then
    update items set cost = v_cost, cost_orig = null, cost_currency = 'LAK', updated_at = now()
     where id = v_item.id;
  end if;
end $$;

-- Stock in or out by hand, the scanner: with the cost of what came in.
create function public.adjust_stock(
  p_item uuid, p_delta numeric, p_note text, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_reason text, p_reason_text text, p_unit_cost numeric)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_item items; v_q numeric;
begin
  if p_unit_cost is null or not (p_delta > 0) then
    return public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline, p_reason, p_reason_text);
  end if;
  v_item := public.cost_start(p_item, p_unit_cost);
  v_q := public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline, p_reason, p_reason_text);
  perform public.cost_end(v_item, p_delta, p_unit_cost);
  return v_q;
end $$;

-- Boxes received (scanner), with the cost of one unit. Boxes still waiting
-- for their count add no stock, so they move no cost either.
create function public.receive_pack(
  p_pack uuid, p_boxes numeric, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_unit_cost numeric)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_item items; v_pack packs%rowtype; v_q numeric;
begin
  -- Locked first, as receive_pack does (box, then product): no deadlock.
  select * into v_pack from packs where id = p_pack for update;
  if p_unit_cost is null or not found or v_pack.size is null then
    return public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline);
  end if;
  v_item := public.cost_start(v_pack.item_id, p_unit_cost);
  v_q := public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline);
  perform public.cost_end(v_item, p_boxes * v_pack.size, p_unit_cost);
  return v_q;
end $$;

-- An inbound order received, with the cost of one unit.
create function public.complete_order(p_order uuid, p_expiry date, p_unit_cost numeric)
returns void language plpgsql security definer set search_path = public as $$
declare v_item items; v_o orders%rowtype;
begin
  -- Locked first, as complete_order does (order, then product): no deadlock.
  select * into v_o from orders where id = p_order for update;
  if p_unit_cost is null or not found or v_o.type <> 'in' then
    perform public.complete_order(p_order, p_expiry);
    return;
  end if;
  v_item := public.cost_start(v_o.item_id, p_unit_cost);
  perform public.complete_order(p_order, p_expiry);
  perform public.cost_end(v_item, v_o.qty, p_unit_cost);
end $$;

revoke execute on function public.avg_cost(numeric, numeric, numeric, numeric) from public, anon;
revoke execute on function public.move_cost() from public, anon, authenticated;
revoke execute on function public.cost_start(uuid, numeric) from public, anon, authenticated;
revoke execute on function public.cost_end(items, numeric, numeric) from public, anon, authenticated;
revoke execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric) from public, anon;
revoke execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric) from public, anon;
revoke execute on function public.complete_order(uuid, date, numeric) from public, anon;
grant execute on function public.avg_cost(numeric, numeric, numeric, numeric) to authenticated;
grant execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric) to authenticated;
grant execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric) to authenticated;
grant execute on function public.complete_order(uuid, date, numeric) to authenticated;
