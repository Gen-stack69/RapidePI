// What a sale, a void, a stock change or a write-off does to a shop's data,
// worked out in the browser. Two users:
//   - local.js, the demo backend, which has no server at all;
//   - remote.js, which shows work done offline (still queued) on top of the
//     last copy from the server, until the server has it.
// It mirrors the database functions in supabase/migrations, so the screen
// shows what the server will end up with.
//
// db: { items, packs, pack_receipts, customers, lots, ulots, movements, sales, sale_lines, returns, waiting, orders, item_places, transfers, settings }, where
// lots are the dated batches and ulots the no-date ones (019: a delivery with a batch no. but no date),
// settings maps shop id → { auto_reorder, vat_rate, ... }. Lists are changed in place.
// ctx: { shopId, userId, at (ISO time it happened), short (may go below zero),
//        reason, reasonText (why stock left by hand, a void, a write-off: 025),
//        unitCost (what one unit of stock coming in cost, in kip: 026),
//        costCurrency, costOrig, costRate (that cost in baht, dollars or yuan: 027),
//        party (who it came from or went to: 031), location (the place it went into or left: 032) }
import { err } from "../i18n/index.js";
import { today } from "../lib/expiry.js";

const uid = () => crypto.randomUUID();
const fail = (code, params) => {
  throw err(code, params);
};
const drop = (list, gone) => {
  for (let i = list.length; i--; ) if (gone(list[i])) list.splice(i, 1);
};
const at = (ctx) => ctx.at || new Date().toISOString();
/** The product's cost after receiving inQty at inCost a unit (#6, = avg_cost()
 * in 026): the weighted average of the stock on hand and the delivery, to 2
 * decimals. Nothing on hand, or no cost known yet: the delivery's cost. */
export function avgCost(qty, cost, inQty, inCost) {
  const r = (n) => Math.round(n * 100) / 100;
  qty = +qty || 0;
  cost = +cost || 0;
  if (qty <= 0 || cost <= 0) return r(+inCost);
  return r((qty * cost + +inQty * +inCost) / (qty + +inQty));
}

// Who and why, on every movement (025): the reason only when one was given.
const why = (ctx) => ({
  reason_code: ctx.reason || null,
  reason_text: (ctx.reason && String(ctx.reasonText || "").trim()) || null,
  created_by: ctx.userId ?? null,
});

/** The units of a product that are past their date (in its dated batches). */
export const expiredQty = (db, itemId, now = today()) =>
  db.lots.filter((l) => l.item_id == itemId && l.expiry && l.expiry < now).reduce((a, l) => a + +l.qty, 0);
const U = (db) => (db.ulots ||= []);

// ---------- blocked batches (034) ----------
export const BLOCK_REASONS = ["damaged", "recalled", "hold", "other"];
/** The units of a product in blocked batches (dated and no-date). */
export const blockedQty = (db, itemId) =>
  [...db.lots, ...U(db)].filter((l) => l.item_id == itemId && l.blocked_at).reduce((a, l) => a + +l.qty, 0);
// A dated batch by product and date; a no-date one by its id (as find_lot()).
const lotOf = (db, a) =>
  a.expiry ? db.lots.find((l) => l.item_id == a.item_id && l.expiry == a.expiry) : U(db).find((l) => l.id == a.lot_id && l.item_id == a.item_id);
const blockedFail = (db, it) => fail("err.blocked", { name: it.name, n: Math.max(+it.qty - blockedQty(db, it.id), 0) });
/** block_lot(): { item_id, expiry | lot_id, reason, note }. Gone already: nothing to do. */
export function blockLot(db, ctx, a) {
  db.items.find((i) => i.id == a.item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound");
  if (!BLOCK_REASONS.includes(a.reason)) fail("err.needReason");
  const note = String(a.note || "").trim().slice(0, 200);
  if (a.reason == "other" && !note) fail("err.needReason");
  const l = lotOf(db, a);
  if (l) Object.assign(l, { blocked_at: l.blocked_at || at(ctx), block_reason: a.reason, block_note: note || null, blocked_by: ctx.userId ?? null });
}
/** unblock_lot(): { item_id, expiry | lot_id }. */
export function unblockLot(db, ctx, a) {
  db.items.find((i) => i.id == a.item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound");
  const l = lotOf(db, a);
  if (l) Object.assign(l, { blocked_at: null, block_reason: null, block_note: null, blocked_by: null });
}

// ---------- places (032) ----------
const P = (db) => (db.item_places ||= []);
/** place_take(): up to qty off one place; returns what it took. */
function placeTake(db, itemId, loc, qty) {
  const p = P(db).find((x) => x.item_id == itemId && x.location_id == loc);
  if (!p || !(qty > 0)) return 0;
  const take = Math.min(+p.qty, qty);
  p.qty = +p.qty - take;
  drop(P(db), (x) => x.qty <= 0);
  return take;
}
/** trim_places(): the places never hold more than the stock; the rest comes
 * off the fullest place first, so stock leaves "Not placed" before any place. */
function trimPlaces(db, it) {
  const mine = () => P(db).filter((x) => x.item_id == it.id);
  let over = mine().reduce((a, x) => a + +x.qty, 0) - Math.max(+it.qty, 0);
  for (const p of mine().sort((a, b) => b.qty - a.qty || String(a.location_id).localeCompare(String(b.location_id)))) {
    if (over <= 0) break;
    over -= placeTake(db, it.id, p.location_id, over);
  }
}
/** place_put(): into a place, up to the stock not yet in a place. */
function placePut(db, it, loc, qty) {
  const room = Math.max(+it.qty, 0) - P(db).filter((x) => x.item_id == it.id).reduce((a, x) => a + +x.qty, 0),
    n = Math.min(qty, room);
  if (!(n > 0)) return;
  const p = P(db).find((x) => x.item_id == it.id && x.location_id == loc);
  if (p) p.qty = +p.qty + n;
  else P(db).push({ id: uid(), shop_id: it.shop_id, item_id: it.id, location_id: loc, qty: n });
}
/** A shop's site "Main" (032): every shop has one. */
export const mainSite = (shopId) => ({ id: uid(), shop_id: shopId, kind: "site", parent_id: null, code: "MAIN", name: "Main", retired_at: null, created_at: new Date().toISOString() });
const L = (db) => (db.locations ||= []);
const active = (db, shopId) => L(db).filter((l) => l.shop_id == shopId && !l.retired_at);
/** save_location(): add a place (no id) or change one; returns its id. */
export function saveLocation(db, ctx, { id = null, kind, parent = null, code, name = "" }) {
  code = String(code ?? "").trim();
  name = String(name ?? "").trim().slice(0, 120);
  if (!code || code.length > 40) fail("err.placeCode");
  const sites = active(db, ctx.shopId).filter((l) => l.kind == "site");
  if ((!id && kind == "bin" && !parent) || (parent && !sites.some((l) => l.id == parent))) fail("err.placeSite");
  if (active(db, ctx.shopId).some((l) => l.id != id && l.code.trim().toLowerCase() == code.toLowerCase())) fail("err.placeTaken", { code });
  if (id) {
    const l = active(db, ctx.shopId).find((x) => x.id == id) || fail("err.placeUnknown");
    Object.assign(l, { code, name, parent_id: l.kind == "bin" ? parent || l.parent_id : null, updated_at: at(ctx) });
    return l.id;
  }
  if (!["site", "bin"].includes(kind)) fail("err.placeUnknown");
  const l = { id: uid(), shop_id: ctx.shopId, kind, parent_id: kind == "bin" ? parent : null, code, name, retired_at: null, created_at: at(ctx) };
  L(db).push(l);
  return l.id;
}
/** retire_location(): only a place that holds nothing, and a site with no active spots. */
export function retireLocation(db, ctx, id) {
  const l = active(db, ctx.shopId).find((x) => x.id == id) || fail("err.placeUnknown");
  if (P(db).some((p) => p.location_id == id)) fail("err.placeHolds");
  if (active(db, ctx.shopId).some((x) => x.parent_id == id)) fail("err.placeHasSpots");
  l.retired_at = at(ctx);
}
/** Not placed (032): the stock that is in no place. */
export const unplaced = (places, it) =>
  Math.max(+it.qty, 0) - places.filter((x) => x.item_id == it.id).reduce((a, x) => a + +x.qty, 0);
/** How many of a product are in one place; null: Not placed. */
export const heldIn = (places, it, loc) =>
  loc ? +(places.find((x) => x.item_id == it.id && x.location_id == loc)?.qty || 0) : unplaced(places, it);
/** move_stock() (033): qty of a product from one place to another (null: Not
 * placed). The total stays; never more than "from" holds. a: { item_id, from,
 * to, qty }; the move is kept in db.transfers. */
export function moveStock(db, ctx, a) {
  const it = db.items.find((i) => i.id == a.item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound"),
    from = a.from || null,
    to = a.to || null,
    q = +a.qty;
  for (const l of [from, to]) if (l && !active(db, ctx.shopId).some((x) => x.id == l)) fail("err.placeUnknown");
  if (from == to) fail("err.placeSame");
  if (!(q > 0 && q < 1e12)) fail("err.qtyPositive");
  const have = heldIn(P(db), it, from);
  if (q > have) fail("err.placeShort", { n: have });
  if (from) placeTake(db, it.id, from, q);
  if (to) placePut(db, it, to, q);
  (db.transfers ||= []).unshift({ id: uid(), shop_id: it.shop_id, item_id: it.id, from_location_id: from, to_location_id: to, qty: q, created_by: ctx.userId ?? null, created_at: at(ctx) });
}

// Same rule as create_sale(): the wholesale price from the wholesale quantity.
export function linePrice(it, qty) {
  const ws = +it.price_wholesale > 0 && +it.wholesale_min_qty > 0 && qty >= +it.wholesale_min_qty;
  return { price: ws ? +it.price_wholesale : +it.price, ws };
}

/** What one till line costs, the same way create_sale() prices it:
 * a pack at the pack's price (qty counts packs), a batch with an expiring
 * price at that price, otherwise the normal or wholesale price.
 * Returns { price (per unit sold), ws, pack, base (units leaving stock) }. */
export function priceOf(db, it, { qty, pack_id = null, expiry = null }) {
  if (pack_id) {
    const pack = (db.packs || []).find((p) => p.id == pack_id && p.item_id == it.id) || fail("err.packNotFound");
    return { price: +pack.price, ws: false, pack, base: qty * +pack.size };
  }
  const lot = expiry && db.lots.find((l) => l.item_id == it.id && l.expiry == expiry);
  if (lot && lot.price != null) return { price: +lot.price, ws: false, pack: null, base: qty };
  return { ...linePrice(it, qty), pack: null, base: qty };
}

/** Money as the database's exact numeric has it: 1.1 kg × ₭1,500 is 1650, not
 * JavaScript's 1650.0000000000002 (which would refuse an exact cash payment). */
export const exact = (n) => Math.round(n * 1e6) / 1e6;

/** The VAT inside a total, as create_sale() works it out (rate in %). */
export const vatOf = (total, rate) => (rate > 0 ? Math.round((total * rate * 100) / (100 + rate)) / 100 : 0);

/** stock_move(): stock leaves from in-date lots soonest first, then undated
 * stock, then expired lots; each part is its own movement. `first`: an
 * expiry date whose batch goes before all of that (an expiring-price sale). */
export function stockMove(db, ctx, itemId, delta, note, expiry = null, saleId = null, first = null) {
  const it = db.items.find((i) => i.id == itemId && i.shop_id == ctx.shopId) || fail("err.itemNotFound");
  if (!delta) fail("err.zeroQty");
  const q = +it.qty + delta;
  if (q < 0 && delta < 0 && !ctx.short) fail("err.stock", { sku: it.sku, qty: +it.qty });
  const log = (type, qty, exp, batch = null) =>
    db.movements.push({
      id: uid(),
      shop_id: it.shop_id,
      item_id: it.id,
      sku: it.sku,
      type,
      qty,
      note: note || "",
      party: String(ctx.party || "").trim().slice(0, 200), // supplier or customer (031)
      location_id: ctx.location || null, // the place (032)
      expiry: exp || null,
      batch: batch || null,
      sale_id: saleId,
      created_at: at(ctx),
      ...why(ctx),
      // what one unit of a delivery cost (026)
      ...(type == "in" && ctx.unitCost != null ? { unit_cost: +ctx.unitCost } : {}),
      ...(type == "in" && ctx.unitCost != null && ctx.costCurrency && ctx.costCurrency != "LAK"
        ? { cost_currency: ctx.costCurrency, cost_orig: +ctx.costOrig, cost_rate: +ctx.costRate }
        : {}),
    });
  if (delta > 0) {
    // Lots never hold more than the stock: units that only fill a hole left
    // by offline sales below zero carry no date.
    const dated = Math.min(delta, Math.max(q, 0));
    if (expiry && dated > 0) {
      const lot = db.lots.find((l) => l.item_id == it.id && l.expiry == expiry);
      if (lot) lot.qty = +lot.qty + dated;
      else db.lots.push({ id: uid(), shop_id: it.shop_id, item_id: it.id, expiry, qty: dated, created_at: at(ctx) });
    }
    // A void: the stock goes back with the batch number it left with (017),
    // and no-date batches come back as they left (019).
    let back = null;
    if (saleId && expiry) {
      back =
        db.movements.find((m) => m.sale_id == saleId && m.item_id == it.id && m.expiry == expiry && m.type == "out" && m.batch)
          ?.batch || null;
      if (back) setBatch(db, it.id, expiry, back);
    } else if (saleId) {
      const per = new Map();
      for (const m of db.movements)
        if (m.sale_id == saleId && m.item_id == it.id && !m.expiry && m.type == "out" && m.batch)
          per.set(m.batch, (per.get(m.batch) || 0) + +m.qty);
      // into a batch with the same number when one is still on the shelf (020)
      for (const [batch, n] of per) {
        const same = sameBatch(db, it.id, batch);
        if (same) same.qty = +same.qty + n;
        else U(db).push({ id: uid(), shop_id: it.shop_id, item_id: it.id, expiry: null, qty: n, batch, created_at: at(ctx) });
      }
    }
    log("in", delta, expiry, back);
  } else {
    let left = -delta;
    const all = db.lots.filter((l) => l.item_id == it.id).sort((a, b) => (a.expiry < b.expiry ? -1 : 1)),
      // no-date batches, the oldest delivery first (019)
      allU = U(db)
        .filter((l) => l.item_id == it.id)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
      free = Math.max(+it.qty - [...all, ...allU].reduce((a, l) => a + +l.qty, 0), 0),
      // blocked batches (034) go last, and only for what already happened
      // offline or a removal with a reason
      lots = all.filter((l) => !l.blocked_at),
      ul = allU.filter((l) => !l.blocked_at),
      held = [...all, ...allU].filter((l) => l.blocked_at),
      ok = ctx.short || !!ctx.reason,
      now = today();
    if (first && !ok && held.some((l) => l.expiry == first)) blockedFail(db, it);
    // Refused before anything changes: more than the stock outside blocked
    // batches would have to come from them (the database rolls back instead).
    const heldQty = held.reduce((a, l) => a + +l.qty, 0);
    if (!ok && heldQty > 0 && left > Math.max(+it.qty - heldQty, 0)) blockedFail(db, it);
    const take = (lot) => {
      const n = Math.min(+lot.qty, left);
      if (!n) return;
      lot.qty = +lot.qty - n;
      left -= n;
      log("out", n, lot.expiry, lot.batch);
    };
    if (first) lots.filter((l) => l.expiry == first).forEach(take);
    lots.filter((l) => l.expiry >= now).forEach(take);
    // stock with no date and no number, then the no-date batches
    if (left && free) {
      const n = Math.min(free, left);
      left -= n;
      log("out", n, null);
    }
    ul.forEach(take);
    lots.filter((l) => l.expiry < now).forEach(take);
    if (left && held.some((l) => +l.qty > 0)) {
      if (!ok) blockedFail(db, it);
      held.forEach(take);
    }
    if (left) log("out", left, null);
    drop(db.lots, (l) => l.qty <= 0);
    drop(U(db), (l) => l.qty <= 0);
    // Out from a named place (032's adjust_stock), once the batch checks above
    // have passed: a refused move leaves the place as it was.
    if (ctx.location) placeTake(db, it.id, ctx.location, -delta);
  }
  // Received at a cost (026): the product's cost becomes the average. The
  // usual cost again changes nothing, so a cost typed in baht stays so.
  if (delta > 0 && ctx.unitCost != null) {
    const c = avgCost(it.qty, it.cost, delta, ctx.unitCost),
      cur = ctx.costCurrency && ctx.costCurrency != "LAK" ? ctx.costCurrency : "LAK";
    if (cur == "LAK") {
      if (c != +it.cost) Object.assign(it, { cost: c, cost_orig: null, cost_currency: "LAK" });
    } else {
      // Bought in the currency the cost is kept in: that is averaged too (027).
      const orig =
        (it.cost_currency || "LAK") == cur
          ? avgCost(it.qty, it.cost_orig, delta, ctx.costOrig)
          : +it.qty <= 0
            ? Math.round(+ctx.costOrig * 100) / 100
            : Math.round((c / +ctx.costRate) * 100) / 100;
      Object.assign(it, { cost: c, cost_orig: orig, cost_currency: cur });
    }
  }
  it.qty = q;
  it.updated_at = new Date().toISOString();
  if (delta < 0) trimPlaces(db, it);
  else if (ctx.location) placePut(db, it, ctx.location, delta);
  autoReorder(db, it);
  return q;
}

// auto_reorder() (029): a low product becomes a line of the shop's one open
// auto order, unless it is already on an open inbound order.
function autoReorder(db, it) {
  if (!db.settings[it.shop_id]?.auto_reorder || !(+it.qty < +it.min_qty)) return;
  const open = (o) => o.shop_id == it.shop_id && o.type == "in" && o.status == "pending",
    lines = (db.order_lines ||= []);
  if (lines.some((l) => l.item_id == it.id && +l.received < +l.qty && db.orders.some((o) => o.id == l.order_id && open(o))))
    return;
  const now = new Date().toISOString();
  let o = db.orders.find((x) => open(x) && x.auto && !x.item_id);
  if (!o) db.orders.push((o = { id: uid(), shop_id: it.shop_id, type: "in", party: "Auto-reorder", status: "pending", auto: true, created_at: now }));
  lines.push({ id: uid(), shop_id: it.shop_id, order_id: o.id, item_id: it.id, qty: it.min_qty * 2 - it.qty, received: 0, created_at: now });
}

/** create_sale(). lines: [{ item_id, qty, price?, pack_id?, expiry? }]; a line's
 * price is used only when ctx.short is set (an offline sale keeps the price it
 * was sold at). With pack_id, qty counts packs.
 * Returns the new sale, or the existing one with the same client_id. */
export function sale(
  db,
  ctx,
  {
    id = uid(),
    client_id,
    lines,
    discount = 0,
    method = "cash",
    paid = 0,
    receipt_no = null,
    till = null,
    till_no = null,
    customer_id = null,
  },
) {
  const dup = db.sales.find((x) => x.shop_id == ctx.shopId && x.client_id == client_id);
  if (dup) return dup;
  if (!["cash", "transfer"].includes(method)) fail("err.payMethod");
  if (!lines?.length) fail("err.emptySale");
  const s = {
    id,
    shop_id: ctx.shopId,
    client_id,
    receipt_no,
    till,
    till_no,
    method,
    status: "paid",
    flags: [],
    cashier: ctx.userId ?? null,
    // A customer that is gone (deleted while the sale waited) is dropped, as create_sale() does.
    customer_id:
      customer_id && (db.customers || []).some((c) => c.id == customer_id && c.shop_id == ctx.shopId) ? customer_id : null,
    created_at: at(ctx),
  };
  // One line per product, pack and batch (a batch only counts without a pack).
  const merged = new Map();
  for (const l of lines) {
    if (!(+l.qty > 0)) fail("err.qtyPositive");
    const pack_id = l.pack_id || null,
      expiry = pack_id ? null : l.expiry || null,
      k = [l.item_id, pack_id || "", expiry || ""].join("|");
    const m = merged.get(k) || { item_id: l.item_id, pack_id, expiry, qty: 0, price: null };
    m.qty += +l.qty;
    if (l.price != null) m.price = +l.price;
    merged.set(k, m);
  }
  let sub = 0;
  for (const [, { item_id, pack_id, expiry, qty, price: sold }] of [...merged].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const it = db.items.find((i) => i.id == item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound");
    let { price, ws, pack, base } = priceOf(db, it, { qty, pack_id, expiry });
    if (ctx.short && sold != null) price = sold;
    else if (!(price > 0)) fail("err.noPrice", { sku: it.sku });
    // 025: in-date stock goes first; expired units only when there is not
    // enough of it, or the line is an expired batch. Refused unless the shop
    // allows it; a sale made offline goes through (the goods are gone), flagged.
    const old = expiredQty(db, item_id),
      now = today();
    // 034: a blocked batch never sells online, whatever the settings; a sale
    // made offline goes through, flagged.
    const held = blockedQty(db, item_id);
    if ((expiry && lotOf(db, { item_id, expiry })?.blocked_at) || (held > 0 && base > +it.qty - held)) {
      if (!ctx.short) blockedFail(db, it);
      if (!s.flags.includes("blocked")) s.flags.push("blocked");
    }
    if ((expiry && expiry < now) || (old > 0 && base > +it.qty - old)) {
      if (!ctx.short && !db.settings[ctx.shopId]?.sell_expired)
        fail("err.expiredSale", { name: it.name, n: Math.max(+it.qty - old, 0) });
      if (!s.flags.includes("expired")) s.flags.push("expired");
    }
    stockMove(db, ctx, item_id, -base, "sale", null, s.id, expiry);
    db.sale_lines.push({
      id: uid(),
      shop_id: ctx.shopId,
      sale_id: s.id,
      item_id,
      sku: it.sku,
      name: it.name,
      qty: base,
      unit_price: (qty * price) / base,
      wholesale: ws,
      line_total: exact(qty * price),
      pack_id: pack?.id ?? null,
      pack_name: pack?.name ?? null,
      pack_size: pack ? +pack.size : null,
      pack_qty: pack ? qty : null,
      expiry,
      created_at: s.created_at,
    });
    sub = exact(sub + qty * price);
  }
  discount = +discount || 0;
  if (discount < 0 || discount > sub) fail("err.discount");
  const total = exact(sub - discount);
  paid = method == "cash" ? +paid || 0 : total;
  if (paid < total) fail("err.cashShort");
  const rate = +(db.settings[ctx.shopId]?.vat_rate ?? 0) || 0;
  Object.assign(s, { subtotal: sub, discount, total, paid, change_due: exact(paid - total), vat_rate: rate, vat: vatOf(total, rate) });
  db.sales.push(s);
  return s;
}

/** import_sales(), one sale: { ref, at, method?, discount?, customer?: { name, phone? },
 * lines: [{ sku?, name?, qty, price }] }. History only: no stock moves.
 * Returns false when this receipt was imported before. */
export function importSale(db, ctx, r, receipt_no) {
  const ref = String(r.ref ?? "").trim().slice(0, 100),
    bad = (why) => fail("err.importSales", { why: `${ref || "?"}: ${why}` });
  if (!ref) fail("err.importSales", { why: "a sale has no receipt number" });
  const client_id = "import:" + ref;
  if (db.sales.some((x) => x.shop_id == ctx.shopId && x.client_id == client_id)) return false;
  const when = new Date(r.at);
  if (isNaN(when) || when > Date.now() + 864e5) bad("no date, or a date in the future");
  if (!r.lines?.length) bad("no products");
  const mine = (x) => x.shop_id == ctx.shopId,
    lower = (v) => String(v ?? "").trim().toLowerCase();
  // The customer: found by phone, else by name, else added.
  let customer_id = null;
  const cname = String(r.customer?.name ?? "").trim().slice(0, 80),
    phone = String(r.customer?.phone ?? "").trim().slice(0, 30) || null;
  if (cname || phone) {
    const c =
      (phone && db.customers.find((c) => mine(c) && c.phone == phone)) ||
      (cname && db.customers.find((c) => mine(c) && lower(c.name) == lower(cname)));
    if (c) customer_id = c.id;
    else {
      customer_id = uid();
      db.customers.push({ id: customer_id, shop_id: ctx.shopId, name: cname || phone, phone, note: "", created_at: at(ctx) });
    }
  }
  const s = {
    id: uid(),
    shop_id: ctx.shopId,
    client_id,
    receipt_no,
    till: "IMP",
    till_no: null,
    method: lower(r.method) == "transfer" ? "transfer" : "cash",
    status: "paid",
    flags: ["imported"],
    cashier: ctx.userId ?? null,
    customer_id,
    created_at: when.toISOString(),
  };
  let sub = 0;
  const lines = r.lines.map((l) => {
    const qty = +l.qty,
      price = +(l.price ?? 0);
    if (!(qty > 0) || !(price >= 0)) bad("a line with a bad quantity or price");
    const sku = String(l.sku ?? "").trim().slice(0, 100),
      name = String(l.name ?? "").trim().slice(0, 200),
      it =
        (sku && db.items.find((i) => mine(i) && lower(i.sku) == lower(sku))) ||
        (name && db.items.find((i) => mine(i) && lower(i.name) == lower(name)));
    sub = exact(sub + qty * price);
    return {
      id: uid(),
      shop_id: ctx.shopId,
      sale_id: s.id,
      item_id: it?.id ?? null,
      sku: it?.sku ?? (sku || "-"),
      name: it?.name ?? (name || sku || "-"),
      qty,
      unit_price: price,
      wholesale: false,
      line_total: exact(qty * price),
      created_at: s.created_at,
    };
  });
  const discount = +(r.discount ?? 0) || 0;
  if (discount < 0 || discount > sub) bad("a discount bigger than its total");
  const total = exact(sub - discount),
    rate = +(db.settings[ctx.shopId]?.vat_rate ?? 0) || 0;
  Object.assign(s, { subtotal: sub, discount, total, paid: total, change_due: 0, vat_rate: rate, vat: vatOf(total, rate) });
  db.sales.push(s);
  db.sale_lines.push(...lines);
  return true;
}

/** void_sale(): every unit goes back into the lot it left. Voiding a void sale
 * does nothing (a resent void must not fail). */
export function voidSale(db, ctx, s) {
  if (s.status == "void") return;
  // some units are back already (035): return the rest instead
  if (RT(db).some((r) => r.sale_id == s.id)) fail("err.saleReturned");
  const back = new Map();
  for (const m of db.movements)
    if (m.sale_id == s.id && m.type == "out" && m.item_id) {
      const k = m.item_id + "|" + (m.expiry || "");
      back.set(k, (back.get(k) || 0) + +m.qty);
    }
  for (const [k, qty] of back) {
    const [item, exp] = k.split("|");
    stockMove(db, { ...ctx, short: true }, item, qty, "void", exp || null, s.id);
  }
  s.status = "void";
  s.voided_at = at(ctx);
  s.void_reason = ctx.reason || null;
  s.void_reason_text = (ctx.reason && String(ctx.reasonText || "").trim()) || null;
  s.voided_by = ctx.userId ?? null;
}

// ---------- customer returns (035: return_sale) ----------
export const RETURN_DAYS = 7;
const RT = (db) => (db.returns ||= []);
/** Too late to bring back (more than 7 days after the sale). */
export const returnLate = (sale, when = new Date().toISOString()) =>
  new Date(when) - new Date(sale.created_at) > RETURN_DAYS * 864e5;
/** What of a sale can still come back, one entry per product: sold, back
 * (returned before), left, paid (what was really paid for all of it: its
 * lines less its share of the discount) and given (refunded before). */
export function returnable(db, sale) {
  const by = new Map();
  for (const l of db.sale_lines || [])
    if (l.sale_id == sale.id && l.item_id) {
      if (!by.has(l.item_id)) by.set(l.item_id, { item_id: l.item_id, sku: l.sku, name: l.name, sold: 0, back: 0, paid: 0, given: 0 });
      const x = by.get(l.item_id);
      x.sold += +l.qty;
      x.paid += +l.line_total;
    }
  const share = +sale.subtotal > 0 ? +sale.total / +sale.subtotal : 0;
  for (const x of by.values()) x.paid *= share;
  for (const r of RT(db))
    if (r.sale_id == sale.id && by.has(r.item_id)) {
      by.get(r.item_id).back += +r.qty;
      by.get(r.item_id).given += +r.refund;
    }
  return [...by.values()].map((x) => ({ ...x, left: x.sold - x.back }));
}
/** The money given back for qty more units of one entry of returnable():
 * whole kip; the last units get what is left, so a product's refunds add up. */
export const refundOf = (x, qty) =>
  qty == x.left ? Math.max(kip(x.paid) - x.given, 0) : kip((x.paid * qty) / x.sold);
// Whole kip, as round() in the database: halves away from zero. Rounded to 6
// decimals first, so 9666.4999999 (a float's way of writing 9666.5) gives 9667.
const kip = (v) => Math.round(+(+v).toFixed(6));

/** return_sale(): a = { client_id, sale_client_id, lines: [{ item_id, qty,
 * restock }], method }, with ctx.reason / reasonText. Restocked units go back
 * into the batch they left from; the rest change no stock. Returns the refund. */
export function returnSale(db, ctx, a) {
  const done = RT(db).filter((r) => r.client_id == a.client_id);
  if (done.length) return done.reduce((n, r) => n + +r.refund, 0); // sent twice
  const s =
    db.sales.find((x) => x.client_id == a.sale_client_id && (!x.shop_id || x.shop_id == ctx.shopId)) || fail("err.saleNotFound");
  if (s.status == "void") fail("err.saleVoided");
  if (!a.lines?.length) fail("err.returnNothing");
  if (returnLate(s, at(ctx))) fail("err.returnLate", { n: RETURN_DAYS });
  let sum = 0;
  for (const line of a.lines) {
    const qty = +line.qty;
    if (!(qty > 0 && qty < 1e12)) fail("err.qtyPositive");
    const x = returnable(db, s).find((e) => e.item_id == line.item_id) || fail("err.returnNotOnSale"),
      it = db.items.find((i) => i.id == line.item_id) || fail("err.itemNotFound");
    if (qty > x.left) fail("err.returnTooMany", { name: it.name, n: x.left });
    const refund = refundOf(x, qty);
    // the batches it left from, less what came back from each before
    const outs = new Map();
    for (const m of db.movements)
      if (m.sale_id == s.id && m.item_id == it.id && m.type == "out") {
        const k = (m.expiry || "") + "|" + (m.batch || "");
        const o = outs.get(k) || { expiry: m.expiry || null, batch: m.batch || null, qty: 0, at: m.created_at };
        o.qty += +m.qty;
        if (String(m.created_at) < String(o.at)) o.at = m.created_at;
        outs.set(k, o);
      }
    for (const r of RT(db))
      if (r.sale_id == s.id && r.item_id == it.id) {
        const o = outs.get((r.expiry || "") + "|" + (r.batch || ""));
        if (o) o.qty -= +r.qty;
      }
    const parts = [];
    let left = qty;
    for (const o of [...outs.values()].sort(
      (p, q) =>
        String(p.at).localeCompare(String(q.at)) ||
        String(p.expiry || "9999").localeCompare(String(q.expiry || "9999")) ||
        (p.batch ? 1 : 0) - (q.batch ? 1 : 0) ||
        String(p.batch || "").localeCompare(String(q.batch || "")),
    )) {
      if (!left) break;
      if (o.qty <= 0) continue;
      const n = Math.min(o.qty, left);
      parts.push({ ...o, qty: n });
      left -= n;
    }
    if (left > 0) parts.push({ expiry: null, batch: null, qty: left });
    // each part its share of the refund, rounded so the parts add up to it
    let done = 0;
    for (const p of parts) {
      const share = kip((refund * (done + p.qty)) / qty) - kip((refund * done) / qty);
      done += p.qty;
      RT(db).unshift({
        id: uid(),
        shop_id: ctx.shopId,
        client_id: a.client_id,
        sale_id: s.id,
        item_id: it.id,
        sku: it.sku,
        name: it.name,
        qty: p.qty,
        expiry: p.expiry,
        batch: p.batch,
        refund: share,
        restock: !!line.restock,
        method: a.method == "transfer" ? "transfer" : "cash",
        reason: ctx.reason || null,
        reason_text: (ctx.reason && String(ctx.reasonText || "").trim()) || null,
        created_by: ctx.userId ?? null,
        created_at: at(ctx),
      });
      if (!line.restock) continue;
      it.qty = +it.qty + p.qty;
      it.updated_at = new Date().toISOString();
      // batches never hold more than the stock (as stock_move)
      const n = Math.min(p.qty, Math.max(+it.qty, 0));
      if (p.expiry && n > 0) {
        const lot = db.lots.find((l) => l.item_id == it.id && l.expiry == p.expiry);
        if (lot) Object.assign(lot, { qty: +lot.qty + n, batch: addBatch(lot.batch, p.batch) });
        else db.lots.push({ id: uid(), shop_id: it.shop_id, item_id: it.id, expiry: p.expiry, qty: n, batch: p.batch, created_at: at(ctx) });
      } else if (p.batch && n > 0) {
        // a no-date batch: into one with the same number still on the shelf (020)
        const same = sameBatch(db, it.id, p.batch);
        if (same) same.qty = +same.qty + n;
        else U(db).push({ id: uid(), shop_id: it.shop_id, item_id: it.id, expiry: null, qty: n, batch: p.batch, created_at: at(ctx) });
      }
      db.movements.push({
        id: uid(),
        shop_id: it.shop_id,
        item_id: it.id,
        sku: it.sku,
        type: "in",
        qty: p.qty,
        note: "return",
        party: "",
        location_id: null,
        expiry: p.expiry,
        batch: p.batch,
        sale_id: null,
        created_at: at(ctx),
        ...why(ctx),
      });
    }
    if (line.restock) autoReorder(db, it);
    sum += refund;
  }
  return sum;
}

// ---------- deliveries waiting to be checked (036) ----------
const W = (db) => (db.waiting ||= []);
/** Units of a product on the list, not yet checked (not in stock). */
export const waitingQty = (db, itemId) =>
  W(db).filter((w) => w.item_id == itemId && w.status == "waiting").reduce((a, w) => a + +w.qty, 0);
/** hold_delivery(): a = { client_id, item_id, qty, expiry, batch, unit_cost,
 * cost_currency, cost_orig, cost_rate, party, location }. No stock changes. */
/** Returns the new entry (none when it was sent before). */
export function holdDelivery(db, ctx, a) {
  if (W(db).some((w) => w.client_id == a.client_id)) return null; // sent twice
  const it = db.items.find((i) => i.id == a.item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound"),
    qty = +a.qty;
  if (!(qty > 0 && qty < 1e12)) fail("err.qtyPositive");
  const w = {
    id: uid(),
    shop_id: it.shop_id,
    client_id: a.client_id,
    item_id: it.id,
    qty,
    expiry: a.expiry || null,
    batch: String(a.batch || "").trim().slice(0, 120) || null,
    unit_cost: a.unit_cost ?? null,
    cost_currency: a.cost_currency ?? null,
    cost_orig: a.cost_orig ?? null,
    cost_rate: a.cost_rate ?? null,
    party: String(a.party || "").trim().slice(0, 200),
    location_id: a.location || null,
    status: "waiting",
    good: null,
    reason: null,
    reason_text: null,
    created_by: ctx.userId ?? null,
    created_at: at(ctx),
  };
  W(db).unshift(w);
  return w;
}
/** approve_delivery(): a = { client_id, good }, with ctx.reason / reasonText
 * when fewer are good than arrived. The good ones go into stock as a scan-in. */
export function approveDelivery(db, ctx, a) {
  const w = W(db).find((x) => x.client_id == a.client_id) || fail("err.deliveryNotFound");
  if (w.status == "done") return; // sent twice, or checked on another device
  const good = +a.good;
  if (!(good >= 0 && good <= +w.qty)) fail("err.deliveryGood", { n: +w.qty });
  if (good < +w.qty && (!ctx.reason || (ctx.reason == "other" && !String(ctx.reasonText || "").trim()))) fail("err.needReason");
  if (good > 0) {
    stockMove(
      db,
      {
        ...ctx,
        reason: null,
        reasonText: null,
        unitCost: w.unit_cost,
        costCurrency: w.cost_currency,
        costOrig: w.cost_orig,
        costRate: w.cost_rate,
        party: w.party,
        location: L(db).some((l) => l.id == w.location_id && !l.retired_at) ? w.location_id : null,
      },
      w.item_id,
      good,
      "scan",
      w.expiry,
    );
    if (w.batch) setBatch(db, w.item_id, w.expiry, w.batch, true);
  }
  Object.assign(w, {
    status: "done",
    good,
    reason: good < +w.qty ? ctx.reason : null,
    reason_text: good < +w.qty && ctx.reason == "other" ? String(ctx.reasonText || "").trim() : null,
    checked_by: ctx.userId ?? null,
    checked_at: at(ctx),
  });
}

/** receive_pack(): boxes of a pack arrive. With a count, boxes x size go into
 * stock now; without one they wait in pack_receipts and add nothing. */
export function receivePack(db, ctx, packId, boxes, expiry = null) {
  const pack = (db.packs || []).find((p) => p.id == packId && p.shop_id == ctx.shopId) || fail("err.packNotFound");
  if (!(boxes > 0 && Number.isFinite(+boxes))) fail("err.qtyPositive");
  const size = pack.size == null ? null : +pack.size;
  (db.pack_receipts ||= []).push({
    id: uid(),
    shop_id: pack.shop_id,
    item_id: pack.item_id,
    pack_id: pack.id,
    boxes: +boxes,
    size,
    expiry: expiry || null,
    created_at: at(ctx),
    counted_at: size ? at(ctx) : null,
  });
  if (size) return stockMove(db, ctx, pack.item_id, boxes * size, "box", expiry);
  return +(db.items.find((i) => i.id == pack.item_id)?.qty ?? 0);
}

/** set_pack_size(): the count of one box. Waiting boxes go into stock at it;
 * fixBoxes already received at the old count are corrected in one movement.
 * owner: whether the person is the owner (a priced pack is theirs). */
export function setPackSize(db, ctx, packId, size, fixBoxes = 0, owner = true) {
  const pack = (db.packs || []).find((p) => p.id == packId && p.shop_id == ctx.shopId) || fail("err.packNotFound");
  if (+pack.price && !owner) fail("err.noPerm");
  size = +size;
  if (!(size > 1 && Number.isFinite(size))) fail("err.packSize");
  const old = pack.size == null ? null : +pack.size;
  if (old !== size) Object.assign(pack, { size, sized_at: at(ctx) });
  const waiting = (db.pack_receipts || [])
    .filter((r) => r.pack_id == pack.id && r.size == null)
    .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  for (const r of waiting) {
    stockMove(db, ctx, r.item_id, r.boxes * size, "box counted", r.expiry);
    Object.assign(r, { size, counted_at: at(ctx) });
  }
  if (old != null && old != size && fixBoxes > 0)
    stockMove(db, { ...ctx, short: false }, pack.item_id, fixBoxes * (size - old), "box count fixed");
}

/** write_off_expiry(): what is left of one expiry date, up to qty. */
export function writeOff(db, ctx, itemId, expiry, qty, note = "expired") {
  const it = db.items.find((i) => i.id == itemId && i.shop_id == ctx.shopId) || fail("err.itemNotFound"),
    lot = db.lots.find((l) => l.item_id == itemId && l.expiry == expiry);
  if (!lot) return +it.qty;
  const n = Math.min(+lot.qty, qty ?? +lot.qty);
  if (!(n > 0)) return +it.qty;
  lot.qty = +lot.qty - n;
  const batch = lot.batch || null;
  drop(db.lots, (l) => l.qty <= 0);
  it.qty = +it.qty - n;
  it.updated_at = new Date().toISOString();
  trimPlaces(db, it);
  db.movements.push({
    id: uid(),
    shop_id: it.shop_id,
    item_id: it.id,
    sku: it.sku,
    type: "out",
    qty: n,
    note,
    expiry,
    batch,
    sale_id: null,
    created_at: at(ctx),
    ...why(ctx),
  });
  autoReorder(db, it);
  return it.qty;
}

/** write_off_batch() (034): what is left of one no-date batch, up to qty. */
export function writeOffBatch(db, ctx, a) {
  const lot = U(db).find((l) => l.id == a.lot_id),
    it = lot && (db.items.find((i) => i.id == lot.item_id && i.shop_id == ctx.shopId) || fail("err.itemNotFound"));
  if (!lot) return null;
  const n = Math.min(+lot.qty, a.qty ?? +lot.qty);
  if (!(n > 0)) return +it.qty;
  lot.qty = +lot.qty - n;
  drop(U(db), (l) => l.qty <= 0);
  it.qty = +it.qty - n;
  it.updated_at = new Date().toISOString();
  trimPlaces(db, it);
  db.movements.push({
    id: uid(),
    shop_id: it.shop_id,
    item_id: it.id,
    sku: it.sku,
    type: "out",
    qty: n,
    note: a.note || "written off",
    expiry: null,
    batch: lot.batch || null,
    sale_id: null,
    created_at: at(ctx),
    ...why(ctx),
  });
  autoReorder(db, it);
  return it.qty;
}

/** "A1, B2" + "C3" → "A1, B2, C3", as lot_batch_add() does (016): a batch
 * holds every batch / production number received on its date, each once. */
export function addBatch(cur, add) {
  const c = String(cur ?? "").trim(),
    n = String(add ?? "").trim();
  if (!n) return c || null;
  if (!c) return n.slice(0, 120);
  if (c.split(",").some((x) => x.trim().toLowerCase() == n.toLowerCase())) return c;
  return (c + ", " + n).slice(0, 120);
}

/** set_lot_batch(): add a number to the batch of one date (receiving), or
 * replace it (correcting; empty clears it). No batch on that date: nothing. */
export function setBatch(db, itemId, expiry, batch, add = true) {
  const b = String(batch ?? "").trim().slice(0, 120) || null;
  if (expiry) {
    const lot = db.lots.find((l) => l.item_id == itemId && l.expiry == expiry);
    if (lot) lot.batch = add ? addBatch(lot.batch, b) : b;
    return;
  }
  // No date (019): the product's latest delivery without one becomes its own batch.
  if (!b) return;
  const it = db.items.find((i) => i.id == itemId),
    m = db.movements
      .filter((x) => x.item_id == itemId && x.type == "in" && !x.expiry && !x.sale_id && x.note != "void")
      .reduce((best, x) => (!best || String(x.created_at) >= String(best.created_at) ? x : best), null);
  if (!it || !m) return;
  let lot = U(db).find((l) => l.move_id == m.id);
  if (lot) lot.batch = add ? addBatch(lot.batch, b) : b;
  else {
    // already joined to a batch of the same number (020)
    if (m.batch) return;
    const free = +it.qty - [...db.lots, ...U(db)].filter((l) => l.item_id == itemId).reduce((a, l) => a + +l.qty, 0),
      n = Math.min(+m.qty, free);
    if (!(n > 0)) return;
    // A number the product already has: the delivery joins that batch (020),
    // so scanning 5 cans of one batch one by one makes one batch of 5.
    lot = sameBatch(db, itemId, b);
    if (lot) lot.qty = +lot.qty + n;
    else U(db).push((lot = { id: uid(), shop_id: it.shop_id, item_id: itemId, expiry: null, qty: n, batch: b, move_id: m.id, created_at: m.created_at }));
  }
  m.batch = lot.batch;
}

// The product's oldest no-date batch with exactly this number (any case).
const sameBatch = (db, itemId, batch) =>
  U(db)
    .filter((l) => l.item_id == itemId && String(l.batch || "").toLowerCase() == String(batch).toLowerCase())
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0] || null;

/** set_undated_lot_batch() (019): correct a no-date batch's number; none left
 * puts its stock back with the stock that has neither date nor number. */
export function setUndatedBatch(db, lotId, batch) {
  const lot = U(db).find((l) => l.id == lotId) || fail("err.lotNotFound"),
    b = String(batch ?? "").trim().slice(0, 120);
  if (b) lot.batch = b;
  else drop(U(db), (l) => l.id == lotId);
}

/** The batch numbers each product of a sale left from (017), for the
 * receipt: item id → "L100, L200". Products with no batch number are left out. */
export function saleBatches(movements, saleId) {
  const m = new Map();
  const mine = (movements || [])
    .filter((mv) => mv.sale_id == saleId && mv.type == "out" && mv.batch && mv.item_id)
    // soonest date first (no date last); the same date in batch-number order
    .sort(
      (a, b) =>
        String(a.expiry || "9999").localeCompare(String(b.expiry || "9999")) ||
        String(a.batch).localeCompare(String(b.batch), undefined, { numeric: true }),
    );
  for (const mv of mine) m.set(mv.item_id, addBatch(m.get(mv.item_id), mv.batch));
  return m;
}

/** Where each product's units came from, for the receipt (#12): item id →
 * [[batch number or null, units], …], numbered batches soonest date first and
 * stock with no number last. Only products that left at least one numbered
 * batch are listed. */
export function saleBatchQty(movements, saleId) {
  const per = new Map();
  const mine = (movements || [])
    .filter((mv) => mv.sale_id == saleId && mv.type == "out" && mv.item_id)
    .sort(
      (a, b) =>
        (a.batch ? 0 : 1) - (b.batch ? 0 : 1) ||
        String(a.expiry || "9999").localeCompare(String(b.expiry || "9999")) ||
        String(a.batch || "").localeCompare(String(b.batch || ""), undefined, { numeric: true }),
    );
  for (const mv of mine) {
    const list = per.get(mv.item_id) || [],
      b = mv.batch || null,
      row = list.find((r) => r[0] == b);
    if (row) row[1] += +mv.qty;
    else list.push([b, +mv.qty]);
    per.set(mv.item_id, list);
  }
  for (const [k, list] of per) if (!list.some((r) => r[0])) per.delete(k);
  return per;
}

/** Units in and out (the Dashboard's stock-movement chart). A voided sale
 * never happened: its units going out and the void bringing them back are
 * both left out. */
export function moveFlow(movements, sales) {
  const voided = new Set(sales.filter((s) => s.status == "void").map((s) => s.id)),
    f = [0, 0];
  for (const m of movements) {
    if (m.note == "void" || (m.sale_id && voided.has(m.sale_id))) continue;
    if (m.type == "in") f[0] += +m.qty;
    else if (m.type == "out") f[1] += +m.qty;
  }
  return f;
}

/** The number printed on a receipt: the till's own (A-0042) when it has one. */
export const saleNo = (s) =>
  s.till && s.till_no != null
    ? `${s.till}-${String(s.till_no).padStart(4, "0")}`
    : s.receipt_no != null
      ? String(s.receipt_no)
      : "…";

// ---------- orders (029: create_order, receive_order_line, close_order) ----------

/** A new order. a: { id, type, party, lines: [{ id, item_id, qty, unit_cost,
 * cost_currency, cost_orig, cost_rate }] }, the cost already checked and in
 * kip (fields.js deliveryCost). The ids come from the device, as on the server. */
export function createOrder(db, ctx, a) {
  if (db.orders.some((o) => o.id == a.id)) return; // sent twice
  const type = a.type == "out" ? "out" : "in",
    now = at(ctx);
  if (!a.lines?.length) fail("err.orderEmpty");
  const rows = a.lines.map((l) => {
    if (!db.items.some((i) => i.id == l.item_id && i.shop_id == ctx.shopId)) fail("err.itemNotFound");
    if (!(+l.qty > 0 && +l.qty < 1e12)) fail("err.qtyPositive");
    const c = type == "in" && l.unit_cost != null;
    return {
      id: l.id || uid(),
      shop_id: ctx.shopId,
      order_id: a.id,
      item_id: l.item_id,
      qty: +l.qty,
      received: 0,
      unit_cost: c ? +l.unit_cost : null,
      cost_currency: c ? l.cost_currency || null : null,
      cost_orig: c && l.cost_currency ? +l.cost_orig : null,
      cost_rate: c && l.cost_currency ? +l.cost_rate : null,
      created_at: now,
    };
  });
  db.orders.push({ id: a.id, shop_id: ctx.shopId, type, party: String(a.party || "").trim().slice(0, 200), status: "pending", auto: false, created_at: now });
  (db.order_lines ||= []).push(...rows);
}

/** Receives (inbound) or ships (outbound) qty of one line. a: { line_id, qty,
 * expiry, batch }; ctx.unitCost etc.: the cost (inbound). ctx.short: done
 * offline, so never refused: the goods already came or went. */
export function receiveLine(db, ctx, a) {
  const l = (db.order_lines || []).find((x) => x.id == a.line_id) || fail("err.orderNotFound"),
    o = db.orders.find((x) => x.id == l.order_id) || fail("err.orderNotFound");
  if (!ctx.short && o.status == "closed") fail("err.orderClosed");
  if (!ctx.short && o.status != "pending") fail("err.orderDone");
  const q = +a.qty;
  if (!(q > 0 && q < 1e12)) fail("err.qtyPositive");
  const inb = o.type == "in";
  stockMove(
    db,
    inb ? ctx : { ...ctx, unitCost: null, costCurrency: null, costOrig: null, costRate: null },
    l.item_id,
    inb ? q : -q,
    "order",
    inb ? a.expiry || null : null,
  );
  if (inb && String(a.batch ?? "").trim()) setBatch(db, l.item_id, a.expiry || null, a.batch);
  l.received = +l.received + q;
  if (o.status == "pending" && db.order_lines.every((x) => x.order_id != o.id || +x.received >= +x.qty)) {
    o.status = "done";
    o.completed_at = at(ctx);
  }
}

/** Ends an order early; already closed or done: nothing to do. */
export function closeOrder(db, ctx, id) {
  const o = db.orders.find((x) => x.id == id) || fail("err.orderNotFound");
  if (o.status != "pending") return;
  o.status = "closed";
  o.completed_at = at(ctx);
}
