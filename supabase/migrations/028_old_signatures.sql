-- 028: the app can call only the newest version of each stock function.
--
-- 025 to 027 added new versions of adjust_stock, void_sale, void_sale_by_client,
-- write_off_expiry, receive_pack and complete_order beside the old ones, and
-- kept the old ones callable "for now" (025, point 1) so phones still running
-- the app from before could carry on. That left a way round 025: any signed-in
-- user could remove stock, void a sale or write stock off without a reason by
-- calling an old version directly.
--
-- The old versions are not dropped: the new ones call them (each is security
-- definer, so it runs them as the owner). They are only taken away from the
-- app's roles. write_off_lot (002), which the app no longer uses and which
-- takes stock out with no reason, goes the same way.
--
-- Run only once every device runs the app that sends every argument
-- (src/data/remote.js, SEND) and has nothing old waiting to send: older work
-- is refused and shows in Check with Retry / Discard.

revoke execute on function
  public.adjust_stock(uuid, numeric, text, date),                                       -- 002
  public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean),           -- 003
  public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text), -- 025
  public.void_sale(uuid),                                                               -- 002
  public.void_sale_by_client(uuid, text, timestamptz),                                  -- 003
  public.write_off_expiry(uuid, date, numeric, text, text, timestamptz),                -- 003
  public.write_off_lot(uuid, text),                                                     -- 002
  public.receive_pack(uuid, numeric, date, text, timestamptz, boolean),                 -- 010
  public.complete_order(uuid, date)                                                     -- 013
  from public, anon, authenticated;
