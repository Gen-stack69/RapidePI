-- 034: block a bad batch (damaged, recalled, on hold).
--
-- A blocked batch stays in stock (the goods are still in the shop) but is
-- never sold, shipped out or sent on an order: stock_move takes it last, and
-- refuses to take it at all unless
--   - the stock change already happened with no internet (p_short): the goods
--     are gone; a sale is flagged 'blocked', as expired sales are flagged, or
--   - it is a removal with a reason (025's rapide.reason): a write-off, a
--     count correction, stock taken out by hand. Those are about the goods
--     themselves, so they may reach a blocked batch.
-- The shop's "sell expired stock" setting does not unlock a blocked batch.
--
-- block_lot / unblock_lot: owners and managers. A dated batch is found by
-- product and date (unique, and known to a phone that received it offline);
-- a no-date batch (019) by its id.
-- write_off_batch: writes off one no-date batch by id (dated batches keep
-- 025's write_off_expiry).
-- Stock received later with the same date joins that batch (lots are one per
-- product and date), so it is blocked too: the same date is the same
-- production run.

-- ---------- columns ----------
alter table public.lots
  add column blocked_at   timestamptz,
  add column block_reason text check (block_reason is null or block_reason in ('damaged', 'recalled', 'hold', 'other')),
  add column block_note   text check (block_note is null or length(block_note) <= 200),
  add column blocked_by   uuid,
  add constraint lots_block_reason check ((blocked_at is null) = (block_reason is null));

-- ---------- block / unblock ----------
create function public.find_lot(p_item uuid, p_expiry date, p_lot uuid)
returns lots language sql stable set search_path = public as $$
  select * from lots
   where item_id = p_item
     and (case when p_expiry is not null then expiry = p_expiry else id = p_lot and expiry is null end)
$$;

create function public.block_lot(p_item uuid, p_expiry date, p_lot uuid, p_reason text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_it items%rowtype; v_note text := nullif(left(btrim(coalesce(p_note, '')), 200), '');
begin
  select * into v_it from items where id = p_item for update;
  if not found or not public.can_write(v_it.shop_id) or public.is_cashier(v_it.shop_id) then
    raise exception 'only the owner or a manager can block stock';
  end if;
  if p_reason is null or p_reason not in ('damaged', 'recalled', 'hold', 'other') then
    raise exception 'unknown reason: %', p_reason;
  end if;
  if p_reason = 'other' and v_note is null then raise exception 'a reason is needed' using errcode = 'P0001'; end if;
  -- Already gone (sold or written off on another device): nothing to block.
  update lots l set blocked_at = coalesce(l.blocked_at, now()), block_reason = p_reason, block_note = v_note,
                    blocked_by = auth.uid(), updated_at = now()
   where l.id = (select f.id from public.find_lot(p_item, p_expiry, p_lot) f);
end $$;

create function public.unblock_lot(p_item uuid, p_expiry date, p_lot uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_it items%rowtype;
begin
  select * into v_it from items where id = p_item for update;
  if not found or not public.can_write(v_it.shop_id) or public.is_cashier(v_it.shop_id) then
    raise exception 'only the owner or a manager can block stock';
  end if;
  update lots l set blocked_at = null, block_reason = null, block_note = null, blocked_by = null, updated_at = now()
   where l.id = (select f.id from public.find_lot(p_item, p_expiry, p_lot) f);
end $$;

-- ---------- write off one no-date batch ----------
-- As 003/025's write_off_expiry, for a batch with no date (by id).
create function public.write_off_batch(
  p_lot uuid, p_qty numeric, p_note text, p_client_id text, p_at timestamptz,
  p_reason text, p_reason_text text default null)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_item items%rowtype; v_l lots%rowtype; v_take numeric; v_t record;
begin
  select * into v_l from lots where id = p_lot;
  -- Already gone (sold or written off on another till): nothing left to remove.
  if not found then return null; end if;
  select * into v_item from items where id = v_l.item_id for update;
  if not found or not public.can_write(v_item.shop_id) then
    raise exception 'item not found or shop is read-only';
  end if;
  if not public.first_time(v_item.shop_id, p_client_id, 'write_off') then return v_item.qty; end if;
  perform public.use_reason(p_reason, p_reason_text,
    array['damaged', 'expired', 'theft', 'own_use', 'count', 'returned', 'other']);
  select * into v_l from lots where id = p_lot for update;
  if not found then perform public.clear_reason(); return v_item.qty; end if;
  v_take := least(v_l.qty, coalesce(p_qty, v_l.qty));
  if v_take <= 0 then perform public.clear_reason(); return v_item.qty; end if;
  select * into v_t from public.device_time(p_at);
  if v_take = v_l.qty then delete from lots where id = v_l.id;
  else update lots set qty = qty - v_take where id = v_l.id; end if;
  update items set qty = qty - v_take, updated_at = now() where id = v_item.id;
  insert into movements (shop_id, item_id, sku, type, qty, note, expiry, created_at, batch)
  values (v_item.shop_id, v_item.id, v_item.sku, 'out', v_take, coalesce(p_note, 'written off'), null, v_t.v_at, v_l.batch);
  perform public.auto_reorder(v_item.id);
  perform public.clear_reason();
  return v_item.qty - v_take;
end $$;

-- ---------- stock_move (019) with blocked batches last ----------
create or replace function public.stock_move(
  p_item uuid, p_delta numeric, p_note text, p_expiry date, p_sale uuid,
  p_short boolean default false, p_at timestamptz default null, p_first date default null)
returns numeric language plpgsql security definer set search_path = public as $$
declare
  v_item    items%rowtype;
  v_qty     numeric;
  v_at      timestamptz := coalesce(p_at, now());
  v_today   date := (now() at time zone 'Asia/Vientiane')::date;
  v_left    numeric;
  v_free    numeric;
  v_take    numeric;
  v_lot     numeric;
  v_expired boolean;
  v_held    numeric;
  v_ok      boolean := p_short or nullif(current_setting('rapide.reason', true), '') is not null;
  r         record;
begin
  if p_delta is null or p_delta = 0 then raise exception 'quantity must not be zero'; end if;
  select * into v_item from items where id = p_item for update;
  if not found or not public.can_write(v_item.shop_id) then
    raise exception 'item not found or shop is read-only';
  end if;
  v_qty := v_item.qty + p_delta;
  if v_qty < 0 and p_delta < 0 and not p_short then
    raise exception 'not enough stock: % has %', v_item.sku, v_item.qty using errcode = 'P0001';
  end if;
  update items set qty = v_qty, updated_at = now() where id = p_item;

  if p_delta > 0 then
    v_lot := least(p_delta, greatest(v_qty, 0));
    if p_expiry is not null and v_lot > 0 then
      insert into lots (shop_id, item_id, expiry, qty) values (v_item.shop_id, p_item, p_expiry, v_lot)
      on conflict (item_id, expiry) do update set qty = lots.qty + excluded.qty;
    end if;
    insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at)
    values (v_item.shop_id, p_item, v_item.sku, 'in', p_delta, coalesce(p_note, ''), p_expiry, p_sale, v_at);
  else
    v_left := -p_delta;
    select greatest(v_item.qty - coalesce(sum(qty), 0), 0) into v_free from lots where item_id = p_item;
    if p_first is not null then
      -- a till line for that batch (its expiring price): not when it is blocked
      if not v_ok and exists (select 1 from lots where item_id = p_item and expiry = p_first and blocked_at is not null) then
        raise exception 'blocked stock: % has % that can be sold', v_item.sku,
          greatest(v_item.qty - (select coalesce(sum(qty), 0) from lots where item_id = p_item and blocked_at is not null), 0)
          using errcode = 'P0001';
      end if;
      for r in select id, expiry, qty from lots
               where item_id = p_item and expiry = p_first and blocked_at is null for update loop
        v_take := least(r.qty, v_left);
        if v_take = r.qty then delete from lots where id = r.id;
        else update lots set qty = qty - v_take where id = r.id; end if;
        insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at)
        values (v_item.shop_id, p_item, v_item.sku, 'out', v_take, coalesce(p_note, ''), r.expiry, p_sale, v_at);
        v_left := v_left - v_take;
      end loop;
    end if;
    foreach v_expired in array array[false, true] loop
      for r in select id, expiry, qty from lots
               where item_id = p_item and expiry is not null and (expiry < v_today) = v_expired and blocked_at is null
               order by expiry for update loop
        exit when v_left = 0;
        v_take := least(r.qty, v_left);
        if v_take = r.qty then delete from lots where id = r.id;
        else update lots set qty = qty - v_take where id = r.id; end if;
        insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at)
        values (v_item.shop_id, p_item, v_item.sku, 'out', v_take, coalesce(p_note, ''), r.expiry, p_sale, v_at);
        v_left := v_left - v_take;
      end loop;
      if not v_expired then
        -- stock with no date and no number
        if v_left > 0 and v_free > 0 then
          v_take := least(v_free, v_left);
          insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at)
          values (v_item.shop_id, p_item, v_item.sku, 'out', v_take, coalesce(p_note, ''), null, p_sale, v_at);
          v_left := v_left - v_take;
        end if;
        -- no-date batches, the oldest delivery first
        for r in select id, qty, batch from lots
                 where item_id = p_item and expiry is null and blocked_at is null
                 order by created_at, id for update loop
          exit when v_left = 0;
          v_take := least(r.qty, v_left);
          if v_take = r.qty then delete from lots where id = r.id;
          else update lots set qty = qty - v_take where id = r.id; end if;
          insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at, batch)
          values (v_item.shop_id, p_item, v_item.sku, 'out', v_take, coalesce(p_note, ''), null, p_sale, v_at, r.batch);
          v_left := v_left - v_take;
        end loop;
      end if;
    end loop;
    -- 034: blocked batches, only when nothing else is left, and only for
    -- what already happened offline or a removal with a reason.
    if v_left > 0 then
      select coalesce(sum(qty), 0) into v_held from lots where item_id = p_item and blocked_at is not null;
      if v_held > 0 then
        if not v_ok then
          raise exception 'blocked stock: % has % that can be sold', v_item.sku, greatest(v_item.qty - v_held, 0)
            using errcode = 'P0001';
        end if;
        for r in select id, expiry, qty, batch from lots
                 where item_id = p_item and blocked_at is not null
                 order by expiry nulls last, created_at, id for update loop
          exit when v_left = 0;
          v_take := least(r.qty, v_left);
          if v_take = r.qty then delete from lots where id = r.id;
          else update lots set qty = qty - v_take where id = r.id; end if;
          insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at, batch)
          values (v_item.shop_id, p_item, v_item.sku, 'out', v_take, coalesce(p_note, ''), r.expiry, p_sale, v_at,
                  case when r.expiry is null then r.batch end);
          v_left := v_left - v_take;
        end loop;
        if p_sale is not null then
          update sales set flags = flags || 'blocked'::text where id = p_sale and not 'blocked' = any(flags);
        end if;
      end if;
    end if;
    if v_left > 0 then
      insert into movements (shop_id, item_id, sku, type, qty, note, expiry, sale_id, created_at)
      values (v_item.shop_id, p_item, v_item.sku, 'out', v_left, coalesce(p_note, ''), null, p_sale, v_at);
    end if;
  end if;

  perform public.auto_reorder(p_item);
  return v_qty;
end $$;

-- create_sale_core sets a sale's flags at the end from its own list: keep
-- the 'blocked' flag stock_move put on while the lines went through.
create function public.sales_keep_blocked()
returns trigger language plpgsql set search_path = public as $$
begin
  if 'blocked' = any(old.flags) and not 'blocked' = any(new.flags) then
    new.flags := new.flags || 'blocked'::text;
  end if;
  return new;
end $$;
create trigger sales_keep_blocked before update of flags on public.sales
  for each row execute function public.sales_keep_blocked();

-- ---------- grants ----------
revoke execute on function public.find_lot(uuid, date, uuid) from public, anon, authenticated;
revoke execute on function public.sales_keep_blocked() from public, anon, authenticated;
revoke execute on function public.block_lot(uuid, date, uuid, text, text) from public, anon;
revoke execute on function public.unblock_lot(uuid, date, uuid) from public, anon;
revoke execute on function public.write_off_batch(uuid, numeric, text, text, timestamptz, text, text) from public, anon;
grant execute on function public.block_lot(uuid, date, uuid, text, text) to authenticated;
grant execute on function public.unblock_lot(uuid, date, uuid) to authenticated;
grant execute on function public.write_off_batch(uuid, numeric, text, text, timestamptz, text, text) to authenticated;
