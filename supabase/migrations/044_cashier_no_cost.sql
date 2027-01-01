-- 044: cost prices stay off cashier phones (January 2027).
--
-- PR #99 hid costs on the cashier's screens, but the phone still downloaded
-- them: owner, manager and cashier all sign in as `authenticated`, so the
-- tables can't hide a column from one of them. Now costs are blanked on the
-- way out for a cashier:
--   1. items_read, movements_read, order_lines_read, deliveries_waiting_read:
--      what the app reads instead of the tables (every role, one path).
--   2. sync_changes (037's, rows of those 4 tables blanked for a cashier).
--   3. A cost-free cue on Realtime ("cue:<shop>"), so a cashier phone still
--      hears about changes once 045 stops it reading the tables themselves.
-- The tables' own read rules are unchanged here: phones still on the older app
-- read them directly, and would see no products if that stopped today. 045
-- closes them to cashiers once every phone runs the new app.
--
-- A later migration that adds a column to items, movements, order_lines or
-- deliveries_waiting must recreate its *_read view: a view keeps the columns
-- it had when it was made.

-- ---------- 1. the read views ----------
-- A view reads as its owner, so it passes the tables' row rules: the join to
-- members is what keeps each user to their own shops. The columns are the
-- table's own, in its order, so the app's filters and sorting still use the
-- table's indexes (at 50,000 products); only the cost columns are swapped for
-- blanks when the reader is a cashier. test-db checks each view still has
-- exactly its table's columns.
create or replace view public.items_read with (security_barrier) as
  select x.id, x.shop_id, x.sku, x.name, x.category, x.barcode, x.qty, x.min_qty,
         case when m.role = 'cashier' then 0 else x.cost end as cost,
         x.price, x.price_wholesale, x.wholesale_min_qty, x.created_at, x.updated_at, x.kind, x.unit,
         case when m.role = 'cashier' then 'LAK' else x.cost_currency end as cost_currency,
         case when m.role = 'cashier' then null else x.cost_orig end as cost_orig,
         x.photo, x.batch
  from public.items x
  join public.members m on m.shop_id = x.shop_id and m.user_id = auth.uid();

create or replace view public.movements_read with (security_barrier) as
  select x.id, x.shop_id, x.item_id, x.sku, x.type, x.qty, x.note, x.created_by, x.created_at,
         x.expiry, x.sale_id, x.batch, x.updated_at, x.reason_code, x.reason_text,
         case when m.role = 'cashier' then null else x.unit_cost end as unit_cost,
         case when m.role = 'cashier' then null else x.cost_currency end as cost_currency,
         case when m.role = 'cashier' then null else x.cost_orig end as cost_orig,
         case when m.role = 'cashier' then null else x.cost_rate end as cost_rate,
         x.party, x.location_id
  from public.movements x
  join public.members m on m.shop_id = x.shop_id and m.user_id = auth.uid();

create or replace view public.order_lines_read with (security_barrier) as
  select x.id, x.shop_id, x.order_id, x.item_id, x.qty, x.received,
         case when m.role = 'cashier' then null else x.unit_cost end as unit_cost,
         case when m.role = 'cashier' then null else x.cost_currency end as cost_currency,
         case when m.role = 'cashier' then null else x.cost_orig end as cost_orig,
         case when m.role = 'cashier' then null else x.cost_rate end as cost_rate,
         x.created_at, x.updated_at
  from public.order_lines x
  join public.members m on m.shop_id = x.shop_id and m.user_id = auth.uid();

create or replace view public.deliveries_waiting_read with (security_barrier) as
  select x.id, x.shop_id, x.client_id, x.item_id, x.qty, x.expiry, x.batch,
         case when m.role = 'cashier' then null else x.unit_cost end as unit_cost,
         case when m.role = 'cashier' then null else x.cost_currency end as cost_currency,
         case when m.role = 'cashier' then null else x.cost_orig end as cost_orig,
         case when m.role = 'cashier' then null else x.cost_rate end as cost_rate,
         x.party, x.location_id, x.status, x.good, x.reason, x.reason_text, x.created_by, x.created_at,
         x.checked_by, x.checked_at, x.updated_at
  from public.deliveries_waiting x
  join public.members m on m.shop_id = x.shop_id and m.user_id = auth.uid();

revoke all on public.items_read, public.movements_read, public.order_lines_read, public.deliveries_waiting_read
  from public, anon, authenticated;
grant select on public.items_read, public.movements_read, public.order_lines_read, public.deliveries_waiting_read
  to authenticated;

-- ---------- 2. only what changed, costs blanked for a cashier (037's) ----------
create or replace function public.sync_changes(p_shop uuid, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_from   timestamptz := p_since - interval '2 minutes';
  v_window timestamptz := now() - interval '30 days';
  v_n      bigint;
  v_cash   boolean := public.is_cashier(p_shop);
  -- 044: merged into each row; empty for the owner and managers.
  v_item   jsonb := case when v_cash then '{"cost": 0, "cost_orig": null, "cost_currency": "LAK"}'::jsonb else '{}'::jsonb end;
  v_line   jsonb := case when v_cash then '{"unit_cost": null, "cost_currency": null, "cost_orig": null, "cost_rate": null}'::jsonb else '{}'::jsonb end;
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
    'items',         (select coalesce(jsonb_agg(to_jsonb(x) || v_item), '[]') from items x where shop_id = p_shop and updated_at > v_from),
    'orders',        (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from orders x where shop_id = p_shop and updated_at > v_from),
    'order_lines',   (select coalesce(jsonb_agg(to_jsonb(x) || v_line), '[]') from order_lines x where shop_id = p_shop and updated_at > v_from),
    'movements',     (select coalesce(jsonb_agg(to_jsonb(x) || v_line), '[]') from movements x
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
    'deliveries_waiting', (select coalesce(jsonb_agg(to_jsonb(x) || v_line), '[]') from deliveries_waiting x
                       where shop_id = p_shop and updated_at > v_from
                         and (status = 'waiting' or created_at >= v_window or checked_at >= v_window)),
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- 3. a cost-free cue on Realtime ----------
-- Supabase Realtime sends a changed row, costs and all, to everyone who can
-- read its table. Once 045 stops cashiers reading these 4 tables, this empty
-- message on the private topic "cue:<shop>" tells their phones to fetch what
-- changed (sync_changes, blanked above). Once per transaction and shop: a
-- 10-line sale sends one message, not ten.
create or replace function public.shop_cue()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_shop uuid := case when tg_op = 'DELETE' then old.shop_id else new.shop_id end;
  v_sent text := coalesce(current_setting('rapide.cued', true), '');
begin
  if position(v_shop::text in v_sent) = 0 then
    perform set_config('rapide.cued', v_sent || v_shop::text || ' ', true);
    perform realtime.send('{}'::jsonb, 'cue', 'cue:' || v_shop::text, true);
  end if;
  return null;
end $$;
revoke execute on function public.shop_cue() from public, anon, authenticated;

drop trigger if exists items_cue on public.items;
drop trigger if exists movements_cue on public.movements;
drop trigger if exists order_lines_cue on public.order_lines;
drop trigger if exists deliveries_waiting_cue on public.deliveries_waiting;
create trigger items_cue after insert or update or delete on public.items
  for each row execute function public.shop_cue();
create trigger movements_cue after insert or update or delete on public.movements
  for each row execute function public.shop_cue();
create trigger order_lines_cue after insert or update or delete on public.order_lines
  for each row execute function public.shop_cue();
create trigger deliveries_waiting_cue after insert or update or delete on public.deliveries_waiting
  for each row execute function public.shop_cue();

-- Only members of the shop may listen to its cue. The topic is checked to be
-- "cue:" and an id before it is read as one (case keeps that order), so a bad
-- topic is refused, not an error.
drop policy if exists rapide_shop_cue on realtime.messages;
create policy rapide_shop_cue on realtime.messages for select to authenticated
  using (realtime.messages.extension = 'broadcast'
         and case when realtime.topic() ~ '^cue:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then public.is_member(substr(realtime.topic(), 5)::uuid) else false end);
