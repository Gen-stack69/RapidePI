-- 027: a delivery's cost in baht, dollars or yuan, at the shop's rate.
--
-- Lao shops buy from Thai, Chinese and US suppliers. A delivery's unit cost
-- (026) can now be typed in THB / USD / CNY with the rate it was paid at
-- (the app fills in the shop's BCEL sell rate, settings.rates.bcel; the
-- owner can change it for that delivery). The movement keeps all three:
-- cost_currency, cost_orig (the amount in that currency) and cost_rate (kip
-- per 1). unit_cost stays in kip, worked out here: orig x rate.
--
-- The product's cost is still averaged in kip (026). Its cost_orig follows
-- the currency: received in the currency its cost is kept in, that is
-- averaged too, so a product bought in baht stays "฿92 (₭62,400)"; received
-- in another currency, it switches to that one.
--
-- The three functions of 026 that take p_unit_cost are replaced by versions
-- with p_cost_currency, p_cost_orig and p_cost_rate after it, all optional:
-- an app updated with 026 (kip only) still finds exactly one function, and
-- calls without p_unit_cost still reach the versions before 026.

alter table public.movements
  add column cost_currency text check (cost_currency is null or cost_currency in ('LAK', 'THB', 'USD', 'CNY')),
  add column cost_orig numeric check (cost_orig is null or (cost_orig >= 0 and cost_orig < 1e12)),
  add column cost_rate numeric check (cost_rate is null or (cost_rate > 0 and cost_rate < 1e9));

drop function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric);
drop function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric);
drop function public.complete_order(uuid, date, numeric);
drop function public.cost_start(uuid, numeric);
drop function public.cost_end(items, numeric, numeric);

-- The delivery's cost onto the "in" movement written in this transaction.
create or replace function public.move_cost()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.type = 'in' and new.unit_cost is null then
    new.unit_cost := nullif(current_setting('rapide.unit_cost', true), '')::numeric;
    new.cost_currency := nullif(current_setting('rapide.cost_currency', true), '');
    new.cost_orig := nullif(current_setting('rapide.cost_orig', true), '')::numeric;
    new.cost_rate := nullif(current_setting('rapide.cost_rate', true), '')::numeric;
  end if;
  return new;
end $$;

-- What one unit of the delivery cost in kip: the kip given, or orig x rate.
create function public.delivery_kip(p_unit_cost numeric, p_cur text, p_orig numeric, p_rate numeric)
returns numeric language plpgsql immutable set search_path = public as $$
begin
  if coalesce(p_cur, 'LAK') = 'LAK' then
    if not (p_unit_cost >= 0 and p_unit_cost < 1e12) then raise exception 'cost must be zero or more'; end if;
    return p_unit_cost;
  end if;
  if p_cur not in ('THB', 'USD', 'CNY') then raise exception 'unknown currency: %', p_cur; end if;
  if not (p_orig >= 0 and p_orig < 1e12) then raise exception 'cost must be zero or more'; end if;
  if not (p_rate > 0 and p_rate < 1e9) then raise exception 'the exchange rate must be more than zero'; end if;
  return round(p_orig * p_rate, 2);
end $$;

-- Checks the cost and locks the product: its stock and cost before the delivery.
create function public.cost_start(p_item uuid, p_kip numeric, p_cur text, p_orig numeric, p_rate numeric)
returns items language plpgsql security definer set search_path = public as $$
declare v_item items%rowtype; v_foreign boolean := coalesce(p_cur, 'LAK') <> 'LAK';
begin
  select * into v_item from items where id = p_item for update;
  if not found or not public.can_write(v_item.shop_id) then
    raise exception 'item not found or shop is read-only';
  end if;
  if not public.is_owner(v_item.shop_id) then raise exception 'only the owner can change prices'; end if;
  perform set_config('rapide.unit_cost', p_kip::text, true);
  perform set_config('rapide.cost_currency', case when v_foreign then p_cur else '' end, true);
  perform set_config('rapide.cost_orig', case when v_foreign then p_orig::text else '' end, true);
  perform set_config('rapide.cost_rate', case when v_foreign then p_rate::text else '' end, true);
  return v_item;
end $$;

-- After the stock went in: average the cost, if stock was really added
-- (a record sent twice adds nothing the second time).
create function public.cost_end(v_item items, p_in numeric, p_kip numeric, p_cur text, p_orig numeric, p_rate numeric)
returns void language plpgsql security definer set search_path = public as $$
declare v_now numeric; v_cost numeric; v_cur text := coalesce(p_cur, 'LAK'); v_orig numeric;
begin
  perform set_config('rapide.unit_cost', '', true);
  perform set_config('rapide.cost_currency', '', true);
  perform set_config('rapide.cost_orig', '', true);
  perform set_config('rapide.cost_rate', '', true);
  select qty into v_now from items where id = v_item.id;
  if p_in is null or p_in <= 0 or v_now is distinct from v_item.qty + p_in then return; end if;
  v_cost := public.avg_cost(v_item.qty, v_item.cost, p_in, p_kip);
  if v_cur = 'LAK' then
    -- Unchanged (the usual cost again): a cost kept in baht or dollars stays so.
    if v_cost is distinct from v_item.cost then
      update items set cost = v_cost, cost_orig = null, cost_currency = 'LAK', updated_at = now() where id = v_item.id;
    end if;
    return;
  end if;
  v_orig := case
    when v_item.cost_currency = v_cur then public.avg_cost(v_item.qty, v_item.cost_orig, p_in, p_orig)
    when v_item.qty <= 0 then round(p_orig, 2)
    else round(v_cost / p_rate, 2) end;
  if v_cost is distinct from v_item.cost or v_orig is distinct from v_item.cost_orig or v_cur is distinct from v_item.cost_currency then
    update items set cost = v_cost, cost_orig = v_orig, cost_currency = v_cur, updated_at = now() where id = v_item.id;
  end if;
end $$;

-- Stock in or out by hand, the scanner: with the cost of what came in.
create function public.adjust_stock(
  p_item uuid, p_delta numeric, p_note text, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_reason text, p_reason_text text, p_unit_cost numeric,
  p_cost_currency text default null, p_cost_orig numeric default null, p_cost_rate numeric default null)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_item items; v_q numeric; v_kip numeric;
begin
  if (p_unit_cost is null and p_cost_orig is null) or not (p_delta > 0) then
    return public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline, p_reason, p_reason_text);
  end if;
  v_kip := public.delivery_kip(p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
  v_item := public.cost_start(p_item, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  v_q := public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline, p_reason, p_reason_text);
  perform public.cost_end(v_item, p_delta, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  return v_q;
end $$;

-- Boxes received (scanner), with the cost of one unit. Boxes still waiting
-- for their count add no stock, so they move no cost either.
create function public.receive_pack(
  p_pack uuid, p_boxes numeric, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_unit_cost numeric,
  p_cost_currency text default null, p_cost_orig numeric default null, p_cost_rate numeric default null)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_item items; v_pack packs%rowtype; v_q numeric; v_kip numeric;
begin
  -- Locked first, as receive_pack does (box, then product): no deadlock.
  select * into v_pack from packs where id = p_pack for update;
  if (p_unit_cost is null and p_cost_orig is null) or not found or v_pack.size is null then
    return public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline);
  end if;
  v_kip := public.delivery_kip(p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
  v_item := public.cost_start(v_pack.item_id, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  v_q := public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline);
  perform public.cost_end(v_item, p_boxes * v_pack.size, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  return v_q;
end $$;

-- An inbound order received, with the cost of one unit.
create function public.complete_order(
  p_order uuid, p_expiry date, p_unit_cost numeric,
  p_cost_currency text default null, p_cost_orig numeric default null, p_cost_rate numeric default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_item items; v_o orders%rowtype; v_kip numeric;
begin
  -- Locked first, as complete_order does (order, then product): no deadlock.
  select * into v_o from orders where id = p_order for update;
  if (p_unit_cost is null and p_cost_orig is null) or not found or v_o.type <> 'in' then
    perform public.complete_order(p_order, p_expiry);
    return;
  end if;
  v_kip := public.delivery_kip(p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
  v_item := public.cost_start(v_o.item_id, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
  perform public.complete_order(p_order, p_expiry);
  perform public.cost_end(v_item, v_o.qty, v_kip, p_cost_currency, p_cost_orig, p_cost_rate);
end $$;

revoke execute on function public.delivery_kip(numeric, text, numeric, numeric) from public, anon, authenticated;
revoke execute on function public.cost_start(uuid, numeric, text, numeric, numeric) from public, anon, authenticated;
revoke execute on function public.cost_end(items, numeric, numeric, text, numeric, numeric) from public, anon, authenticated;
revoke execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric) from public, anon;
revoke execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric) from public, anon;
revoke execute on function public.complete_order(uuid, date, numeric, text, numeric, numeric) from public, anon;
grant execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric) to authenticated;
grant execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric) to authenticated;
grant execute on function public.complete_order(uuid, date, numeric, text, numeric, numeric) to authenticated;
