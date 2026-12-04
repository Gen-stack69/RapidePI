-- 032: places that hold stock (step 1 of the IMS plan).
--
-- A shop's stock can now sit in places: a site (a warehouse, a branch; every
-- shop has "Main") or a bin inside a site (a shelf spot such as A-01-03).
-- item_places says how many of a product are in each place. A product's total
-- (items.qty) stays the total for the shop, and whatever is not in a place is
-- "Not placed": max(qty, 0) minus the places. Every shop starts that way, so
-- nothing has to be counted on day one.
--
-- How stock moves between the total and the places:
--   * In, with a place named (the scanner's Place box): adjust_stock and
--     receive_pack add it to that place, up to the stock there is.
--   * Out, with a place named: taken off that place first.
--   * Out, any other way (sales, voids, write-offs, counts, offline sales
--     below zero, apps from before 032): trim_places, a trigger on items,
--     keeps the places within the stock, taking from the fullest place first.
--     So stock leaves "Not placed" before any place, and the places never add
--     up to more than the shop has, whatever path lowered the stock.
--   * A movement remembers the place named (movements.location_id), set like
--     031's party.
--
-- adjust_stock and receive_pack get a new version with p_location after 031's
-- arguments, with no default (see 031 for why). Apps from before 032 keep
-- reaching 031's versions; the trigger keeps their stock and places in line.
-- Moving stock between places, orders, counts per place and reports come in
-- later migrations.

-- ---------- places ----------
create table public.locations (
  id         uuid primary key default gen_random_uuid(),
  shop_id    uuid not null references public.shops on delete cascade,
  kind       text not null check (kind in ('site', 'bin')),
  parent_id  uuid references public.locations on delete restrict,
  code       text not null check (length(btrim(code)) between 1 and 40),
  name       text not null default '' check (length(name) <= 120),
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A bin sits in a site; a site in nothing.
  constraint locations_parent check ((kind = 'bin') = (parent_id is not null))
);
-- One active place per code in a shop, whatever the case ("a-01" = "A-01").
create unique index locations_code_idx on public.locations (shop_id, lower(btrim(code))) where retired_at is null;
create index locations_shop_updated_idx on public.locations (shop_id, updated_at);

-- How many of a product are in a place. An emptied row is deleted, like lots.
create table public.item_places (
  id          uuid primary key default gen_random_uuid(),
  shop_id     uuid not null references public.shops on delete cascade,
  item_id     uuid not null references public.items on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  qty         numeric not null check (qty > 0 and qty < 'Infinity'::numeric),
  updated_at  timestamptz not null default now(),
  unique (item_id, location_id)
);
create index item_places_location_idx on public.item_places (location_id);
create index item_places_shop_updated_idx on public.item_places (shop_id, updated_at);

-- Read by the shop's members; written only by the functions below.
alter table public.locations enable row level security;
alter table public.item_places enable row level security;
create policy locations_select on public.locations for select to authenticated using (public.is_member(shop_id));
create policy item_places_select on public.item_places for select to authenticated using (public.is_member(shop_id));
revoke all on public.locations, public.item_places from anon, authenticated;
grant select on public.locations, public.item_places to authenticated;

create trigger locations_touch before insert or update on public.locations
  for each row execute function public.touch_updated_at();
create trigger item_places_touch before insert or update on public.item_places
  for each row execute function public.touch_updated_at();
create trigger locations_note_deleted after delete on public.locations
  for each row execute function public.note_deleted();
create trigger item_places_note_deleted after delete on public.item_places
  for each row execute function public.note_deleted();

-- Every shop has a site "Main".
insert into public.locations (shop_id, kind, code, name)
select id, 'site', 'MAIN', 'Main' from public.shops;

-- ---------- the place on a movement ----------
alter table public.movements
  add column location_id uuid references public.locations on delete set null;

create function public.move_location()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.location_id is null then
    new.location_id := nullif(current_setting('rapide.location', true), '')::uuid;
  end if;
  return new;
end $$;
create trigger movements_location before insert on public.movements
  for each row execute function public.move_location();

-- ---------- keeping places within the stock ----------

-- Take p_qty of a product off one place (no more than it holds).
create function public.place_take(p_item uuid, p_loc uuid, p_qty numeric)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_have numeric; v_take numeric;
begin
  select qty into v_have from item_places where item_id = p_item and location_id = p_loc for update;
  if not found or p_qty <= 0 then return 0; end if;
  v_take := least(v_have, p_qty);
  if v_take = v_have then
    delete from item_places where item_id = p_item and location_id = p_loc;
  else
    update item_places set qty = qty - v_take where item_id = p_item and location_id = p_loc;
  end if;
  return v_take;
end $$;

-- Stock went down: if the places now hold more than the shop has, take the
-- rest off the fullest places. Units leave "Not placed" first this way.
create function public.trim_places()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_over numeric; r record;
begin
  select coalesce(sum(qty), 0) - greatest(new.qty, 0) into v_over from item_places where item_id = new.id;
  if v_over <= 0 then return null; end if;
  for r in select location_id from item_places where item_id = new.id order by qty desc, location_id loop
    exit when v_over <= 0;
    v_over := v_over - public.place_take(new.id, r.location_id, v_over);
  end loop;
  return null;
end $$;
create trigger items_trim_places after update of qty on public.items
  for each row when (new.qty < old.qty) execute function public.trim_places();

-- Put p_qty of a product into a place, up to the stock not yet in a place.
create function public.place_put(p_item uuid, p_loc uuid, p_qty numeric)
returns void language plpgsql security definer set search_path = public as $$
declare v_room numeric; v_shop uuid;
begin
  select greatest(i.qty, 0) - coalesce((select sum(qty) from item_places where item_id = i.id), 0), i.shop_id
    into v_room, v_shop from items i where i.id = p_item;
  if least(p_qty, v_room) <= 0 then return; end if;
  insert into item_places (shop_id, item_id, location_id, qty)
  values (v_shop, p_item, p_loc, least(p_qty, v_room))
  on conflict (item_id, location_id) do update set qty = item_places.qty + excluded.qty;
end $$;

-- An active place of this shop, or an error. Null stays null (no place).
create function public.check_place(p_shop uuid, p_loc uuid)
returns uuid language plpgsql stable security definer set search_path = public as $$
begin
  if p_loc is null then return null; end if;
  if not exists (select 1 from locations where id = p_loc and shop_id = p_shop and retired_at is null) then
    raise exception 'unknown place';
  end if;
  return p_loc;
end $$;

-- ---------- stock in and out, with a place ----------

-- Stock in or out by hand or by the scanner, with the place it went to or
-- came from. A resent change (same client id) touches no place.
create function public.adjust_stock(
  p_item uuid, p_delta numeric, p_note text, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_reason text, p_reason_text text, p_unit_cost numeric,
  p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric, p_party text, p_location uuid)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_shop uuid; v_loc uuid; v_new boolean; v_qty numeric;
begin
  select shop_id into v_shop from items where id = p_item;
  if not found or not public.can_write(v_shop) then raise exception 'item not found or shop is read-only'; end if;
  v_loc := public.check_place(v_shop, p_location);
  v_new := not exists (select 1 from applied_ops where shop_id = v_shop and client_id = p_client_id);
  if v_new and v_loc is not null then
    perform set_config('rapide.location', v_loc::text, true);
    if p_delta < 0 then perform public.place_take(p_item, v_loc, -p_delta); end if;
  end if;
  v_qty := public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline,
    p_reason, p_reason_text, p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate, p_party);
  if v_new and v_loc is not null and p_delta > 0 then perform public.place_put(p_item, v_loc, p_delta); end if;
  perform set_config('rapide.location', '', true);
  return v_qty;
end $$;

-- Boxes received (scanner), into a place. Boxes with no count yet add no
-- stock, so they add nothing to the place either.
create function public.receive_pack(
  p_pack uuid, p_boxes numeric, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_unit_cost numeric,
  p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric, p_party text, p_location uuid)
returns numeric language plpgsql security definer set search_path = public as $$
declare v_pack packs%rowtype; v_loc uuid; v_new boolean; v_qty numeric;
begin
  select * into v_pack from packs where id = p_pack;
  if not found or not public.can_write(v_pack.shop_id) then raise exception 'pack not found or shop is read-only'; end if;
  v_loc := public.check_place(v_pack.shop_id, p_location);
  v_new := not exists (select 1 from applied_ops where shop_id = v_pack.shop_id and client_id = p_client_id);
  if v_new and v_loc is not null then perform set_config('rapide.location', v_loc::text, true); end if;
  v_qty := public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline,
    p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate, p_party);
  if v_new and v_loc is not null and v_pack.size is not null then
    perform public.place_put(v_pack.item_id, v_loc, p_boxes * v_pack.size);
  end if;
  perform set_config('rapide.location', '', true);
  return v_qty;
end $$;

-- ---------- making and retiring places ----------

-- Add a place (p_id null) or change one. Owners and managers, not cashiers.
create function public.save_location(
  p_shop uuid, p_id uuid, p_kind text, p_parent uuid, p_code text, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_code text := btrim(coalesce(p_code, '')); v_name text := btrim(coalesce(p_name, ''));
begin
  if not public.can_write(p_shop) or public.is_cashier(p_shop) then raise exception 'only the owner or a manager can change places'; end if;
  if v_code = '' or length(v_code) > 40 then raise exception 'a place needs a code of up to 40 characters'; end if;
  if length(v_name) > 120 then v_name := left(v_name, 120); end if;
  -- A shelf spot's site: an active site of this shop. Needed for a new spot;
  -- for a change, null keeps the site it has.
  if (p_id is null and p_kind = 'bin' and p_parent is null) or (p_parent is not null and not exists (
      select 1 from locations where id = p_parent and shop_id = p_shop and kind = 'site' and retired_at is null)) then
    raise exception 'a shelf spot needs a site';
  end if;
  begin
    if p_id is null then
      if p_kind not in ('site', 'bin') then raise exception 'a place is a site or a shelf spot'; end if;
      insert into locations (shop_id, kind, parent_id, code, name)
      values (p_shop, p_kind, case when p_kind = 'bin' then p_parent end, v_code, v_name)
      returning id into v_id;
    else
      update locations set code = v_code, name = v_name,
                           parent_id = case when kind = 'bin' then coalesce(p_parent, parent_id) end
      where id = p_id and shop_id = p_shop and retired_at is null
      returning id into v_id;
      if v_id is null then raise exception 'unknown place'; end if;
    end if;
  exception when unique_violation then
    raise exception 'place code taken: %', v_code;
  end;
  return v_id;
end $$;

-- Retire a place that holds nothing (and, for a site, has no active spots).
-- Kept, not deleted, so past movements still name it.
create function public.retire_location(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_l locations%rowtype;
begin
  select * into v_l from locations where id = p_id for update;
  if not found or not public.can_write(v_l.shop_id) or public.is_cashier(v_l.shop_id) then
    raise exception 'only the owner or a manager can change places';
  end if;
  if exists (select 1 from item_places where location_id = p_id) then raise exception 'place still holds stock'; end if;
  if exists (select 1 from locations where parent_id = p_id and retired_at is null) then raise exception 'site still has shelf spots'; end if;
  update locations set retired_at = now() where id = p_id and retired_at is null;
end $$;

-- ---------- a new shop gets "Main" (001's create_shop) ----------
create or replace function public.create_shop(p_name text) returns uuid language plpgsql security definer set search_path = public as $$
declare v_shop uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into shops (name) values (trim(p_name)) returning id into v_shop;
  insert into members (shop_id, user_id, role) values (v_shop, auth.uid(), 'owner');
  insert into settings (shop_id) values (v_shop);
  insert into locations (shop_id, kind, code, name) values (v_shop, 'site', 'MAIN', 'Main');
  return v_shop;
end $$;

-- ---------- erase (007's), places too; "Main" is made again ----------
create or replace function public.erase_shop_data(p_shop uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner(p_shop) then raise exception 'only the owner can erase data'; end if;
  delete from movements   where shop_id = p_shop;
  delete from sale_lines  where shop_id = p_shop;
  delete from sales       where shop_id = p_shop;
  delete from customers   where shop_id = p_shop;
  delete from lots        where shop_id = p_shop;
  delete from orders      where shop_id = p_shop;
  delete from packs       where shop_id = p_shop;
  delete from item_places where shop_id = p_shop;
  delete from items       where shop_id = p_shop;
  delete from locations   where shop_id = p_shop and parent_id is not null;
  delete from locations   where shop_id = p_shop;
  delete from applied_ops where shop_id = p_shop;
  insert into locations (shop_id, kind, code, name) values (p_shop, 'site', 'MAIN', 'Main');
  update shops set receipt_seq = 0 where id = p_shop;
end $$;

-- ---------- devices download places (029's sync_changes, with places) ----------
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
    'shop',          (select jsonb_build_object('id', id, 'name', name, 'plan', plan, 'plan_until', plan_until,
                                                'max_tills', max_tills, 'max_items', max_items,
                                                'max_staff', max_staff, 'max_photos', max_photos)
                        from shops where id = p_shop),
    'deleted',       (select coalesce(jsonb_agg(jsonb_build_object('t', tbl, 'id', row_id)), '[]')
                        from deleted_rows where shop_id = p_shop and deleted_at > v_from));
end $$;

-- ---------- grants ----------
revoke execute on function public.move_location(), public.trim_places(),
  public.place_take(uuid, uuid, numeric), public.place_put(uuid, uuid, numeric), public.check_place(uuid, uuid)
  from public, anon, authenticated;
revoke execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric, text, uuid) from public, anon;
revoke execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric, text, uuid) from public, anon;
revoke execute on function public.save_location(uuid, uuid, text, uuid, text, text), public.retire_location(uuid) from public, anon;
grant execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric, text, uuid) to authenticated;
grant execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric, text, uuid) to authenticated;
grant execute on function public.save_location(uuid, uuid, text, uuid, text, text), public.retire_location(uuid) to authenticated;

-- ---------- realtime ----------
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.locations, public.item_places;
  end if;
end $$;
