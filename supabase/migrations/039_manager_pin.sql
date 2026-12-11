-- 039: a manager PIN before stock is approved in or taken out.
--
-- With the shop's setting on (pin_on, owner only, off by default), the app
-- asks the signed-in owner or manager for their own PIN before:
--   * writing stock off, and taking stock out by hand: always;
--   * approving a delivery (036): when fewer are good than delivered, or the
--     delivery is worth pin_over kip or more (null: only for a shortage).
-- It proves the person at the screen is the account holder: on a shared till
-- phone a cashier can no longer approve or write off under a manager's name.
--
-- user_pins holds each person's PIN as a salted PBKDF2-SHA-256 hash, never the
-- PIN; the app checks it on the device, so it works offline. Everyone reads
-- and changes only their own row; the app asks for the account password
-- before saving a new PIN. An owner may clear (reset) the PIN of a member of
-- their shop with reset_pin(); that person then sets a new one.
-- The roles stay enforced by the database as before; the PIN is the app's check.

-- ---------- the setting ----------
alter table public.settings add column pin_on boolean not null default false;
alter table public.settings add column pin_over numeric check (pin_over is null or (pin_over >= 0 and pin_over < 1e12));
grant update (pin_on, pin_over) on public.settings to authenticated;

-- ---------- each person's PIN ----------
create table public.user_pins (
  user_id    uuid primary key references auth.users on delete cascade default auth.uid(),
  salt       text not null check (length(salt) between 16 and 64),
  hash       text not null check (length(hash) between 32 and 128),
  iterations int  not null check (iterations between 10000 and 10000000),
  updated_at timestamptz not null default now()
);
alter table public.user_pins enable row level security;
create policy user_pins_own on public.user_pins for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.user_pins from public, anon;
grant select, insert, update, delete on public.user_pins to authenticated;

-- ---------- the owner resets a member's PIN ----------
create function public.reset_pin(p_shop uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_owner(p_shop) then
    raise exception 'only the owner can reset a PIN' using errcode = '42501';
  end if;
  if not exists (select 1 from members where shop_id = p_shop and user_id = p_user) then
    raise exception 'not a member of this shop' using errcode = '42501';
  end if;
  delete from user_pins where user_id = p_user;
end $$;
revoke execute on function public.reset_pin(uuid, uuid) from public, anon;
grant execute on function public.reset_pin(uuid, uuid) to authenticated;
