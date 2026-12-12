-- 040: the app can call only the newest versions of the stock functions.
--
-- 031 (who it came from), 032 (places) and 033 (orders through a place) added
-- new versions of adjust_stock, receive_pack and receive_order_line beside
-- the old ones, and kept the old ones callable so phones still on the app
-- from before could carry on. That left a way round the newer rules: any
-- signed-in user could change stock through an old version directly, with no
-- place recorded.
--
-- The old versions are not dropped: the newer ones call them inside (each is
-- security definer, so it runs them as the owner), and approve_delivery (036)
-- calls the newest adjust_stock. They are only taken away from the app's
-- roles, as 028 and 030 did.
--
-- Run only once every device runs the app from PR #68 (4 Dec) or later: it
-- sends every argument, including p_party and p_location
-- (src/data/remote.js). Older work is refused and shows in Check with
-- Retry / Discard.

revoke execute on function
  public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric),       -- 027
  public.adjust_stock(uuid, numeric, text, date, text, timestamptz, boolean, text, text, numeric, text, numeric, numeric, text), -- 031
  public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric),                         -- 027
  public.receive_pack(uuid, numeric, date, text, timestamptz, boolean, numeric, text, numeric, numeric, text),                   -- 031
  public.receive_order_line(uuid, numeric, date, text, numeric, text, numeric, numeric, text, timestamptz, boolean)              -- 029
  from public, anon, authenticated;
