-- 042: errors from shop devices (December 2026).
--
-- When the app broke on a shop's phone, nobody found out. Now the app sends
-- each crash here (src/lib/errors.js), and Rapide admins see the list on the
-- Admin screen. Shop owners and staff never see it.
--
-- * client_errors      one row per error message per person per day, with a
--                      count of repeats. Nobody reads or writes it directly.
-- * report_error()     signed-in users only. Keeps the shop only if the user
--                      is a member of it. The same message within 24 hours
--                      adds to the count; at most 50 new rows per user per
--                      day, after that it is quietly ignored. Never raises:
--                      a failing report must not cause more errors. Rows
--                      older than 30 days are deleted as it runs.
-- * admin_errors()     Rapide admins only, like admin_payments (012).

create table public.client_errors (
  id       uuid primary key default gen_random_uuid(),
  at       timestamptz not null default now(),
  last_at  timestamptz not null default now(),
  times    int not null default 1,
  shop_id  uuid references public.shops on delete cascade,
  user_id  uuid references auth.users on delete cascade,
  version  text,
  screen   text,
  message  text not null,
  stack    text,
  browser  text
);
create index client_errors_user_recent on public.client_errors (user_id, last_at);
create index client_errors_last_at on public.client_errors (last_at);
alter table public.client_errors enable row level security;
revoke all on public.client_errors from public, anon, authenticated;
-- no policy: only the two functions below touch it

create function public.report_error(
  p_shop uuid, p_version text, p_screen text, p_message text, p_stack text, p_browser text)
returns void language plpgsql security definer set search_path = public as $$
declare
  me    uuid := auth.uid();
  v_msg text := left(btrim(coalesce(p_message, '')), 300);
  v_shop uuid := case when p_shop is not null and public.is_member(p_shop) then p_shop end;
begin
  if me is null or v_msg = '' then return; end if;
  delete from client_errors where last_at < now() - interval '30 days';
  update client_errors set times = times + 1, last_at = now()
   where user_id = me and message = v_msg and last_at > now() - interval '24 hours';
  if found then return; end if;
  if (select count(*) from client_errors where user_id = me and at > now() - interval '24 hours') >= 50 then
    return;
  end if;
  insert into client_errors (shop_id, user_id, version, screen, message, stack, browser)
  values (v_shop, me, left(p_version, 40), left(p_screen, 40), v_msg, left(p_stack, 2000), left(p_browser, 200));
end $$;

create function public.admin_errors(p_limit integer default 200)
returns table (
  id uuid, at timestamptz, last_at timestamptz, times int, shop_name text, user_email text,
  version text, screen text, message text, stack text, browser text
) language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'only a Rapide admin can see app errors'; end if;
  return query
    select e.id, e.at, e.last_at, e.times, s.name, u.email::text, e.version, e.screen, e.message, e.stack, e.browser
      from client_errors e
      left join shops s on s.id = e.shop_id
      left join auth.users u on u.id = e.user_id
     order by e.last_at desc
     limit least(greatest(coalesce(p_limit, 200), 1), 1000);
end $$;

revoke execute on function public.report_error(uuid, text, text, text, text, text), public.admin_errors(integer) from public, anon;
grant execute on function public.report_error(uuid, text, text, text, text, text), public.admin_errors(integer) to authenticated;
