-- 036: check deliveries before they go into stock.
--
-- With the shop's setting "Check deliveries before stock" on, goods scanned in
-- wait on a list (deliveries_waiting) instead of going into stock: they are
-- not in stock and can't be sold. Anyone in the shop may scan goods onto the
-- list, cashiers too (it changes no stock). An owner or a manager then checks
-- them and approves how many are good: those go into stock exactly as a
-- scan-in does (032's adjust_stock with the delivery's date, cost, supplier
-- and place, then its batch number); the rest are rejected with a reason and
-- never enter stock. The setting is off by default; with it off nothing
-- changes.
--
-- A delivery is known by the device's id for it (client_id), so it can be
-- approved before a delivery scanned offline reaches the server, and a resent
-- scan or approval is done once.

-- ---------- the setting ----------
alter table public.settings add column check_deliveries boolean not null default false;
grant update (check_deliveries) on public.settings to authenticated;

-- ---------- the list ----------
create table public.deliveries_waiting (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null references public.shops on delete cascade,
  client_id     text not null check (length(client_id) >= 8),
  item_id       uuid not null references public.items on delete cascade,
  qty           numeric not null check (qty > 0 and qty < 1e12),
  expiry        date,
  batch         text check (batch is null or char_length(batch) <= 120),
  unit_cost     numeric check (unit_cost is null or (unit_cost >= 0 and unit_cost < 1e12)),
  cost_currency text,
  cost_orig     numeric,
  cost_rate     numeric,
  party         text not null default '' check (length(party) <= 200),
  location_id   uuid references public.locations on delete set null,
  status        text not null default 'waiting' check (status in ('waiting', 'done')),
  good          numeric check (good is null or good >= 0),
  reason        text check (reason is null or reason in ('damaged', 'wrong_item', 'expired', 'other')),
  reason_text   text check (reason_text is null or length(reason_text) <= 200),
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  checked_by    uuid,
  checked_at    timestamptz,
  updated_at    timestamptz not null default now(),
  unique (shop_id, client_id),
  constraint deliveries_waiting_done check ((status = 'done') = (good is not null))
);
create index deliveries_waiting_shop_created_idx on public.deliveries_waiting (shop_id, created_at);
create index deliveries_waiting_shop_updated_idx on public.deliveries_waiting (shop_id, updated_at);
create index deliveries_waiting_item_idx on public.deliveries_waiting (item_id);

-- Read by the shop's members; written only by the functions below.
alter table public.deliveries_waiting enable row level security;
create policy deliveries_waiting_select on public.deliveries_waiting for select to authenticated using (public.is_member(shop_id));
revoke all on public.deliveries_waiting from anon, authenticated;
grant select on public.deliveries_waiting to authenticated;

create trigger deliveries_waiting_touch before insert or update on public.deliveries_waiting
  for each row execute function public.touch_updated_at();
create trigger deliveries_waiting_note_deleted after delete on public.deliveries_waiting
  for each row execute function public.note_deleted();

-- ---------- onto the list ----------
-- A cashier's delivery keeps no cost (costs are the owner's).
create function public.hold_delivery(
  p_item uuid, p_qty numeric, p_expiry date, p_batch text,
  p_unit_cost numeric, p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric,
  p_party text, p_location uuid, p_client_id text, p_at timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare v_shop uuid; v_t record; v_cashier boolean;
begin
  select shop_id into v_shop from items where id = p_item;
  if not found or not public.can_write(v_shop) then raise exception 'item not found or shop is read-only'; end if;
  if not (p_qty > 0 and p_qty < 1e12) then
    raise exception 'quantity must be more than zero' using errcode = 'P0001';
  end if;
  v_cashier := public.is_cashier(v_shop);
  select * into v_t from public.device_time(p_at);
  insert into deliveries_waiting (shop_id, client_id, item_id, qty, expiry, batch,
                                  unit_cost, cost_currency, cost_orig, cost_rate, party, location_id, created_at)
  values (v_shop, p_client_id, p_item, p_qty, p_expiry, nullif(left(btrim(coalesce(p_batch, '')), 120), ''),
          case when v_cashier then null else p_unit_cost end,
          case when v_cashier then null else p_cost_currency end,
          case when v_cashier then null else p_cost_orig end,
          case when v_cashier then null else p_cost_rate end,
          left(btrim(coalesce(p_party, '')), 200),
          case when v_cashier then null else public.check_place(v_shop, p_location) end,
          v_t.v_at)
  on conflict (shop_id, client_id) do nothing; -- sent twice
end $$;

-- ---------- checked ----------
-- p_good of the delivery go into stock; the rest are rejected with a reason.
create function public.approve_delivery(
  p_shop uuid, p_client_id text, p_good numeric, p_reason text, p_reason_text text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_d deliveries_waiting%rowtype; v_text text := nullif(left(btrim(coalesce(p_reason_text, '')), 200), '');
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
    -- as a scan-in, at the time it was approved (when it really entered stock)
    perform public.adjust_stock(v_d.item_id, p_good, 'scan', v_d.expiry, 'chk-' || v_d.id::text, now(), false,
      null, null, v_d.unit_cost, v_d.cost_currency, v_d.cost_orig, v_d.cost_rate, v_d.party,
      (select id from locations where id = v_d.location_id and retired_at is null));
    if v_d.batch is not null then perform public.set_lot_batch(v_d.item_id, v_d.expiry, v_d.batch, true); end if;
  end if;
  update deliveries_waiting
     set status = 'done', good = p_good,
         reason = case when p_good < qty then p_reason end,
         reason_text = case when p_good < qty and p_reason = 'other' then v_text end,
         checked_by = auth.uid(), checked_at = now()
   where id = v_d.id;
end $$;

-- ---------- devices download the list (035's sync_changes, with it) ----------
-- Everything still waiting, and the last 30 days' checked deliveries.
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
                       where shop_id = p_shop and updated_at > v_from and (status = 'waiting' or created_at >= v_window)),
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- grants ----------
revoke execute on function public.hold_delivery(uuid, numeric, date, text, numeric, text, numeric, numeric, text, uuid, text, timestamptz) from public, anon;
revoke execute on function public.approve_delivery(uuid, text, numeric, text, text) from public, anon;
grant execute on function public.hold_delivery(uuid, numeric, date, text, numeric, text, numeric, numeric, text, uuid, text, timestamptz) to authenticated;
grant execute on function public.approve_delivery(uuid, text, numeric, text, text) to authenticated;

-- ---------- realtime ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.deliveries_waiting;
  end if;
end $$;
