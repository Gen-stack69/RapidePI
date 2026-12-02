-- 030: the old one-product way of making and completing orders is closed.
--
-- 029 brought orders with several lines and kept the old way working "for now",
-- so a phone still on the app from before could carry on: the 027
-- complete_order, the direct insert and delete grants on orders (001), and two
-- bridge triggers that gave an old-style order its line. That left a way round
-- the new rules: any signed-in user could make an order or complete one
-- without going through create_order / receive_order_line.
--
-- complete_order is not dropped, only taken away from the app's roles (as 028
-- does). The bridges served only the old way, so they go. orders.item_id and
-- qty stay: orders from before keep them, and nothing reads them now.
--
-- Run only once every device runs the app from PR #59 (QA #7): it makes,
-- receives, closes and deletes orders only through the 029 functions.

revoke execute on function
  public.complete_order(uuid, date, numeric, text, numeric, numeric)  -- 027
  from public, anon, authenticated;

-- Orders are made with create_order and deleted with delete_order (both
-- security definer), never directly.
revoke insert, delete on public.orders from authenticated;
drop policy orders_insert on public.orders;
drop policy orders_delete on public.orders;

drop trigger orders_bridge_insert on public.orders;
drop trigger orders_bridge_done on public.orders;
drop function public.order_bridge_insert();
drop function public.order_bridge_done();
