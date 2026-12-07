-- 035: customer returns.
--
-- A customer brings back some of what they bought, up to 7 days after the
-- sale, and the shop gives back the money for it. Owners and managers only;
-- every return names a real sale (no receipt, no return). An exchange is a
-- return, then a new sale.
--
-- returns: one row per product and batch that came back, sharing the
--   return's client id (made by the device, so a resent return is done once):
--   how many, the money given back, cash or transfer, why, and whether the
--   goods went back on the shelf (restock) or not (damaged, thrown away).
--
-- return_sale(): checks it never returns more of a product than the sale had
--   (minus earlier returns), works out the refund from what was really paid
--   (the product's lines, less its share of the receipt's discount), and puts
--   restocked units back into the batch they left from. Units that are not
--   restocked change no stock: they left with the sale and stay gone.
--   The returned units come in as a movement 'return' with no sale_id, so
--   movements_batch (019/020) does not put the sale's other batches back
--   as a void does.
--
-- A sale with a return can no longer be voided (its returned units would
-- come back twice): return the rest instead.

-- ---------- the table ----------
create table public.returns (
  id          uuid primary key default gen_random_uuid(),
  shop_id     uuid not null references public.shops on delete cascade,
  client_id   text not null check (length(client_id) >= 8),
  sale_id     uuid not null references public.sales on delete cascade,
  item_id     uuid references public.items on delete set null,
  sku         text not null,
  name        text not null,
  qty         numeric not null check (qty > 0 and qty < 1e12),
  expiry      date,
  batch       text,
  refund      numeric not null check (refund >= 0),
  restock     boolean not null,
  method      text not null check (method in ('cash', 'transfer')),
  reason      text not null check (reason in ('changed_mind', 'wrong_item', 'damaged', 'expired', 'other')),
  reason_text text check (reason_text is null or length(reason_text) <= 200),
  created_by  uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index returns_shop_created_idx on public.returns (shop_id, created_at);
create index returns_shop_updated_idx on public.returns (shop_id, updated_at);
create index returns_sale_idx on public.returns (sale_id);
create index returns_item_idx on public.returns (item_id);

-- Read by the shop's members; written only by return_sale.
alter table public.returns enable row level security;
create policy returns_select on public.returns for select to authenticated using (public.is_member(shop_id));
revoke all on public.returns from anon, authenticated;
grant select on public.returns to authenticated;

create trigger returns_touch before insert or update on public.returns
  for each row execute function public.touch_updated_at();
create trigger returns_note_deleted after delete on public.returns
  for each row execute function public.note_deleted();

-- ---------- a return ----------
-- p_lines: [{ item_id, qty, restock }]. Returns the money given back.
create function public.return_sale(
  p_shop uuid, p_sale_client_id text, p_client_id text, p_lines jsonb, p_method text,
  p_at timestamptz, p_reason text, p_reason_text text default null)
returns numeric language plpgsql security definer set search_path = public as $$
declare
  v_s      sales%rowtype;
  v_it     items%rowtype;
  v_t      record;
  v_text   text := nullif(left(btrim(coalesce(p_reason_text, '')), 200), '');
  v_line   record;
  v_sold   numeric;
  v_paid   numeric;
  v_back   numeric;
  v_given  numeric;
  v_refund numeric;
  v_sum    numeric := 0;
  v_left   numeric;
  v_n      numeric;
  v_part   numeric;  -- units of this line handed out to batches so far
  v_q      numeric;
  v_lot    numeric;
  v_exp    date[];
  v_bat    text[];
  v_qs     numeric[];
  c        record;
begin
  select * into v_s from sales where shop_id = p_shop and client_id = p_sale_client_id for update;
  if not found or not public.can_write(p_shop) then raise exception 'sale not found or shop is read-only'; end if;
  if public.is_cashier(p_shop) then raise exception 'only the owner or a manager can take a return'; end if;
  -- sent twice (offline queue): done once
  if not public.first_time(p_shop, p_client_id, 'return') then
    return (select coalesce(sum(refund), 0) from returns where shop_id = p_shop and client_id = p_client_id);
  end if;
  if v_s.status = 'void' then raise exception 'sale is voided' using errcode = 'P0001'; end if;
  if p_method is null or p_method not in ('cash', 'transfer') then raise exception 'unknown payment method'; end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'nothing to return' using errcode = 'P0001';
  end if;
  select * into v_t from public.device_time(p_at);
  if v_t.v_at > v_s.created_at + interval '7 days' then
    raise exception 'too late to return' using errcode = 'P0001';
  end if;
  perform public.use_reason(p_reason, v_text, array['changed_mind', 'wrong_item', 'damaged', 'expired', 'other']);

  for v_line in select (x->>'item_id')::uuid item_id, (x->>'qty')::numeric qty, coalesce((x->>'restock')::boolean, false) restock
                  from jsonb_array_elements(p_lines) x loop
    if not (v_line.qty > 0 and v_line.qty < 1e12) then
      raise exception 'quantity must be more than zero' using errcode = 'P0001';
    end if;
    select coalesce(sum(qty), 0), coalesce(sum(line_total), 0) into v_sold, v_paid
      from sale_lines where sale_id = v_s.id and item_id = v_line.item_id;
    if v_sold = 0 then raise exception 'not on this sale' using errcode = 'P0001'; end if;
    select * into v_it from items where id = v_line.item_id for update;
    -- what was really paid for this product: its lines, less its share of the discount
    if v_s.subtotal > 0 then v_paid := v_paid * v_s.total / v_s.subtotal; else v_paid := 0; end if;
    select coalesce(sum(qty), 0), coalesce(sum(refund), 0) into v_back, v_given
      from returns where sale_id = v_s.id and item_id = v_line.item_id;
    if v_line.qty > v_sold - v_back then
      raise exception 'return more than sold: % has %', v_it.sku, v_sold - v_back using errcode = 'P0001';
    end if;
    -- whole kip; the last units of a product get what is left, so its refunds add up
    v_refund := case when v_line.qty = v_sold - v_back then greatest(round(v_paid) - v_given, 0)
                     else round(v_paid * v_line.qty / v_sold) end;

    -- The batches it left from, less what came back from each before.
    v_left := v_line.qty;
    v_exp := '{}'; v_bat := '{}'; v_qs := '{}';
    for c in
      select o.expiry, o.batch, o.qty - coalesce((select sum(r.qty) from returns r
                                                   where r.sale_id = v_s.id and r.item_id = v_line.item_id
                                                     and r.expiry is not distinct from o.expiry
                                                     and r.batch is not distinct from o.batch), 0) qty
        from (select m.expiry, m.batch, sum(m.qty) qty, min(m.created_at) first_at from movements m
               where m.sale_id = v_s.id and m.item_id = v_line.item_id and m.type = 'out'
               group by m.expiry, m.batch) o
       order by o.first_at, o.expiry nulls last, o.batch nulls first
    loop
      exit when v_left = 0;
      continue when c.qty <= 0;
      v_n := least(c.qty, v_left);
      v_exp := v_exp || c.expiry; v_bat := v_bat || c.batch; v_qs := v_qs || v_n;
      v_left := v_left - v_n;
    end loop;
    -- (the sale's movements gone, which should not happen: the rest has no batch)
    if v_left > 0 then v_exp := v_exp || null::date; v_bat := v_bat || null::text; v_qs := v_qs || v_left; end if;

    -- Each part gets its share of the refund, rounded so the parts add up to it.
    v_part := 0;
    for i in 1 .. cardinality(v_qs) loop
      v_n := round(v_refund * (v_part + v_qs[i]) / v_line.qty) - round(v_refund * v_part / v_line.qty);
      v_part := v_part + v_qs[i];
      insert into returns (shop_id, client_id, sale_id, item_id, sku, name, qty, expiry, batch, refund, restock,
                           method, reason, reason_text, created_at)
      values (p_shop, p_client_id, v_s.id, v_it.id, v_it.sku, v_it.name, v_qs[i], v_exp[i], v_bat[i], v_n, v_line.restock,
              p_method, p_reason, v_text, v_t.v_at);
      if v_line.restock then
        update items set qty = qty + v_qs[i], updated_at = now() where id = v_it.id returning qty into v_q;
        -- batches never hold more than the stock (as stock_move)
        v_lot := least(v_qs[i], greatest(v_q, 0));
        if v_exp[i] is not null and v_lot > 0 then
          insert into lots (shop_id, item_id, expiry, qty, batch) values (p_shop, v_it.id, v_exp[i], v_lot, v_bat[i])
          on conflict (item_id, expiry) do update
            set qty = lots.qty + excluded.qty, batch = public.lot_batch_add(lots.batch, excluded.batch);
        elsif v_bat[i] is not null and v_lot > 0 then
          -- a no-date batch: into one with the same number still on the shelf (020)
          update lots set qty = qty + v_lot
           where id = (select id from lots where item_id = v_it.id and expiry is null and lower(batch) = lower(v_bat[i])
                        order by created_at, id limit 1);
          if not found then
            insert into lots (shop_id, item_id, expiry, qty, batch) values (p_shop, v_it.id, null, v_lot, v_bat[i]);
          end if;
        end if;
        insert into movements (shop_id, item_id, sku, type, qty, note, expiry, batch, created_at)
        values (p_shop, v_it.id, v_it.sku, 'in', v_qs[i], 'return', v_exp[i], v_bat[i], v_t.v_at);
      end if;
    end loop;
    if v_line.restock then perform public.auto_reorder(v_it.id); end if;
    v_sum := v_sum + v_refund;
  end loop;
  perform public.clear_reason();
  return v_sum;
end $$;

-- ---------- no void after a return ----------
-- A void puts back every unit the sale took; with a return some are back already.
create function public.sales_no_void_returned()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'void' and old.status <> 'void' and exists (select 1 from returns where sale_id = new.id) then
    raise exception 'sale has returns' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger sales_no_void_returned before update of status on public.sales
  for each row execute function public.sales_no_void_returned();

-- ---------- devices download returns (033's sync_changes, with returns) ----------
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
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- grants ----------
revoke execute on function public.sales_no_void_returned() from public, anon, authenticated;
revoke execute on function public.return_sale(uuid, text, text, jsonb, text, timestamptz, text, text) from public, anon;
grant execute on function public.return_sale(uuid, text, text, jsonb, text, timestamptz, text, text) to authenticated;

-- ---------- realtime ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.returns;
  end if;
end $$;
