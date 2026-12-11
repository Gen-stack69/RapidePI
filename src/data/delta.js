// Merging what changed on the server (022 sync_changes) into a device's copy
// of the shop, instead of downloading the whole shop again. Pure: the copy
// goes in, a new copy comes out; tested in scripts/test-units.mjs.

// The copy's lists and the database tables they come from. Lots are kept as
// two lists (dated, and the no-date batches of 019) and handled apart.
const LISTS = {
  items: "items",
  orders: "orders",
  orderLines: "order_lines",
  movements: "movements",
  sales: "sales",
  saleLines: "sale_lines",
  tills: "tills",
  packs: "packs",
  packReceipts: "pack_receipts",
  customers: "customers",
  locations: "locations",
  places: "item_places",
  transfers: "transfers",
  returns: "returns",
  waiting: "deliveries_waiting",
};
const DAY = 864e5;
const t = (x) => new Date(x).getTime();
const asc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Each list's order: [a key worked out once per row, 1 up / -1 down]; ties by
// id. Working the key out in every comparison (dates, text) made sorting a
// 50,000-product shop take most of a second each time the app opened.
const time = (r) => Date.parse(r.created_at) || 0;
const lower = (f) => (r) => String(r[f] ?? "").toLowerCase();
const ORDER = {
  items: [lower("sku"), 1],
  orders: [time, -1],
  orderLines: [time, 1],
  movements: [time, -1],
  sales: [time, -1],
  saleLines: [time, -1],
  tills: [time, 1],
  packs: [time, 1],
  packReceipts: [time, 1],
  customers: [lower("name"), 1],
  locations: [lower("code"), 1],
  places: [() => 0, 1],
  transfers: [time, -1],
  returns: [time, -1],
  waiting: [time, -1],
  lots: [(r) => r.expiry, 1],
  ulots: [time, 1],
};
function sortList(k, rows) {
  const [key, dir] = ORDER[k];
  return rows
    .map((r) => [key(r), String(r.id), r])
    .sort((a, b) => dir * asc(a[0], b[0]) || asc(a[1], b[1]))
    .map((x) => x[2]);
}

// Rows by id: changed ones replace or join, deleted ones leave.
function merge(rows, changed, gone) {
  const m = new Map((rows || []).map((r) => [r.id, r]));
  for (const r of changed || []) m.set(r.id, r);
  for (const id of gone || []) m.delete(id);
  return [...m.values()];
}
// The usual case, a few rows of a big list changed or new (a product's stock
// after a sale, the sale itself): changed ones go where they were, new ones
// straight into their place, and the list is sorted again only if a changed
// one moved.
function mergeList(k, rows = [], changed = [], gone) {
  if (!gone?.size && changed.length) {
    const byId = new Map(changed.map((r) => [r.id, r])),
      at = [];
    const out = rows.map((r, i) => {
      const n = byId.get(r.id);
      if (!n) return r;
      at.push(i);
      byId.delete(r.id);
      return n;
    });
    const [key, dir] = ORDER[k],
      inOrder = (a, b) => (dir * asc(key(a), key(b)) || asc(String(a.id), String(b.id))) <= 0;
    if (byId.size <= 50 && at.every((i) => (i == 0 || inOrder(out[i - 1], out[i])) && (i == out.length - 1 || inOrder(out[i], out[i + 1])))) {
      for (const r of byId.values()) {
        let lo = 0,
          hi = out.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (inOrder(out[mid], r)) lo = mid + 1;
          else hi = mid;
        }
        out.splice(lo, 0, r);
      }
      return out;
    }
  }
  return sortList(k, merge(rows, changed, gone));
}
// A list with nothing taken out stays the same list (see partDiff).
const keep = (rows, ok) => {
  const out = rows.filter(ok);
  return out.length == rows.length ? rows : out;
};

/** server: the copy ({items, lots, ulots, sales, …}). ch: sync_changes()'s
 * answer. now: for the 30-day window of sales, sale lines, movements and moves.
 * A list nothing happened to is kept as it is (same array, not sorted again):
 * at 50,000 products, sorting every list after every sale took longer than the sale. */
export function mergeChanges(server, ch, now = Date.now()) {
  const gone = new Map();
  for (const d of ch.deleted || []) (gone.get(d.t) || gone.set(d.t, new Set()).get(d.t)).add(d.id);
  const out = { ...server };
  for (const [k, table] of Object.entries(LISTS))
    out[k] = ch[table]?.length || gone.has(table) || !server[k] ? mergeList(k, server[k], ch[table], gone.get(table)) : server[k];

  if (ch.lots?.length || gone.has("lots") || !server.lots) {
    const lots = merge([...(server.lots || []), ...(server.ulots || [])], ch.lots, gone.get("lots"));
    out.lots = sortList("lots", lots.filter((l) => l.expiry));
    out.ulots = sortList("ulots", lots.filter((l) => !l.expiry));
  }

  // The same window as a full download: older history leaves the copy.
  const since = now - 30 * DAY,
    recent = (r) => Date.parse(r.created_at) >= since;
  out.movements = keep(out.movements, recent);
  out.sales = keep(out.sales, recent);
  out.saleLines = keep(out.saleLines, recent);
  out.transfers = keep(out.transfers, recent);
  out.returns = keep(out.returns, recent);
  out.waiting = keep(out.waiting, (w) => w.status == "waiting" || recent(w) || (w.checked_at && t(w.checked_at) >= since));
  out.packReceipts = keep(out.packReceipts, (r) => r.size == null || recent(r));

  if (ch.settings) out.settings = ch.settings;
  if (ch.shop) out.shop = { ...server.shop, ...ch.shop };
  return out;
}

/** A downloaded copy's lists put in the order mergeChanges() keeps them. */
export function sortCopy(copy) {
  for (const k of [...Object.keys(LISTS), "lots", "ulots"]) if (copy[k]) copy[k] = sortList(k, copy[k]);
  return copy;
}

// ---------- the copy on the device, in parts (cache.js) ----------
// Each list is kept in PARTS parts, a row's part set by its id, so it stays in
// the same part when it changes. After a change only the parts it touched are
// saved again: a sale on another till re-saves a few parts of a few hundred
// rows, not the whole shop (about 30 MB at 50,000 products). Each list's order
// is kept too (its ids, part "order"), so opening the app doesn't sort 50,000
// products again; it is saved only when the order changed. Dated and no-date
// batches are one list, "lots" (a batch can move from one to the other).
const PARTS = 128;
const KEPT = [...Object.keys(LISTS), "lots"];
const listOf = (copy, k) => (k == "lots" ? [...(copy.lots || []), ...(copy.ulots || [])] : copy[k] || []);
function partOf(id) {
  let h = 0;
  for (const c of String(id)) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return (h >>> 0) % PARTS;
}
const split = (rows, only) => {
  const by = new Map(only ? [...only].map((p) => [p, []]) : []);
  for (const r of rows) {
    const p = partOf(r.id);
    if (only) by.get(p)?.push(r);
    else (by.get(p) || by.set(p, []).get(p)).push(r);
  }
  return by;
};
const ids = (rows) => rows.map((r) => r.id);

/** Every part of a copy, to save it whole: [list, part, rows]. */
export const allParts = (copy) =>
  KEPT.flatMap((k) => {
    const rows = listOf(copy, k);
    return rows.length ? [...[...split(rows)].map(([p, L]) => [k, p, L]), [k, "order", ids(rows)]] : [];
  });

/** The parts to save when copy `before` became `after`: those holding a row
 * that is a new object (merge() keeps an unchanged row as the same object), or
 * one that left (deleted, or older than the 30 days kept), and a list's order
 * when it changed. An empty part goes. */
export function partDiff(before, after) {
  const put = [],
    del = [];
  for (const k of KEPT) {
    if (k == "lots" ? before.lots === after.lots && before.ulots === after.ulots : before[k] === after[k]) continue;
    const rows = listOf(after, k),
      was = listOf(before, k),
      dirty = new Set();
    let moved = rows.length != was.length;
    if (!moved)
      // the same length (rows changed where they were): compare place by place
      rows.forEach((r, i) => {
        if (r === was[i]) return;
        dirty.add(partOf(r.id)).add(partOf(was[i].id));
        if (r.id !== was[i].id) moved = true;
      });
    else {
      const old = new Map(was.map((r) => [r.id, r]));
      for (const r of rows) {
        if (old.get(r.id) !== r) dirty.add(partOf(r.id));
        old.delete(r.id);
      }
      for (const id of old.keys()) dirty.add(partOf(id));
    }
    if (dirty.size) for (const [p, L] of split(rows, dirty)) L.length ? put.push([k, p, L]) : del.push([k, p]);
    if (moved) rows.length ? put.push([k, "order", ids(rows)]) : del.push([k, "order"]);
  }
  return { put, del };
}

/** A copy's lists from its saved parts ([list, part, rows or ids]), in
 * mergeChanges()'s order: from the saved order, or sorted when it doesn't
 * match the rows (never trusted blindly). */
export function fromParts(parts) {
  const by = Object.fromEntries(KEPT.map((k) => [k, []])),
    order = {};
  for (const [k, p, v] of parts) if (by[k]) p == "order" ? (order[k] = v) : by[k].push(...v);
  const out = {};
  for (const k of KEPT) {
    const rows = by[k],
      o = order[k],
      m = o?.length == rows.length && new Map(rows.map((r) => [r.id, r])),
      inOrder = m && o.map((id) => m.get(id));
    if (inOrder && !inOrder.includes(undefined)) {
      if (k == "lots") {
        out.lots = inOrder.filter((l) => l.expiry);
        out.ulots = inOrder.filter((l) => !l.expiry);
      } else out[k] = inOrder;
    } else if (k == "lots") {
      out.lots = sortList("lots", rows.filter((l) => l.expiry));
      out.ulots = sortList("ulots", rows.filter((l) => !l.expiry));
    } else out[k] = sortList(k, rows);
  }
  return out;
}
