-- 041: three holes found in the code review (December 2026).
--
-- 1. set_stock (001) is closed. The product form lowered stock through it,
--    which took units out with no reason (025) and no manager PIN (039): the
--    hidden-loss path those were built to close. The app now lowers stock
--    through adjust_stock with a reason, as "Remove stock" does. Revoked, not
--    dropped, as 028 and 040 do. A phone still on the app from before gets
--    "not allowed" when it lowers a quantity in the product form.
--
-- 2. A manager can approve a delivery the owner scanned with a cost (036).
--    approve_delivery passed the cost to adjust_stock, whose cost_start (027)
--    refused anyone but the owner, so the approval failed. Now the cost goes
--    in when the owner gave it; a cost from anyone else is dropped (costs are
--    the owner's), and the delivery still goes into stock.
--
-- 3. An "offline" sale can no longer set its own price. create_sale_core (025)
--    took any price a phone sent with p_offline, so a 1-kip sale needed only a
--    call with p_offline = true. Old prices are now kept (price_history), and
--    an offline price must be one the product had: now, or in the 30 days
--    before the sale (a phone offline for a while still has the old prices).
--    Prices changed before 041 have no history: an offline sale at such a
--    price, sent after 041, is refused and shows in Check.

-- ---------- 1. set_stock closed ----------
revoke execute on function public.set_stock(uuid, numeric, text) from public, anon, authenticated;

-- ---------- 2. a manager approves the owner's costed delivery ----------
create or replace function public.cost_start(p_item uuid, p_kip numeric, p_cur text, p_orig numeric, p_rate numeric)
returns items language plpgsql security definer set search_path = public as $$
declare v_item items%rowtype; v_foreign boolean := coalesce(p_cur, 'LAK') <> 'LAK';
begin
  select * into v_item from items where id = p_item for update;
  if not found or not public.can_write(v_item.shop_id) then
    raise exception 'item not found or shop is read-only';
  end if;
  -- 041: or a delivery whose cost the owner gave, approved by a manager
  if not public.is_owner(v_item.shop_id) and coalesce(current_setting('rapide.owner_cost', true), '') = '' then
    raise exception 'only the owner can change prices';
  end if;
  perform set_config('rapide.unit_cost', p_kip::text, true);
  perform set_config('rapide.cost_currency', case when v_foreign then p_cur else '' end, true);
  perform set_config('rapide.cost_orig', case when v_foreign then p_orig::text else '' end, true);
  perform set_config('rapide.cost_rate', case when v_foreign then p_rate::text else '' end, true);
  return v_item;
end $$;

create or replace function public.approve_delivery(
  p_shop uuid, p_client_id text, p_good numeric, p_reason text, p_reason_text text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_d deliveries_waiting%rowtype; v_text text := nullif(left(btrim(coalesce(p_reason_text, '')), 200), ''); v_cost boolean;
begin
  select * into v_d from deliveries_waiting where shop_id = p_shop and client_id = p_client_id for update;
  if not found or not public.can_write(p_shop) then raise exception 'delivery not found or shop is read-only'; end if;
  if public.is_cashier(p_shop) then raise exception 'only the owner or a manager can approve a delivery'; end if;
  if v_d.status = 'done' then return; end if; -- sent twice, or checked on another device
  if p_good is null or not (p_good >= 0 and p_good <= v_d.qty) then
    raise exception 'good must be between 0 and %', v_d.qty using errcode = 'P0001';
  end if;
  if p_good < v_d.qty then
    if p_reason is null or p_reason not in ('damaged', 'wrong_item', 'expired', 'other') or (p_reason = 'other' and v_text is null) then
      raise exception 'a reason is needed' using errcode = 'P0001';
    end if;
  end if;
  if p_good > 0 then
    -- 041: the cost goes in when the owner gave it (scanned it, or approves
    -- now); a manager's own cost is dropped, as costs are the owner's.
    v_cost := v_d.unit_cost is not null and (public.is_owner(p_shop) or exists (
      select 1 from members where shop_id = p_shop and user_id = v_d.created_by and role = 'owner'));
    if v_cost then perform set_config('rapide.owner_cost', v_d.id::text, true); end if;
    -- as a scan-in, at the time it was approved (when it really entered stock)
    perform public.adjust_stock(v_d.item_id, p_good, 'scan', v_d.expiry, 'chk-' || v_d.id::text, now(), false,
      null, null,
      case when v_cost then v_d.unit_cost end, case when v_cost then v_d.cost_currency end,
      case when v_cost then v_d.cost_orig end, case when v_cost then v_d.cost_rate end, v_d.party,
      (select id from locations where id = v_d.location_id and retired_at is null));
    perform set_config('rapide.owner_cost', '', true);
    if v_d.batch is not null then perform public.set_lot_batch(v_d.item_id, v_d.expiry, v_d.batch, true); end if;
  end if;
  update deliveries_waiting
     set status = 'done', good = p_good,
         reason = case when p_good < qty then p_reason end,
         reason_text = case when p_good < qty and p_reason = 'other' then v_text end,
         checked_by = auth.uid(), checked_at = now()
   where id = v_d.id;
end $$;

-- The product's own guard (008) allows the averaged cost too, only while
-- approve_delivery applies the owner's cost. Sell prices stay the owner's.
create or replace function public.items_price_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_owner(old.shop_id) and (
       new.price             is distinct from old.price
    or new.price_wholesale   is distinct from old.price_wholesale
    or new.wholesale_min_qty is distinct from old.wholesale_min_qty
    or (coalesce(current_setting('rapide.owner_cost', true), '') = '' and (
          new.cost          is distinct from old.cost
       or new.cost_orig     is distinct from old.cost_orig
       or new.cost_currency is distinct from old.cost_currency))) then
    raise exception 'only the owner can change prices';
  end if;
  return new;
end $$;

-- ---------- 3. offline sales use real prices ----------
-- Each price a product, pack or batch had, kept when it changes or goes.
-- Read only by known_price(); never sent to devices.
create table public.price_history (
  id       bigint generated always as identity primary key,
  shop_id  uuid not null references public.shops on delete cascade,
  item_id  uuid not null references public.items on delete cascade,
  price    numeric not null,
  until    timestamptz not null default now()
);
create index price_history_item_idx on public.price_history (item_id, price);
alter table public.price_history enable row level security;
revoke all on public.price_history from public, anon, authenticated;

create function public.keep_old_price()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_item uuid; v_old numeric[];
begin
  if tg_table_name = 'items' then
    if new.price is not distinct from old.price and new.price_wholesale is not distinct from old.price_wholesale then
      return null;
    end if;
    v_item := old.id;
    v_old := array[old.price, old.price_wholesale];
  else
    if tg_op = 'UPDATE' and new.price is not distinct from old.price then return null; end if;
    v_item := old.item_id;
    v_old := array[old.price];
  end if;
  insert into price_history (shop_id, item_id, price)
  select old.shop_id, v_item, p from unnest(v_old) p where p is not null and p > 0
    -- a pack or batch going with its product or shop (cascade): nothing to keep
    and exists (select 1 from items where id = v_item) and exists (select 1 from shops where id = old.shop_id);
  return null;
end $$;
revoke execute on function public.keep_old_price() from public, anon, authenticated;
create trigger items_keep_old_price after update of price, price_wholesale on public.items
  for each row execute function public.keep_old_price();
create trigger packs_keep_old_price after update of price or delete on public.packs
  for each row execute function public.keep_old_price();
create trigger lots_keep_old_price after update of price or delete on public.lots
  for each row execute function public.keep_old_price();

-- A price this product sells at now (piece, wholesale, a pack, a batch's
-- expiring price), or had in the 30 days before p_at.
create function public.known_price(p_item uuid, p_price numeric, p_at timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from items where id = p_item and p_price in (price, price_wholesale))
      or exists (select 1 from packs where item_id = p_item and price = p_price)
      or exists (select 1 from lots where item_id = p_item and price = p_price)
      or exists (select 1 from price_history where item_id = p_item and price = p_price
                  and until >= coalesce(p_at, now()) - interval '30 days');
$$;
revoke execute on function public.known_price(uuid, numeric, timestamptz) from public, anon, authenticated;

create or replace function public.create_sale_core(
  p_shop uuid, p_client_id text, p_lines jsonb,
  p_discount numeric default 0, p_method text default 'cash', p_paid numeric default 0,
  p_at timestamptz default null, p_till text default null, p_till_no integer default null,
  p_offline boolean default false)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_sale  uuid;
  v_no    integer;
  v_sub   numeric := 0;
  v_total numeric;
  v_disc  numeric := coalesce(p_discount, 0);
  v_paid  numeric := coalesce(p_paid, 0);
  v_off   boolean := coalesce(p_offline, false);
  v_item  items%rowtype;
  v_pack  packs%rowtype;
  v_price numeric;
  v_lotp  numeric;
  v_base  numeric;
  v_ws    boolean;
  v_flags text[] := '{}';
  v_t     record;
  v_ret   timestamptz;
  v_rate  numeric;
  v_sellx boolean;
  v_today date := (now() at time zone 'Asia/Vientiane')::date;
  v_old   numeric;
  r       record;
begin
  if not public.can_write(p_shop) then raise exception 'shop is read-only'; end if;
  select id into v_sale from sales where shop_id = p_shop and client_id = p_client_id;
  if found then return v_sale; end if;
  if p_method not in ('cash', 'transfer') then raise exception 'unknown payment method'; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'the sale has no products';
  end if;
  select * into v_t from public.device_time(p_at);
  if v_t.v_bad then v_flags := v_flags || 'clock'::text; end if;
  select coalesce(sell_expired, false) into v_sellx from settings where shop_id = p_shop;
  v_sellx := coalesce(v_sellx, false);

  if p_till is null then raise exception 'this device is not a till'; end if;
  select retired_at into v_ret from tills where shop_id = p_shop and code = p_till for update;
  if not found then raise exception 'unknown till: %', p_till; end if;
  if v_ret is not null and not (v_off and v_t.v_at < v_ret) then
    raise exception 'till retired: %', p_till;
  end if;
  update tills set last_no = greatest(last_no, coalesce(p_till_no, 0))
  where shop_id = p_shop and code = p_till;

  update shops set receipt_seq = receipt_seq + 1 where id = p_shop returning receipt_seq into v_no;
  insert into sales (shop_id, client_id, receipt_no, method, till, till_no, created_at)
  values (p_shop, p_client_id, v_no, p_method, p_till, p_till_no, v_t.v_at) returning id into v_sale;

  -- One line per product, pack and batch; sorted by product so two tills
  -- selling the same products lock them in the same order.
  for r in select (l->>'item_id')::uuid item_id,
                  nullif(l->>'pack_id', '')::uuid pack_id,
                  case when nullif(l->>'pack_id', '') is null then nullif(l->>'expiry', '')::date end expiry,
                  sum((l->>'qty')::numeric) qty, max((l->>'price')::numeric) price
           from jsonb_array_elements(p_lines) l group by 1, 2, 3
           order by 1, 2 nulls first, 3 nulls first loop
    if r.qty is null or r.qty <= 0 then raise exception 'quantity must be more than zero'; end if;
    select * into v_item from items where id = r.item_id and shop_id = p_shop for update;
    if not found then raise exception 'item not found or shop is read-only'; end if;
    v_ws := false;
    if r.pack_id is not null then
      select * into v_pack from packs where id = r.pack_id and item_id = r.item_id;
      if not found then raise exception 'pack not found'; end if;
      v_base := r.qty * v_pack.size;
      v_price := v_pack.price;
    else
      v_pack := null;
      v_base := r.qty;
      v_lotp := null;
      if r.expiry is not null then
        select price into v_lotp from lots where item_id = r.item_id and expiry = r.expiry;
      end if;
      if v_lotp is not null then
        v_price := v_lotp;
      else
        v_ws := v_item.price_wholesale > 0 and v_item.wholesale_min_qty > 0
                and r.qty >= v_item.wholesale_min_qty;
        v_price := case when v_ws then v_item.price_wholesale else v_item.price end;
      end if;
    end if;
    if v_off and r.price is not null and r.price >= 0 then
      if r.price <> v_price then
        -- 041: only a price this product really had (now, or in the 30 days
        -- before the sale), never one made up on the phone.
        if not public.known_price(r.item_id, r.price, v_t.v_at) then
          raise exception 'offline price not known: %', v_item.sku using errcode = 'P0001';
        end if;
        if not 'price_changed' = any(v_flags) then v_flags := v_flags || 'price_changed'::text; end if;
      end if;
      v_price := r.price;
    elsif v_price <= 0 then
      raise exception 'no sell price: %', v_item.sku;
    end if;
    if v_off and v_item.qty < v_base and not 'short' = any(v_flags) then
      v_flags := v_flags || 'short'::text;
    end if;
    -- 025: stock_move takes in-date stock first; expired units go only when
    -- there is not enough of it, or when this line is an expired batch.
    select coalesce(sum(qty), 0) into v_old from lots where item_id = r.item_id and expiry < v_today;
    if (r.expiry is not null and r.expiry < v_today) or (v_old > 0 and v_base > v_item.qty - v_old) then
      if not v_off and not v_sellx then
        raise exception 'expired stock: % has % in date', v_item.sku, greatest(v_item.qty - v_old, 0)
          using errcode = 'P0001';
      end if;
      if not 'expired' = any(v_flags) then v_flags := v_flags || 'expired'::text; end if;
    end if;
    perform public.stock_move(r.item_id, -v_base, 'sale', null, v_sale, v_off, v_t.v_at, r.expiry);
    insert into sale_lines (shop_id, sale_id, item_id, sku, name, qty, unit_price, wholesale, line_total,
                            pack_id, pack_name, pack_size, pack_qty, expiry, created_at)
    values (p_shop, v_sale, r.item_id, v_item.sku, v_item.name, v_base, r.qty * v_price / v_base, v_ws,
            r.qty * v_price, v_pack.id, v_pack.name, v_pack.size,
            case when v_pack.id is not null then r.qty end, r.expiry, v_t.v_at);
    v_sub := v_sub + r.qty * v_price;
  end loop;

  if v_disc < 0 or v_disc > v_sub then raise exception 'discount must be between 0 and the subtotal'; end if;
  v_total := v_sub - v_disc;
  if p_method = 'cash' then
    if v_paid < v_total then raise exception 'cash paid is less than the total'; end if;
  else
    v_paid := v_total;
  end if;
  -- VAT is inside the price: the part of the total that is tax.
  select coalesce(vat_rate, 0) into v_rate from settings where shop_id = p_shop;
  v_rate := coalesce(v_rate, 0);
  update sales set subtotal = v_sub, discount = v_disc, total = v_total,
                   paid = v_paid, change_due = v_paid - v_total, flags = v_flags,
                   vat_rate = v_rate, vat = round(v_total * v_rate / (100 + v_rate), 2)
  where id = v_sale;
  return v_sale;
end $$;
