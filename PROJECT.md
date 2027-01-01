# RAPIDÉ POS-IMS: project summary

_Last updated: 2026-12-04_

RAPIDÉ POS-IMS (point of sale and inventory management system), made by Rapide, is a stock and till app for **businesses in Laos**. It tracks products and stock, scans barcodes to receive, ship and count goods, manages orders with several products, gets low-stock alerts and auto-reorders, sells at a till, and exports reports (PDF, Excel, CSV, ZIP backup).

- **Direction (since 2 Dec 2026): inventory first.** The Lao till market is crowded (Loyverse, SabaiPOS, 4B and others) and few apps manage stock well, so RapidePI now aims at **warehouses and distributors**, while any business is welcome. It should work **beside whatever till a business already uses**, not replace it. The till stays as it is: no new till features unless a paying customer asks. The full warehouse plan this direction draws on is kept outside this repo, because the repo is public. The build order is in section 10.
- **Goal:** first paying customers. The original 7-week plan (section 9) aimed for 10 paying shops by mid-December. The building is ahead of that plan; the selling is behind.
- **Team:** owner + 1–2 helpers.
- **Status (4 Dec 2026):** `master` has everything up to PR #63, and the live database is at migration **031**. The app, the cashier site and the landing page are online (section 2) on a real Supabase project (Singapore), and `npm test` runs **462 checks**, all passing. Stock count mode, orders with several products and supplier names on movements were added this week. **Nobody pays yet, and no business uses the app day to day.** The local demo mode (no server, data in the browser) still works and is what the GitHub Pages demo runs.

---

## 1. Where it came from

The project started as a single `index.html` file (kept outside this repo, with a backup copy). It worked but couldn't be sold:

| Problem in the original | What we did |
|---|---|
| Fake "PRO" badge, fake user, fake 6% progress bar | Removed |
| Product names/data inserted into HTML unescaped (XSS risk) | Escaping everywhere; event delegation via `data-act` instead of inline `onclick` |
| Sync via a **publicly writable Firestore document** | Removed in the new app; the old file now scopes it and shows a warning |
| Sync via an ad-hoc WebSocket tunnel that **sent the whole database** and overwrote data | Removed in the new app; the old file now merges instead of overwrites and reconnects with backoff |
| CSV import relied on column position | Header-based import |
| All data in one browser, no accounts, no shop separation | New app: accounts + per-shop isolation (Supabase), or local demo mode |

The old file was patched for safety, but **all new work happens in this project**.

---

## 2. How to run it

Needs Node.js. First time: `npm install`.

| Command | What it does | Open |
|---|---|---|
| `npm run dev` | Dev server on this PC | http://localhost:5173 |
| `npm run build` | Production build into `dist/` | — |
| `npm run preview` | Serve the production build locally | — |
| `npm run test:db` | Tests the database schema in an in-memory Postgres | — |
| `npm run check-i18n` | Checks the Lao and English text are complete and in step | — |
| `npm run test:unit` | Tests front-end logic with no browser needed (paging, backup retention, expiry reading, the offline queue) | — |
| `npm test` | Runs all three checks, the same as CI | — |
| `npm run dev:landing` / `build:landing` | The landing page, on its own | — |
| `npm run dev:lan` | Dev server reachable from a phone on the same Wi-Fi (HTTPS, for the camera) | https://&lt;PC address&gt;:5443 |
| `npm run backup` / `backup:verify` | Back up the live database, then prove the backup restores | — |

**Online sites.** Cloudflare builds and deploys all three from GitHub on every push to `master` (see the `wrangler*.jsonc` files). They are Workers, not Pages, because Lao Telecom blocks every `*.pages.dev` address.

| Site | Address | Built from |
|---|---|---|
| The app (owners and managers) | https://app.rapideims.com/ | `wrangler.jsonc`, `npm run build` |
| Cashier site | https://cashier.rapideims.com/ | `wrangler.cashier.jsonc`, same build with `VITE_APP_MODE=cashier` |
| Landing page (Lao + English, sign-up links) | https://rapideims.com/ (and www) | `wrangler.landing.jsonc`, `npm run build:landing` |

The domain `rapideims.com` is registered at Z.com with its DNS on Cloudflare; each Worker attaches its address itself (`routes` in its config). The old `*.rapidewms.workers.dev` addresses stay on (`workers_dev`): an installed app and its unsent offline sales belong to the address it was installed from.

The Supabase keys for these are build variables in the Cloudflare dashboard, never in this repository (it is public).

**Demo with no server:** `.github/workflows/pages.yml` runs the tests and publishes a demo-mode build to GitHub Pages on every push to `master`. Each person's data stays in their own browser, so teammates **don't see each other's stock**.

---

## 3. Two modes

The app picks its backend automatically in `src/data/store.js`:

| | Local demo mode (GitHub Pages demo, `.env` without keys) | Supabase mode (the rapideims.com sites) |
|---|---|---|
| Turned on when | `.env` has no Supabase keys | `.env` has `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` |
| Accounts | None, straight into the app | Email + password sign up / sign in, with password reset by email |
| Data stored in | This browser's `localStorage` (`rapidewms.local`) | Postgres in the cloud |
| Shared between devices | No (only between tabs of the same browser) | Yes, with live updates |
| Rules (no negative stock, unique SKU, etc.) | Same rules, enforced in `src/data/local.js` | Enforced in the database |

### Switching to Supabase

1. Create a free project at https://supabase.com (Singapore region is closest to Laos).
2. Open **SQL Editor** and run every file in `supabase/migrations/` in number order (`001_schema.sql` up to the highest number). An existing project runs only the files it doesn't have yet; until it does, newer features fail with errors like "column does not exist" or "function does not exist". Never change a file that has already been run: add a new numbered file instead.
3. In **Project Settings → API**, copy the Project URL and the `anon` key.
4. Copy `.env.example` to `.env` and paste both values in.
5. Restart `npm run dev`.

---

## 4. Features

| Screen | What it does |
|---|---|
| **Dashboard** | Money shown in ₭, ฿, $ or ¥ (the shop's exchange rates, or today's internet rate where none is set). Stock value, units, today's sales, products expiring within 30 days, recent in/out movement chart, low-stock banner. **Recent activity** shows who did each line (“by noy”, or “by you”; the name before the @, and only people this device knows: the owner's device has the staff list) |
| **Till (₭)** | Scan (camera or USB scanner), type a code, or search by name to add products. Change quantities; wholesale price applies automatically from its minimum quantity. Discount, cash or bank transfer, quick cash buttons and change due. **QR payment:** with Transfer / QR picked, the till shows the shop's bank QR with the total filled in, for the customer to scan with BCEL One, LDB, JDB or any LAO QR app (also full-screen to turn towards them); the cashier taps Charge once they see the payment. Charge is refused if stock is short. Receipt on screen and printable on a **58 mm or 80 mm** receipt printer, picked under the receipt and remembered per device (it prints 48 / 72 mm wide, the area those printers can print), sequential receipt numbers, today's sales list, owner-only void that restores stock. **Packs:** scanning a carton's barcode adds the carton at its own price and takes size × units from stock. **Expiring price:** a product with a cheaper soon-to-expire batch gets a one-tap switch to sell from that batch. Receipts show the VAT included |
| **Expiry (⏳)** | Every dated batch, soonest first: expired, then within 1 week / 1 month / 2 months (the owner picks how early to be warned), later. Once a day the open app can raise a phone/PC notification. The owner can set a lower price for one batch (₭ Price). Write off an expired batch in one tap. Lists consumables that have stock with no date yet. The nav shows a badge when something has expired |
| **Inventory** | Add, edit and delete products; search; filter by consumable / non-consumable / expiring / expired / selling below cost; sort by name, SKU, expiry, newest, lowest stock or furthest below minimum; +/− stock buttons. Product fields: SKU, name, category, **unit** (can, bottle…), **packs** (📦: carton of 24 with its own barcode and price), **kind (consumable or non-consumable)**, barcode, quantity, **expiry date** (consumables), minimum, unit cost (typed in ₭, ฿, $ or ¥ and stored in ₭ at the shop's exchange rate; receiving stock at a new cost averages it with the stock already there, `026`), **sell price, wholesale price and the quantity wholesale starts at** (all in ₭). |
| **Orders** | Inbound and outbound orders with several products each (`029`). Each product line is received (or sent) all at once or in parts, showing "N still to come"; an order can be closed early, and printed or exported as a signed purchase / delivery order. Only an order with nothing received yet can be deleted. Making, receiving and closing an order work offline: kept on the device and sent when the internet is back |
| **Scanner** | Camera or USB/Bluetooth scanner. Every USB scan counts, even the same box twice in a row; the camera waits until the code has left its view for 0.7 s, because it sees one box many times a second. Receiving can record the batch no. and the delivery's unit cost in ₭, ฿, $ or ¥ (`027`: the movement keeps the currency, amount and rate). Modes: receive, ship, **count stock**, look up. Receiving and shipping can carry the **supplier or customer** (optional, kept for the next scans, names used before suggested; `031`), shown in the Movements report. Matches SKU (any case) or barcode, including GS1 codes (the expiry date in a GS1 DataMatrix or GS1-128 code is taken automatically). Receiving a consumable asks for its expiry date: type it (`1227`, `311227`, `31/12/2027`) or **📷 read it from a photo** of the package. **Boxes:** a carton's own barcode receives the carton (size × units). "Count as" picks *By barcode* (asks once per product, "single or which box?", when a box has no barcode or shares the single item's), *Single units* or *Boxes*. Unknown code → "📦 It's a box of a product" (link it to an existing product, so it never becomes a second product) or "Add as new product". A box may be linked **without knowing how many are inside**: those boxes wait, out of stock, under "Boxes waiting to be counted" on the dashboard until someone opens one and enters the count. **Count stock** (stocktake; not for cashiers): each scan adds to that product's count (1, or the box size) on a list kept on the device (`src/lib/count.js`, per shop) until applied or cleared; numbers can be typed over. Scanning the product's own barcode of a product with boxes asks "single or which box?" on every scan (last answer picked; a box's own barcode never asks), since one shelf holds loose units and boxes. The app's own number stays hidden while counting (a blind count). **Review** shows in the app / counted / difference; **Apply count** sends each difference as one stock change with reason "Count correction" through the offline queue (a difference, not "set to", so sales on other tills meanwhile still count). Only the products counted change, so a shop can count one shelf at a time. The dashboard's "below zero – Count" button opens it for that product. Limit: missing stock comes off the batch that expires soonest; extra stock is added without a date (no counting per batch yet). **Place** box (`032`, shown once the shop has a place besides its first site): the shelf spot or site stock goes into (Receive) or comes from (Ship out), kept for the next scans; scanning a place's own code sets it, and in Look up shows what it holds |
| **Places** (`032`) | Shop & backup → Places: **sites** (every shop has "Main"; add a warehouse or branch) and **shelf spots** inside them (codes such as `A-01-03`, unique per shop, any case). Each place holds a number of each product (`item_places`); the rest of a product is **Not placed**, so a shop starts with nothing to count. Receiving into a place adds to it, up to the stock there is; shipping out of a named place takes from it first. Any other stock going down (sales, voids, write-offs, counts, offline sales, older apps) leaves Not placed first, then the fullest place (`trim_places`, a trigger on `items.qty`), so the places never add up to more than the stock. A movement keeps the place named (`movements.location_id`). Inventory shows "📍 A-01-03: 40 · Not placed: 60" and searches by place code. A place that still holds stock can't be retired. Owners and managers only. **Moving** (`033`): Inventory's **⇄ Move** moves some of a product between places, or to and from Not placed; the total doesn't change, so it writes no movement, and each move is kept in `transfers` (who, when, from, to). Works offline; never more than the place holds. **Orders** received or shipped through a place (Place select on the receive / ship form). **Counting one place:** Count stock with a place in the Place box counts that shelf only, on its own list; the review compares with what the shelf holds; extra found is moved in from Not placed first and only the rest is new stock; less found is a loss from that shelf. **Report:** "Stock by place" (each place, Not placed, and the last 30 days' moves) |
| **Reports & export** | Inventory, sales, expiry, orders, movements and (once a shop has places) stock by place (`LOC-` document no.) as PDF, print, Excel or CSV. Movements shows the reason, the supplier or customer, the place, who did it, and a delivery's cost currency and rate. The ZIP backup also keeps places, stock per place and the moves. Sales shows the **cashier** of each sale (`sales.cashier`, saved since `002`) and who voided it. Currency converter (live rates) |
| **Automation** | Low-stock alerts; auto-reorder adds (minimum × 2 − stock) to the shop’s one open auto order when stock drops below minimum and the product is not already waiting on an inbound order |
| **Settings** (7 Dec) | How the shop works, in one place (`src/views/settings.js`); the owner changes them, a manager sees them greyed out, cashiers have no Settings page. **Selling:** VAT rate (included in prices, default 10%, 0 = none), "allow selling expired stock" (off by default, `025`), shop bank QR for payments (owner only). **Stock:** check deliveries before stock (`036`), how many days before expiry counts as "expiring soon". **Alerts and automation:** low-stock alert, auto-reorder. **Exchange rates** (kip per baht, dollar and yuan, typed by the owner; left empty, today's internet rate is used; `027`). **This device:** language, light / dark, receipt paper 58 / 80 mm, expiry notifications. |
| **Shop & backup** | Plan and trial status, subscription payments, other shops, places, staff and tills, full ZIP backup, **import from a file** (CSV or Excel: products with stock, or past sales; the columns are guessed from Loyverse's and our own headers and can be corrected on a matching screen, with a preview before anything is saved), erase all data (owner only, must type ERASE) |

**Added since the end of October:**
- **Product photos** (`014`), shown in the stock list and the till search. Stored in a private Supabase Storage bucket.
- **Batch / production numbers** on every delivery, with or without an expiry date (`016`–`020`). Inventory rolls down a product's batches; receipts show the batch sold, so a recall can be traced to sales. "Change date" corrects a batch's expiry (`015`), and receiving an inbound order can carry its expiry date (`013`).
- **Blocked batches** (`034`): a batch can be blocked (Damaged, Recalled, On hold, Other with a note) from its line in Inventory or Expiry dates, or with **⛔ Block a batch** (type or scan the batch no. from a recall notice: every batch with that number, across products, is offered ticked). A blocked batch stays in stock but is never sold, shipped out or sent on an order: `stock_move` takes it last and refuses it unless the change already happened offline (the sale is flagged `blocked`) or is a removal with a reason (write-off, count). The "sell expired" setting doesn't unlock it. Unblock, or write it off (a no-date batch by its id, `write_off_batch`). Home shows "⛔ N blocked batches", Expiry dates lists them first, the Expiry report marks them. Owners and managers only. Stock received later with the same date joins the blocked batch (one batch per product and date).
- **Stock movement report by kind** (no database step): one file, one table per kind, each with its own totals: Stock received, Received after checking (approved), Customer returns put back, Cancelled sales put back, Sold at the till, Shipped out, Written off, Stock count corrections, Other, then Deliveries checked (approved / turned away / still waiting) and a summary of units per kind. The kind comes from `kinds(s)` in `src/lib/report.js` (note, reason, sale; an approval is matched to its delivery check). The CSV keeps one list and appends Kind, Expiry, Batch, Receipt, with delivery checks as rows. The Export page has **From / To** dates (`src/lib/range.js`, kept on the device) for Sales, Movements, Orders and Staff activity; the ZIP backup is never narrowed.
- **Reports for any dates** (8 Dec): the device keeps 30 days, but From / To may reach back further, up to 366 days per export (`MAX_DAYS`). When From is older than the device's 30 days, the export downloads just those dates (`store.history`: movements, sales and lines, returns, moves, delivery checks, sales voided in the dates, and the sales that refunds point at), builds the report and keeps nothing. Internet needed for that; more than 50,000 rows in one list stops with "pick fewer days". The demo reads its own full history.
- **Staff activity report** (`037` for names): who did what, per person and per day, from the records the app already keeps: receipts and kip sold (`sales.cashier`), voids (`voided_by`), customer returns, stock received / shipped out / written off / count corrections / other, deliveries scanned for checking and checked (036), moves between places. Each action counts at its own time; stock that came back with a void, a return or an approval is not counted twice. Tables: Selling by person, Stock work by person, By day (actions, first and last time). Counts actions, not hours (said on the report). Owners and managers (Reports is not for cashiers). Names: `staff_names(p_shop)` (037) gives the owner and managers everyone who is or was in the shop, so every report shows names, with "(left)" for someone who left.
- **Check deliveries before stock** (`036`): a shop setting (Settings, off by default). With it on, Scanner → Receive (to check) puts goods on a **Waiting to check** list instead of into stock. The list is the second tab of **Expiry & waiting** (the Expiry dates page; the tabs show while the setting is on or something still waits), so a big delivery never makes the scanner long: the Scanner shows one line "N deliveries waiting → open the list" (`deliveries_waiting`, `hold_delivery`); cashiers may scan goods onto it too (their entries keep no cost or place). An owner or manager taps **Check** and types how many are good: those go into stock as a scan-in (`approve_delivery` calls 032's `adjust_stock` with the entry's date, cost, supplier and place, then `set_lot_batch`); the rest are turned away with a reason (damaged, wrong item, expired, other) and never enter stock. Home shows "N deliveries waiting to be checked", Inventory "+N waiting to check". Boxes with no count yet still go through `receive_pack`. Works offline (queued as `hold` / `approve`).
- **Customer returns** (`035`): at the till, **↩ Return** (find the receipt by its number, typed loosely: `a42` finds A-0042) or **↩** on a receipt in today's list. Owners and managers only, up to 7 days after the sale, always from a real receipt; an exchange is a return, then a new sale. Type how many of each product come back and untick **Back on the shelf** for anything damaged. The refund is worked out from what was really paid (the product's lines less its share of the receipt's discount, whole kip; the last units get what is left, so a product's refunds add up), in cash or by transfer, with a reason (changed mind, wrong item, damaged, expired, other). Restocked units go back into the batch they left from (a `return` movement with no `sale_id`, so 019/020's void trigger doesn't put the sale's other batches back); units not restocked change no stock. Never more than the sale had, less earlier returns. Kept in `returns` (one row per product and batch back). A sale with a return can't be voided. The receipt lists each return and "Paid after returns"; today's line at the till and Home's sales tile take refunds off; the Sales report lists returns, with Refunds and Sales after refunds in its summary; the Sales export gains Returned / Refund (LAK) columns. Works offline (queued as `return`).
- **Cashier site and Cashier role** (`021`). Members are Owner, Manager (the old "staff") and Cashier. The cashier site has the till, products and stock to look at, and the scanner to look up; the database enforces what a cashier may do. Owners invite a cashier with a link to the cashier site.
- **Plan limits** (`023`): products, staff and product photos per plan, besides tills (table in section 7).
- **Several shops per account**: create another shop and switch between them in Shop & backup.
- **Smaller downloads** (`022`): a device keeps its copy of the shop and downloads only what changed, instead of the whole shop on every change.
- **Payment proof** (`012`): "I've paid" comes with a screenshot of the transfer.
- **Light and dark mode**, in the app and the landing page.
- Excel, PDF and print exports laid out as signed warehouse forms; the sale in progress survives a reload; a new app version takes over right away.
- Removed: the on-device AI "identify product" (it crashed iPhone Safari).
- **Customers removed from the screens** (#48, 26 Nov): no Customers page, no customer box at the till, no customer import or report. The `customers` table and its data stay in the database. On hold (QA #9) until the owner says otherwise.

**Added 28 Nov – 3 Dec:**
- **QA fixes** (#52–#54, `025`): a reason for every removal, void and write-off; no expired stock at the till unless the owner allows it; one barcode per product; a warning when selling below cost; exports with real dates and times; an import summary with a download of the rejected rows.
- **Average cost** (`026`) and **costs in baht, dollars or yuan** at the shop's own exchange rates (`027`).
- **Only the newest server functions can be called** (`028`, `030`): the app's fallbacks to older versions were removed.
- **Orders with several products** (`029`), received in parts, closed early, printed as signed forms, and made offline.
- **Receipts on 58 or 80 mm paper** (#61), **every USB scan counts** (#60), **supplier / customer on movements** (`031`).
- **Count stock** (#63), described under Scanner. A plain-words PDF guide for staff is kept outside the repo.

**Language:** the whole interface is in **Lao and English**. A Lao-language browser gets Lao automatically; the header button and the setting in Settings (a cashier: Account) switch it instantly, and the choice is remembered. Prices show as whole kip (₭12,000, not ₭12,000.00). CSV and Excel column headers stay English so a shop can re-import its own file; PDF and print follow the app language.

**Business rules:**
- Stock can never go below zero ("Not enough stock: SKU has N").
- SKUs are unique per shop, ignoring case.
- Every stock change is logged as a movement.
- 14-day free trial; after it expires the shop is **read-only** (view and export still work, data is never deleted).
- Owner vs Manager vs Cashier: only owners can delete products/orders, change prices or settings, or erase data; cashiers can sell and look, but not change prices or set quantities.

---

## 5. Barcode scanning: what's tested

The camera uses the browser's own barcode reader where there is one (Android Chrome), otherwise zxing-cpp compiled to WebAssembly, bundled so it works offline. A green box is drawn over each code as it is read, with a beep and a vibration. zxing reads straight, sideways and upside-down codes; for diagonal ones each empty frame is tried again turned 45°.

| Check (headless Chrome, zxing engine, 2026-11-07) | Result |
|---|---|
| USB/Bluetooth scanner (types the code + Enter) | Works: receive, ship, look up, not-enough-stock refusal, unknown-code prompt all verified |
| EAN-13 on a cardboard background, every 15° from 0° to 345°, clean and with sensor noise | **48/48 read**; the box lands within 1 px of the barcode |
| Blur 1.5 px at 200°; 2 px bars at 20° | Read |
| Live camera (Chrome fake webcam) on the till and scanner screens | Starts at 1280×720 with the overlay, stops on the button, released when leaving the screen |
| Live camera on a real phone | **Not recorded here yet.** Test on a cheap Android and an iPhone and add the result |

Formats: EAN-13/8, UPC-A/E, Code 128, Code 39, ITF, QR, DataMatrix. Laptop webcams often can't focus on thin 1D barcodes; phones work better.

**Reading an expiry date from a photo** uses Tesseract (≈6 MB once, then offline). Rendered package labels tested: `EXP 31/12/2027` with an `MFG` date beside it (the MFG date is ignored), `Best before: 15 MAR 2027`, Thai `หมดอายุ 05/09/70` (Buddhist year → 2027), a sideways photo, and a Courier-font `EXP 12.08.27`: **5/5 correct, ~1.3 s each**.

Then whole-package phone photos (3000×4000, 2026-11-07): a small date, real **inkjet dot-matrix** print (one line, and MFG + EXP on two lines), blur, faint grey ink, white print on a dark band, a 12° tilt, `BB 31DEC27`, two unlabelled dates, and month-only `EXP 12/2027`: **11/11 correct, 0.3–2.8 s**; dot-matrix close-ups also read. The first version failed the dot-matrix and tilted photos. It now also tries the photo with the dots blurred together at several strengths and resolutions, and tilted ±10°. Real crinkled or curved packaging will do worse, so the date is shown for the person to confirm, never saved alone.

---

## 6. Code layout

```
index.html                 App shell (header, nav, main, dialog, toast)
vite.config.js             Vite + PWA settings
vite.landing.config.js     Landing page build (landing/ → dist-landing/)
landing/                   Landing page (HTML, CSS, JS)
wrangler*.jsonc            Cloudflare Workers: app, cashier site, landing page
.github/workflows/pages.yml  Tests, then publishes the demo-mode build to GitHub Pages
src/main.js                Startup, routing (#dash, #inv…), render, all button actions
src/auth.js                Sign in / sign up / name-your-shop screens
src/scanner.js             Camera (html5-qrcode) + scan handling
src/styles.css
src/data/state.js          In-memory app state + change events
src/data/store.js          Chooses remote or local backend (same functions)
src/data/remote.js         Supabase: queries, RPC calls, realtime refresh
src/data/local.js          Local demo backend (localStorage), same rules as the SQL
src/data/queue.js, cache.js, apply.js  Offline: write queue, IndexedDB copy, applying changes locally
src/data/delta.js          Downloads only the rows changed since last time (022)
src/lib/util.js            Escaping, formatting, toast, form dialog, download
src/lib/csv.js             CSV parse/write, product import
src/lib/export.js          PDF / Excel / CSV / ZIP export (libraries load on demand)
src/views/*.js             One file per screen: dash, pos (till), cust, exp (expiry), inv, ord, scan, rep, auto, sys, admin (Rapide only)
src/lib/camera.js          Camera barcode reader + green AR box (native or zxing WebAssembly)
src/lib/expiry.js          Expiry-date reading: typed shortcuts, package text, GS1 codes
src/lib/ocr.js             Read an expiry date from a photo (Tesseract, loaded on demand)
src/lib/receipt.js         Receipt HTML and printing
src/i18n/{en,lo,index}.js  All interface text + the t() lookup
supabase/migrations/001_schema.sql   Tables, row-level security, stock functions
supabase/migrations/002_pos.sql      Product kind, expiry lots, sales, receipts, void, write-off
supabase/migrations/003…044          Later changes, one numbered file each (section 7)
scripts/test-db.mjs        Database tests (PGlite)
scripts/test-units.mjs     Front-end unit tests
scripts/check-i18n.mjs     Translation completeness + hardcoded-text check
scripts/backup.mjs, restore-check.mjs, schedule-backup.ps1  Backups and their daily Windows task
```

**Conventions:**
- Buttons use `data-act="name"`; inputs use `data-input="name"`. Handlers are in the `A` and `INPUT` maps in `src/main.js`.
- Always escape user data with `E()` before putting it into HTML.
- Stock only changes through `adjust`, `saveItem` or `receiveLine`, never by editing `qty` directly.
- **Never write interface text in a view.** Add a key to `src/i18n/en.js` and `lo.js` and call `t("key")`, or `tn("key", n)` when a count changes the wording. `npm run check-i18n` fails the build otherwise.
- Errors carry a key, not a sentence: `fail("err.stock", { sku, qty })` in `local.js`, mapped from Postgres messages in `remote.js` `friendly()`, and shown with `errText(e)`. This keeps messages translatable.

---

## 7. Database (Supabase)

**Tables** (every one has `shop_id`):
- `shops`: name, plan, plan_until.
- `members`: user ↔ shop, role owner / manager / cashier (021; "staff" became manager).
- `settings`: low_alert, auto_reorder, VAT rate, expiry warning days, exchange rates.
- `items`: qty ≥ 0, SKU unique per shop ignoring case; cost, prices, unit, photo.
- `lots` (002, 016–020): the dated and undated batches of a product, with batch no. and an optional lower price.
- `packs` (006, 010): boxes and cartons of a product, with their own barcode, size and price; `pack_receipts`: boxes received, including ones still waiting to be counted.
- `sales`, `sale_lines` (002): till sales and their lines; `tills` (003, 004): the devices allowed to sell, each with its own receipt letter.
- `orders`: the header of an order: type in/out, supplier or customer, status pending/done/closed, auto flag.
- `order_lines` (029): product, qty ordered, qty received so far, and the cost agreed when ordering.
- `movements`: the stock history, with who (`created_by`) and when, the reason, batch, supplier or customer (031) and cost currency (027); it keeps the SKU even after the product is deleted.
- `applied_ops` (003): ids of offline changes already applied, so a resend changes nothing.
- `invites` (005): one-time codes for joining a shop as staff.
- `customers` (007): kept, but no longer shown in the app (on hold).
- `plans`, `payments`, `billing`, `platform_admins` (011): plans and prices, shop payments, Rapide's bank QR, and Rapide admins.
- `deleted_rows` (022): what was deleted, so devices that download only changes also remove it.

**Security:**
- Row-level security: users only see shops they're members of.
- Clients can't write `qty` or order status directly; only the functions below can.
- Writes are blocked when `plan_until` has passed.

**Functions:**
- `create_shop`
- `adjust_stock`: locks the row, refuses negative stock (except offline sends, flagged for a recount), logs the movement with its reason and supplier/customer, auto-reorders. Stock count corrections use it with reason `count`.
- `set_stock`, `receive_pack`, `set_pack_size`
- `create_sale`, `void_sale`, `write_off_lot` / `write_off_expiry`, `set_lot_price`, `change_lot_expiry`
- `create_order`, `receive_order_line` (all or part of one line; the order is done when every line has all it ordered; `033` adds a place), `close_order`, `delete_order` (only while nothing was received).
- `save_location`, `retire_location` (032), `move_stock` (033: between places, the total stays).
- `sync_changes` (022): rows changed since a device's last download.
- `erase_shop_data`: owner only.

When a function gains arguments, a new version is added beside the old one, the app calls only the newest, and the old one is closed to the app in a later migration (028, 030). Still open to close: 027's `adjust_stock` (13 arguments) and `receive_pack` (10 arguments), replaced by 031's versions.

**Tests:** `npm run test:db` builds the database from every migration in an in-memory Postgres (PGlite) and checks shop isolation, stock rules, orders, automation, expiry batches, the till, offline sync, staff and cashier rights, billing and plan limits. CI runs it on every push.

**Backups:** the free plan includes none ("Free Plan does not include project backups"), so `npm run backup` takes its own: a gzipped NDJSON dump of every `public` table plus `auth.users` and `auth.identities`, read in one repeatable-read snapshot so stock and history can't disagree. Tables are discovered from the catalogue and written parents-first, so the POS tables will be included without editing the script. It needs no `pg_dump`, Docker or Supabase CLI, and connects through the session pooler because direct connections are IPv6-only on the free plan.

`npm run backup:verify` restores the newest file into a throwaway Postgres built from `supabase/migrations`, with every constraint enforced, then re-derives each product's stock from its movements. It rejects a truncated file, a file whose rows break a foreign key, and one whose stock no longer matches its history — all three are covered by tests. Backups are written outside the repository, and `*.ndjson.gz` is gitignored, because the repository is public.

**Billing** (011_billing.sql): the owner pays from Shop & backup → Subscription, to Rapide's bank QR with the amount and a reference filled in, and taps "I've paid". A Rapide admin approves it on the Admin screen and the shop is extended at once. Make an account an admin once, in the SQL Editor: `insert into platform_admins (user_id) select id from auth.users where email = 'you@example.com';`. Set Rapide's bank QR on the Admin screen.

The old **manual** way still works, run in the SQL Editor. `max_tills` is how many devices may sell, and it is what the plan is priced on: Plus 1, Pro 4, Max 10 (038); a trial gets 2.
```sql
update shops set plan = 'paid', plan_until = now() + interval '1 month', max_tills = 4 where name = 'Shop name';
```

**Till limit (`004_till_limit.sql`).** Only a device registered as a till can sell; the server refuses a sale from no till or a retired one, and refuses to register more tills than `max_tills`. A device past the limit still opens the shop to look at stock and reports, and the till screen says why it cannot sell. The owner retires a lost or replaced phone in Shop & backup to free its place; its letter is never reused, so receipt numbers can't repeat, and sales it made offline before it was retired are still accepted. A retired device doesn't take its place back by itself: someone has to tap “Use this device as a till” on it. Covered by 12 database checks.

**Packs, expiring price, VAT (`006_units_vat.sql`).** `packs` (owner-written; barcode unique per shop) and `items.unit` / `cost_currency` / `cost_orig`; `lots.price` set by `set_lot_price` (owner); `settings.vat_rate`, `expiry_days`, `rates`. `create_sale` keeps its arguments: a line may carry `pack_id` (qty in packs, stock moves qty × size, pack price) or `expiry` (that batch first via `stock_move`'s new `p_first`, at its price). Each sale stores `vat` and `vat_rate` (VAT = total × rate / (100 + rate)). `apply.js` mirrors all of it for offline and demo. Covered by 16 database checks.

**Customers and import (`007_customers_import.sql`).** `customers` (any member adds or edits, the owner deletes; phone unique per shop) and `sales.customer_id`. 006's `create_sale` is renamed `create_sale_core` (no longer callable) and wrapped by a `create_sale` with an 11th argument `p_customer`; a customer from another shop, or one deleted while the sale waited offline, is ignored and the sale still goes through. `customer_totals(shop)` gives visits and spending over all time (the app loads only 30 days of sales). `import_sales(shop, rows)` (owner, 500 per call) adds past sales as history: till `IMP`, flag `imported`, **no stock movement**, matched to products by SKU then name, customers found by phone then name or added, and the same receipt number twice is added once. One bad receipt stops the whole call. `erase_shop_data` also clears customers. Covered by 21 database checks.

**Hardening (`008_hardening.sql`, from a security review on 2026-11-15).** Two holes closed. (1) Postgres `numeric` accepts `'NaN'` and `'Infinity'`, and nothing refused them: any member could call `adjust_stock(item, 'NaN')` and that product's stock stayed NaN forever, and an `Infinity` cost broke every stock-value total. Every quantity and money column now has a `*_finite` check. (2) Item prices and costs were editable by staff (pack and batch prices were already owner-only), so a cashier could set a product to 1 ₭, sell it as a normal unflagged sale, and put the price back, leaving no trace. The `items_price_guard` trigger now lets only the owner change `price`, `price_wholesale`, `wholesale_min_qty`, `cost`, `cost_orig` and `cost_currency`; staff still add products (with prices) and edit names, barcodes, units and stock. The product form hides those fields from staff when editing. Covered by 12 database checks.

**Receiving boxes (`010_receive_packs.sql`).** Stock stays counted in single units; a box is always a pack of its product. `packs.size` may be null ("not counted yet"), and the `packs_count_before_price` check means such a pack has no price, so it can't be sold by the box. Staff may now add packs and change unpriced ones; the `packs_price_guard` trigger keeps prices, and any priced pack, the owner's. `packs.size` is no longer writable directly: `set_pack_size(pack, size, fix_boxes)` sets it, moves every waiting box into stock (boxes × size, at its expiry date, note `box counted`), and can correct `fix_boxes` already received at the old count in one movement (`box count fixed`). `receive_pack(pack, boxes, expiry, client_id, at, offline)` receives boxes, queued and resent safely like `adjust_stock`: counted boxes go into stock (note `box`), uncounted ones wait. Each delivery is a row in `pack_receipts` (size null = waiting), which the app reads to show waiting boxes and to suggest how many boxes a count correction covers. `apply.js` mirrors both functions for offline and demo. Covered by 20 database checks and 5 unit checks.

**Later migrations (012–044):**

| File | What it does |
|---|---|
| `012_payment_proof.sql` | "I've paid" carries a screenshot of the transfer, stored in the paying shop's own folder |
| `013_order_expiry.sql` | Completing an inbound order can record the expiry date of what arrived |
| `014_item_photos.sql` | An optional photo per product, in the private `product-photos` bucket |
| `015_change_lot_expiry.sql` | `change_lot_expiry`: move a batch to a corrected date (merges with a batch already on that date) |
| `016`–`020` | Batch / production numbers: on dated batches, on stock that leaves (receipts), on undated deliveries as their own batches, and merging a repeat of the same batch no. |
| `036` | Check deliveries before stock: `settings.check_deliveries`, `deliveries_waiting`, `hold_delivery`, `approve_delivery`, `sync_changes` with the list |
| `037` | Staff names for the reports: `staff_names` table (kept by a trigger on `members`, `left_at` when someone leaves; filled from members and the shop's records), `staff_names(p_shop)` for owners and managers; `sync_changes` also sends deliveries checked in the last 30 days (scanned earlier) |
| `035` | Customer returns: `returns` table, `return_sale(shop, sale client id, client id, lines, method, at, reason, reason text)`, no void after a return (`sales_no_void_returned`), `sync_changes` with returns |
| `034` | Blocked batches: `lots.blocked_at` / `block_reason` / `block_note` / `blocked_by`, `block_lot`, `unblock_lot`, `write_off_batch`; `stock_move` takes blocked batches last and only offline or with a reason |
| `021_cashier_role.sql` | Owner / Manager / Cashier, for the cashier site |
| `022_sync_changes.sql` | Devices fetch only rows changed since their last sync |
| `023_plan_limits.sql` | Products, staff and photos per plan: small 2,000 / 3 / 500; Minimart 10,000 / 10 / 3,000; trial as small |
| `024_advisor_lints.sql` | Fixes Supabase Security Advisor warnings (fixed `search_path`; helper functions for signed-in users only) |
| `025_reasons_expired_barcodes.sql` | A reason for every removal, void and write-off; no expired stock at the till; one barcode per product |
| `026_receive_cost.sql` | Receiving stock at a cost averages the product’s cost (weighted average) |
| `027_receive_currency.sql` | A delivery’s cost in baht, dollars or yuan, with its exchange rate |
| `028_old_signatures.sql` | Old versions of the stock functions closed to the app; only the newest can be called |
| `029_order_lines.sql` | Orders with several products (`order_lines`), received in parts, closed early; auto-reorder fills one open auto order. Orders from before became one line each. Two bridge triggers kept an app from before 029 working until 030 |
| `030_close_old_orders.sql` | The old one-product order way closed: the old `complete_order` and direct insert / delete on orders taken from the app, the bridge triggers dropped |
| `031_movement_party.sql` | A stock movement keeps who it came from or went to (`party`), typed on the Scan page; new versions of `adjust_stock` and `receive_pack` with `p_party` |
| `032_locations.sql` | Places that hold stock: sites and bins, `item_places` per product; whatever isn't placed is "Not placed" |
| `033_places_moves.sql` | Moving stock between places (`move_stock`, kept in `transfers`; totals don't change), orders received or shipped through a place |
| `038_plus_pro_max.sql` | Plans become Plus / Pro / Max (350,000 / 450,000 / 500,000 ₭ a month; 1 / 4 / 10 devices; 2,000 / 10,000 / 25,000 products) |
| `039_manager_pin.sql` | Optional manager PIN before writing stock off, taking it out by hand, or approving a short or costly delivery |
| `040_close_old_versions.sql` | The older versions of `adjust_stock`, `receive_pack` and `receive_order_line` closed to the app (revoke, not drop) |
| `041_review_fixes.sql` | `set_stock` closed (the product form lowers stock through `adjust_stock` with a reason), owner cost on approved deliveries, no offline price the product never had (`price_history`) |
| `042_client_errors.sql` | Errors from shop devices, listed for Rapide admins on the Admin screen |
| `043_owner_payments.sql` | A shop's payments and transfer screenshots for its owner (and Rapide admins) only |
| `044_cashier_no_cost.sql` | Cost prices stay off cashier phones: the app reads items, movements, order lines and deliveries through `*_read` views that blank costs for a cashier; `sync_changes` blanks them too; a cost-free Realtime cue (`cue:<shop>`) for cashier phones. 045 will close the tables themselves to cashiers |

**Staff (`005_staff.sql`).** Each cashier has their own login. The owner taps “Add a cashier” in Shop & backup and gets a one-time code (8 characters, 24 hours, at most 10 open per shop). The cashier creates an account and, on the screen that would otherwise create a shop, types the code under “Join a shop”; they join as staff. The owner's Staff card lists everyone with their email and can cancel codes or remove a cashier (whose till is then retired separately). The `invites` table is reachable only through the functions. Covered by 15 database checks.

---

## 8. Decisions

| Area | Choice | Why |
|---|---|---|
| Backend | Supabase (Postgres, Auth, RLS, Realtime) | Real per-shop isolation; free tier to start |
| Frontend | Vanilla JS + Vite | Reuses the original code; no framework rewrite |
| Hosting | Cloudflare Workers (rapideims.com) | Free, HTTPS (needed for the camera); Pages was dropped because Lao Telecom blocks `*.pages.dev` |
| Billing | Bank QR transfer + screenshot, approved by a Rapide admin in the app | Stripe/PayPal don't pay out to Lao merchants |
| Plans (price to validate) | 14-day trial, then Plus (1 device) 350,000, Pro (4) 450,000 or Max (10) 500,000 ₭/month (038) | Test in customer interviews |
| Language | Lao + English (done) | Main advantage over foreign apps |
| Apps | One installable PWA, plus a cashier build of the same code | No app-store or `.exe` signing; one codebase |

---

## 9. The 7-week plan

The full written plan is kept outside the repo; this table is the summary. **Where we are (2026-12-04):** the build side is ahead of the plan (weeks 1–5 are mostly built, stock count included). The selling side is behind: no pilot business is set up and nobody pays. On 2 Dec the target changed from small shops to warehouses and distributors (section 0), so the "Sell" column now means finding those, and section 10 replaces the remaining "Build" rows.

| Week | Build | Sell |
|---|---|---|
| 1 | Vite project, module split, schema + RLS, accounts, remove Firestore/WebSocket | Interview 10–15 shop owners in Vientiane; shortlist 5 pilots |
| 2 | Stock changes in the database, realtime, offline write queue, Lao/English translation | — |
| 3 | Installable PWA, bundled libraries, Lao font in PDFs, staff invites, Excel/CSV import with column mapping | Set up 5 pilot shops in person (free) |
| 4 | Fix pilot bugs; trial/paid status + admin "mark paid"; Lao landing page; Sentry error tracking | Collect feedback daily |
| 5 | Barcode label printing (done), stock-count mode (done), daily summary, terms/privacy, backups | — |
| 6 | — | Convert pilots (founding discount), Facebook demo videos + ads, referrals, 5 shop visits/day |
| 7 | Fix top support issues | Close trials, collect payments, review results |

### Progress

**Done:**
- Vite project and module split; code on GitHub with an auto-deploying demo.
- Database schema with row-level security and stock functions. `npm test` now runs **462 checks** (translations, front-end unit tests, and database tests in PGlite), all passing on 4 Dec 2026.
- Accounts and shop creation (code ready, needs Supabase keys).
- Firestore and WebSocket removed.
- Trial / read-only billing logic.
- Local demo mode.
- Scanner verified with a keyboard scanner and a barcode image.
- **Lao + English interface**, with a build-time check that keeps the two in step.
- **Sell price, wholesale price and wholesale threshold** on every product, through the form, CSV import and export.
- Mobile table row labels fixed (they were lost when the single file was split into modules).
- **Password reset by email** — request a link, set a new password, and the app will not let a recovery session walk past that screen into the shop.
- **Large shops load completely.** Reads are paged, so a shop is no longer cut off at the server's 1000-row response cap; when orders or movement history does hit the app's own ceiling, the screen says so instead of quietly showing part of it.
- First front-end tests (`npm run test:unit`, 20 checks on paging and backup retention), and CI now also runs them, `npm audit` and the build.
- **A real Supabase project** (Singapore), with the schema applied and verified.
- **Bundled Lao font.** Noto Sans Lao (Lao subset, ~9 KB a weight) ships with the app instead of coming from a CDN, so Lao renders the same on every device and still renders offline. Lao also gets its own leading and a larger floor for small text, because its vowel signs sit above the letter and its tone marks below.
- **Installs as an app on Windows and Android.** One PWA build, no separate desktop project and no `.exe` to sign. The service worker precaches the shell, the fonts and the scanner (674 KB); the export libraries (~1.4 MB) are cached on first use instead, so installing over a phone connection stays small. Supabase responses are never cached, on purpose.
- **Selling with no internet (`003_offline.sql`, `src/data/queue.js`, `cache.js`, `apply.js`).** Each device keeps a copy of its shop in IndexedDB and opens from it offline. Sales, voids, stock in/out and expiry write-offs are queued on the device, shown at once, and sent when the network returns, oldest first. The server files each at the device's time, so several tills' history lines up; a clock more than 5 minutes ahead is replaced by server time and flagged. Every queued piece carries a device id, so a resend changes nothing. Each device is a till (A, B, C…) with its own receipt numbers, so receipts printed offline never clash. An offline sale is never refused for stock (the goods are gone): stock may go below zero and the dashboard's Check list asks for a recount, along with sales at an old price and anything the server refused (Retry / Discard). Online sales are still refused below zero. Tested: 20 database checks, 8 unit checks, and an end-to-end run of the built app in headless Chrome against a Supabase stand-in (PGlite behind a small PostgREST imitation): online sale, offline reload, two offline sales while a second till sells online, an offline void, reconnect, and a server outage with Wi-Fi still up. **17/17 passed.** Not yet tried on two real phones.
- **Backups that are checked, not assumed.** `npm run backup` dumps the live database to a file outside this repo; `npm run backup:verify` restores it into a throwaway database and fails if it is truncated, inconsistent or missing its users. A daily Windows task takes them, which also stops the free project pausing after a week idle.
- **The till:** sell screen, cash and bank-QR payments, receipts (58 or 80 mm), voids, packs/cartons, expiring-batch prices, VAT.
- **Stock work:** orders with several products received in parts (029), supplier / customer on movements (031), average cost and foreign-currency costs (026, 027), and **stock count mode** (a blind count, one shelf at a time, applied as differences).
- **Staff:** cashier invites (code or link), Manager and Cashier roles, and a separate cashier site.
- **Billing:** plans, 14-day trial then read-only, pay by bank QR with a screenshot, approval on the Rapide Admin screen, limits on tills, products, staff and photos.
- **Hosting:** app, cashier site and landing page on Cloudflare Workers, deployed on every push to `master`.
- **Landing page** (Lao + English, animated, light/dark) and **admin page**.
- Product photos, batch numbers, several shops per account, light/dark mode, smaller syncs (see section 4).

**Not done yet:**
- **Real customers.** No business uses the app day to day yet, and nobody has paid.
- **Real-device tests:** the camera, and offline selling on two real phones, have only been tested on a PC.
- **Parked by the inventory-first direction** (only if a paying customer asks): customer credit sales, shifts with a cash count, partial refunds, Bluetooth thermal printing, and the customers screen (QA #9).
- Applying migrations with the Supabase CLI against a separate staging project, rather than pasting SQL into the dashboard. This has to exist before real shop data is in the database.
- An **off-machine** copy of the backups. Today they only live on one laptop, so a stolen or dead machine loses them; the folder needs to be inside OneDrive, a USB stick or similar.
- Sample export files from SabaiPOS and 4B, to add their column names to the importer (today they are matched by hand).
- The app screens show the last 30 days of sales; reports can export older dates (up to a year at a time, internet needed).
- Daily summary.
- Terms of service and privacy page.
- The benchmark and proof pages.

---

## 10. Next steps

The live database is at **043** (run and checked 24 Dec 2026); the next new migration is **044**.

**Build order (inventory first, decided 4 Dec 2026):**
1. ~~**Show who made each stock change**~~: done 4 Dec (PR #65).
2. **Locations**, in three updates: (1) places, and receiving / shipping into and out of them (`032`, live 4 Dec); (2) moving stock between places without changing totals, orders received into a place, counting by place (`033`, live 4 Dec); (3) stock-by-place reports and the place in Movements (with 2). All three are done. The plan is in `tasks/todo.md`. Which batch sits in which place waits for step 3. Very busy warehouses (thousands of changes a day) will also need phones to keep less history than the 10,000-movement copy.
3. **Only once a real warehouse or distributor uses the app and asks:** holding stock for outbound orders, then picking and sending out with the soonest-expiring batch first. Build these from how that customer actually works.
4. ~~**Barcode and shelf labels**~~: done 5 Dec. Shop & backup → Places and Inventory print stickers (`src/lib/barcode.js` draws EAN-13 / Code 128, `src/lib/labels.js` lays out an A4 sticker sheet of 24 at 70 × 37 mm, 8 big labels of 105 × 74 mm on plain A4 paper to cut out, or one per page on a 50 × 30 / 40 × 30 mm label printer). No database step.
5. ~~**Block a bad batch**~~ (damaged / recalled / on hold): done 5 Dec (`034`, PR #72).
6. ~~**Customer returns**~~: done 7 Dec (`035`, PR #73).
7. ~~**Check deliveries before stock**~~: done (`036`, live).
8. Later: importing sales from other tills, long-range reports.

**Housekeeping:**
- **Receipt width:** revisit once the owner has a receipt printer (they first wanted the full 58 / 80 mm).

**Before and alongside the building:**
1. **Find the first real user**, a warehouse or distributor in Vientiane, and set them up for free in person. What they ask for decides step 3.
2. **Phone test:** on a cheap Android and an iPhone, scan real products at odd angles, read real expiry labels, count stock, and sell offline on two phones at once. The numbers in section 5 are from a PC.
3. **Before real business data:** off-machine backups and a staging Supabase project for migrations. (Errors from shop devices already reach us: `042`.)
4. **Waiting on others:** QA #17 (a VAT question when setting up a shop) waits for the Department of Taxation; confirm the 10% VAT rules before claiming tax compliance. QA #9 (customers) is on hold until the owner says otherwise.
