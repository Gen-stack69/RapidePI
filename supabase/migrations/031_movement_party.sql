-- 031: who a delivery came from, or who goods went to, on a stock movement.
--
-- The Scan page receives and ships stock without an order. Until now its
-- movements said "scan" and nothing about the other side, so the Movements
-- report could not tell who delivered or who took the goods. A movement now
-- has party: the supplier (in) or the customer (out), free text as on an
-- order (orders.party), empty when nobody typed one.
--
-- adjust_stock and receive_pack get a new version with p_party after 027's
-- arguments. Every argument of the new versions is required: with a default
-- on p_party, an app from before 031 (13 named arguments) would match both
-- versions and fail as "not unique". So that app keeps reaching 027's
-- versions, and this app reaches only the new ones. A later migration closes
-- 027's versions to the app once every device runs this one (as 028 did).
--
-- The name reaches the movement like the cost does (027's move_cost): put in
-- a setting for this transaction only, and picked up by a trigger as the
-- movement is written.
--
-- Not covered: boxes with no count yet wait in pack_receipts and add no
-- stock; their movement is written later, when the box is counted, without
-- the name.

alter table public.movements
  add column party text not null default '' check (length(party) <= 200);

create function public.move_party()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.party = '' then
    new.party := coalesce(left(btrim(current_setting('rapide.party', true)), 200), '');
  end if;
  return new;
end $$;
create trigger movements_party before insert on public.movements
  for each row execute function public.move_party();

-- Stock in or out by hand or by the scanner, with who it came from or went to.
create function public.adjust_stock(
  p_item uuid, p_delta numeric, p_note text, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_reason text, p_reason_text text, p_unit_cost numeric,
  p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric, p_party text)
returns numeric language plpgsql security definer set search_path = public as $$
begin
  perform set_config('rapide.party', coalesce(p_party, ''), true);
  return public.adjust_stock(p_item, p_delta, p_note, p_expiry, p_client_id, p_at, p_offline,
    p_reason, p_reason_text, p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
end $$;

-- Boxes received (scanner), with who they came from.
create function public.receive_pack(
  p_pack uuid, p_boxes numeric, p_expiry date, p_client_id text,
  p_at timestamptz, p_offline boolean, p_unit_cost numeric,
  p_cost_currency text, p_cost_orig numeric, p_cost_rate numeric, p_party text)
returns numeric language plpgsql security definer set search_path = public as $$
begin
  perform set_config('rapide.party', coalesce(p_party, ''), true);
  return public.receive_pack(p_pack, p_boxes, p_expiry, p_client_id, p_at, p_offline,
    p_unit_cost, p_cost_currency, p_cost_orig, p_cost_rate);
end $$;

revoke execute on function public.move_party() from public, anon, authenticated;
revoke execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric, text) from public, anon;
revoke execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric, text) from public, anon;
grant execute on function public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric, text) to authenticated;
grant execute on function public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric, text) to authenticated;
