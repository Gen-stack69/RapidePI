# Code review — December 2026 (branch `code-review`)

Three rounds: review → fix → check in Chrome (landing, app, worker mode, cashier).
Tests (`npm test`) and builds pass after every round. No viruses, no leaked keys,
no way found for one shop to see another shop's data.

## Fixed

### Round 1
- Till: weighed goods (1.1 kg × ₭1,500) came to 1650.0000000000002, so exact cash was refused. Money now matches the database exactly (`exact()` in `src/data/apply.js`). Test added.
- Offline: a busy server (deadlock, 502/503) put a sale on the "couldn't send" list; now it waits and resends.
- Offline: if the network dropped while a shop opened, live updates never started; now they always do, and the first connection catches up.
- Camera stayed on if the screen was left while the permission prompt was open.
- Demo: a refused stock-out emptied a shelf spot first.
- Worker: picking another shelf mid-count now asks to finish the count (as scanning does). Code box labelled.
- Cashier: no Expiry link they can't open.
- Landing: canonical address; the theme button's tooltip follows the language.
- Lao text: "browser" written in Lao.
- Removed unused code (`A.top`, `pin.forget`, two store exports), an inline `onfocus`, and a scanner catch that hid errors.
- `npm audit fix` (vite, cross-spawn, terser). `.gitattributes` keeps CRLF on every computer.

### Round 2 (needs migration 041 run in Supabase)
- Lowering a quantity in Edit product skipped the reason and the manager PIN. Now it asks for both (boxes show only when the quantity goes down) and goes through Remove stock's path. 041 closes `set_stock`.
- A manager could not approve a delivery the owner scanned with a cost. Now they can; a non-owner's cost is dropped.
- An "offline" sale could set any price (₭1). 041 keeps old prices (`price_history`); an offline price must be one the product had now or in the last 30 days.
- An invite link silently moved a signed-in person into another shop. Now it asks first.
- Till: blocked batches no longer count as sellable for the Charge check. Receipt lists a product's batches once. Photo memory freed after reading. Stale comments fixed.
- Follow-up check found 041 would have blocked deleting a product with a pack; fixed and tested before 041 ran.

### Round 3
- Backups: a run cut short (full disk) could later make the clean-up delete good backups. Now written as `.part` and renamed when complete.
- Import: Excel date numbers were read 7 hours late; cancelled Loyverse receipts (status column) were imported as sales.
- Sign-in: an expired email link now says so.
- Admin screen no longer shows "Loading…" under an error. Backup comment corrected (newest copy of each year is kept).

## Left for the owner to decide
- **Worker mode is a manager account**: a worker can leave worker mode and use the full manager app; sharing a worker invite again gives a manager link. A real worker role needs a database change.
- **Manager PIN is checked in the app only** (by design in 039). Turn on "Secure password change" in Supabase Auth settings so a phone holder can't change the password and then the PIN.
- **Payment screenshots** can be opened by every member, not just the owner (012).
- **Unlimited free trials**: anyone can create shop after shop.
- **Backups don't include product photos or payment screenshots** (storage files).
- **Imported numbers written the Lao way** (`12.000`, `1,5`) are read wrongly.
- **No Content-Security-Policy header** on the sites (extra protection if a bug ever let a script in).
- Smaller: stock count compares with stock at apply time, not count time; queue order uses the phone clock; storage on the phone is never trimmed; landing page has no menu on phones; demo-data and pre-v6 copy fallbacks still in code.
