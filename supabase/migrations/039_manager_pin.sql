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
-- only their own row, and nobody writes it directly: a PIN is set or changed
-- only through set_my_pin(), which checks the account password here in the
-- database (so someone holding a signed-in phone can't set a PIN of their
-- own, even by calling the database themselves). Five wrong passwords wait 15
-- minutes. An owner may clear (reset) the PIN of a member of their shop, and
-- sees when each member's PIN was set (shop_pins). The roles stay enforced by
-- the database as before; the PIN at the moment of use is the app's check.

-- crypt() for the password check; already there on Supabase.
create extension if not exists pgcrypto with schema extensions;

-- ---------- the setting ----------
alter table public.settings add column pin_on boolean not null default false;
alter table public.settings add column pin_over numeric check (pin_over is null or (pin_over >= 0 and pin_over < 1e12));
grant update (pin_on, pin_over) on public.settings to authenticated;

-- ---------- each person's PIN ----------
create table public.user_pins (
  user_id    uuid primary key references auth.users on delete cascade,
  salt       text not null check (length(salt) between 16 and 64),
  hash       text not null check (length(hash) between 32 and 128),
  iterations int  not null check (iterations between 10000 and 10000000),
  updated_at timestamptz not null default now()
);
alter table public.user_pins enable row level security;
create policy user_pins_own on public.user_pins for select using (user_id = auth.uid());
revoke all on public.user_pins from public, anon, authenticated;
grant select on public.user_pins to authenticated;

-- Wrong passwords given to set_my_pin, so it can't be used to guess one.
create table public.pin_password_tries (
  user_id      uuid primary key references auth.users on delete cascade,
  fails        int not null default 0,
  locked_until timestamptz
);
alter table public.pin_password_tries enable row level security;
revoke all on public.pin_password_tries from public, anon, authenticated;

-- ---------- set or change my PIN, with my account password ----------
-- Answers 'ok', 'wrong' (the password) or 'locked' (5 wrong ones: wait 15
-- minutes) rather than raising: an error would undo the count of wrong tries.
create function public.set_my_pin(p_password text, p_salt text, p_hash text, p_iterations int)
returns text language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  pw text;
  t  pin_password_tries;
begin
  if me is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  select * into t from pin_password_tries where user_id = me;
  if t.locked_until > now() then
    return 'locked';
  end if;
  select encrypted_password into pw from auth.users where id = me;
  if pw is null or p_password is null or extensions.crypt(p_password, pw) <> pw then
    insert into pin_password_tries (user_id, fails) values (me, 1)
    on conflict (user_id) do update
      set fails = case when pin_password_tries.locked_until is not null then 1 else pin_password_tries.fails + 1 end,
          locked_until = null;
    update pin_password_tries set fails = 0, locked_until = now() + interval '15 minutes'
    where user_id = me and fails >= 5;
    return case when found then 'locked' else 'wrong' end;
  end if;
  delete from pin_password_tries where user_id = me;
  insert into user_pins (user_id, salt, hash, iterations, updated_at)
  values (me, p_salt, p_hash, p_iterations, now())
  on conflict (user_id) do update
    set salt = excluded.salt, hash = excluded.hash, iterations = excluded.iterations, updated_at = now();
  return 'ok';
end $$;
revoke execute on function public.set_my_pin(text, text, text, int) from public, anon;
grant execute on function public.set_my_pin(text, text, text, int) to authenticated;

-- ---------- the owner: when each member's PIN was set ----------
create function public.shop_pins(p_shop uuid)
returns table (user_id uuid, set_at timestamptz) language plpgsql security definer set search_path = public as $$
begin
  if not is_owner(p_shop) then
    raise exception 'only the owner can see PINs' using errcode = '42501';
  end if;
  return query
    select p.user_id, p.updated_at from user_pins p join members m on m.user_id = p.user_id and m.shop_id = p_shop;
end $$;
revoke execute on function public.shop_pins(uuid) from public, anon;
grant execute on function public.shop_pins(uuid) to authenticated;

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
