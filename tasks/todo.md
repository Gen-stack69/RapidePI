# QA #7: orders with several products (branch `qa7-order-lines`)

Owner's choices (1 Dec 2026):
- in and out orders both get several lines;
- what hasn't come keeps waiting until it arrives or the order is closed;
- an order prints or exports as a signed form;
- the cost is optional when ordering (it starts from the last cost) and confirmed on arrival.

## Plan
- [x] Migration `029_order_lines.sql`:
  - `order_lines` table, with every existing order moved into one line each;
  - `create_order`, `receive_order_line` (all or part of a line, cost averaged over what came, batch set in the same step, safe against a double tap), `close_order` and `delete_order` (only while nothing was received);
  - auto reorder fills one open auto order;
  - `sync_changes` also sends the lines;
  - bridge triggers keep the app from before 029 working.
- [x] App data:
  - `remote.js`, `local.js` (demo, which also converts old demo orders), `apply.js` (auto reorder), `delta.js`, `state.js` and `store.js`;
  - the old `addOrder` and `completeOrder` are removed.
- [x] Orders screen:
  - build an order by scanning, picking or typing products, with qty and cost (owner, inbound) in kip, baht, dollars or yuan;
  - the list shows status (Pending / Partly received / Partly sent / Done / Closed);
  - opening an order shows each product: ordered, received, "N still to come", and Receive / Send;
  - order buttons: Close order, Print / PDF / Excel, Delete.
- [x] Exports: the Orders report and CSV have one row per line, `orderReport` makes the signed purchase / delivery order, and the ZIP backup includes `order_lines`.
- [x] English and Lao text, with the unused old keys removed.
- [x] Tests: 26 database checks and 3 unit checks.
- [x] Docs: PROJECT.md, README.md and CLAUDE.md updated to 029.

## Review
- **Tests:** `npm test` (i18n, unit, database) and `npm run build` pass.
- **Demo check, in a browser:**
  - built a 5-product order by barcode, list pick and name, and a second scan added to the same line;
  - received 30 of 50 with expiry, batch and cost: stock 30, a dated batch, "20 still to come", status "Partly received";
  - received the rest: Done;
  - closed an order early: no more receiving, and delete refused once something was received;
  - an outbound order shipped in parts, and shipping too much was refused;
  - auto reorder put 2 low products on one order, with no duplicate;
  - the printed form is correct in English and Lao.
  - Checked at PC width and at phone width (390px) in Lao.
- **Bug found and fixed in the demo:** after a scan the scan box keeps the focus, and the screen didn't redraw while a box had focus, so new lines didn't show. The builder now forces its redraw.

## Still to do
- **Owner:** run 029 on the live database (Claude pastes it), before the app update is merged.
- **Later migration 030**, once both devices run the new app: revoke the old `complete_order` and the old insert/delete grants on `orders`, and drop the two bridge triggers.
## Orders offline (added after the first review)
- [x] Making, receiving and closing an order go through the offline queue (`order`, `recv` and `close` in `remote.js` `SEND`), shown at once by the shared rules in `apply.js`, which the demo uses too.
- [x] 029: the device makes the order and line ids; the same order sent twice is made once; the device's time is kept; offline receiving is never refused (a shipment short of stock goes out flagged, and a line of an order closed meanwhile is still recorded); closing twice is harmless.
- [x] An order not sent yet shows "waiting" and has no 🗑; the Check list names queued order work.
- [x] Tests: 6 more database checks (one proves the app's queued calls name exactly the functions' arguments) and 1 unit check.
- Deleting an order stays online only.
