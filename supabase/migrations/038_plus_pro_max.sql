-- 038: the plans become Plus, Pro and Max.
--
--          ₭ / month   devices (tills)   products   staff   product photos
--   plus     350,000         1              2,000       3          500
--   pro      450,000         4             10,000      10        3,000
--   max      500,000        10             25,000      30       10,000
--
-- small and mini (011/023) can no longer be bought (active = false), so
-- request_payment refuses them. They stay in the table: old payments point at
-- them, and a request already waiting at the old price can still be approved
-- (approve_payment reads the plan by code, active or not). A shop already paid
-- keeps its numbers until its paid time ends; renewing means picking a new plan.
-- The trial is unchanged (the shops column defaults: 2 tills, 2,000 / 3 / 500).
-- The app shows each plan's name from i18n bill.plan.<code>.

insert into public.plans (code, price_kip, max_tills, max_items, max_staff, max_photos, sort) values
  ('plus', 350000,  1,  2000,  3,   500, 1),
  ('pro',  450000,  4, 10000, 10,  3000, 2),
  ('max',  500000, 10, 25000, 30, 10000, 3);

update public.plans set active = false where code in ('small', 'mini');
