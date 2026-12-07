// Form values -> table rows, shared by both backends (remote.js, local.js).
import { err } from "../i18n/index.js";
import { kipPer } from "../lib/rates.js";

const fail = (code, params) => {
  throw err(code, params);
};

/** Rows of a product import that can be added: not a SKU the shop has, and
 * not a barcode (or code) already on a product or a box, here or earlier in
 * the file (025: one barcode, one product). The rest count as skipped. */
export const importable = (list, items, packs) => importPlan(list, items, packs).add;

/** importable(), with the reason for each row it skips: { add, skip: [{ x, why }] },
 * why "sku" (the SKU is already a product, or twice in the file) or "code"
 * (the barcode is already on a product or a box). The import preview and
 * its result use it (#14). */
export function importPlan(list, items, packs) {
  const key = (v) => String(v ?? "").trim().toLowerCase(),
    skus = new Set(items.map((i) => key(i.sku))),
    codes = new Set([...items.flatMap((i) => [i.barcode, i.sku]), ...packs.map((p) => p.barcode)].filter(Boolean).map(key)),
    add = [],
    skip = [];
  for (const x of list) {
    const sku = key(x.sku),
      code = key(x.barcode || x.sku),
      why = !sku || skus.has(sku) ? "sku" : codes.has(code) ? "code" : null;
    if (why) {
      skip.push({ x, why });
      continue;
    }
    skus.add(sku);
    codes.add(code).add(sku);
    add.push(x);
  }
  return { add, skip };
}

// Why stock left (025): the codes the database takes for each. A write-off
// uses the "remove" ones. "other" needs words.
export const REASONS = {
  remove: ["damaged", "expired", "theft", "own_use", "count", "returned", "other"],
  void: ["wrong_item", "changed_mind", "duplicate", "other"],
  // a customer return (035)
  return: ["changed_mind", "wrong_item", "damaged", "expired", "other"],
  // goods turned away when a delivery is checked (036)
  check: ["damaged", "wrong_item", "expired", "other"],
};
/** A reason { code, text } checked as use_reason() does, or it throws. */
export function checkReason(kind, r) {
  const code = String(r?.code || "").trim(),
    text = String(r?.text || "").trim().slice(0, 200);
  if (!REASONS[kind].includes(code) || (code == "other" && !text)) fail("err.needReason");
  return { code, text: text || null };
}

/** A typed amount as a number of 0 or more. "1e999" is Infinity in JavaScript,
 * which the database refuses (008_hardening.sql), so it counts as 0 like any
 * other unreadable entry. */
export const amount = (v) => {
  const n = +v;
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** The cost of one unit of a delivery (026), or null for none: an empty box,
 * or not a number. Below zero is refused, as the database does. */
export function unitCost(v) {
  if (v == null || String(v).trim() == "") return null;
  const n = +v;
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n >= 1e12) fail("err.costBad");
  return n;
}

/** A delivery's cost (026, 027): a kip amount, or { currency, amount, rate }
 * for one in baht, dollars or yuan. Gives { unit_cost (kip), cost_currency,
 * cost_orig, cost_rate } (the last three only for another currency), or null
 * for none. The kip is orig x rate, as delivery_kip() works it out. */
export function deliveryCost(v) {
  if (v == null || v === "") return null;
  if (typeof v != "object") {
    const c = unitCost(v);
    return c == null ? null : { unit_cost: c };
  }
  const cur = ["THB", "USD", "CNY"].includes(v.currency) ? v.currency : "LAK";
  if (cur == "LAK") return deliveryCost(v.amount ?? null);
  const a = unitCost(v.amount);
  if (a == null) return null;
  const r = +v.rate;
  if (!(r > 0 && r < 1e9)) fail("err.rateBad");
  return { unit_cost: Math.round(a * r * 100) / 100, cost_currency: cur, cost_orig: a, cost_rate: r };
}

/** Prices and cost belong to the owner (008_hardening.sql). Staff editing a
 * product send none of them, so the database never sees them try. */
export const PRICE_KEYS = ["price", "price_wholesale", "wholesale_min_qty", "cost", "cost_orig", "cost_currency"];
export function keepOwnerPrices(row, id, owner) {
  if (id && !owner) for (const k of PRICE_KEYS) delete row[k];
  return row;
}

/** The product form's unit and cost. A cost typed in THB, USD or CNY is
 * stored in Kip at today's internet rate; what was typed is kept beside it. */
export function costFields(f) {
  const cur = ["THB", "USD", "CNY"].includes(f.cost_currency) ? f.cost_currency : "LAK",
    typed = amount(f.cost),
    rate = kipPer(cur);
  if (cur != "LAK" && !(rate > 0)) fail("err.noRate", { cur });
  return {
    unit: String(f.unit || "").trim().slice(0, 20),
    cost_currency: cur,
    cost_orig: cur == "LAK" ? null : typed,
    cost: Math.round(typed * rate * 100) / 100,
  };
}
/** A pack form ({ name, size, barcode, price }). An empty size means "count
 * later" (010_receive_packs.sql): size null, and then no price either. */
export function packRow(f) {
  const name = String(f.name || "").trim().slice(0, 30),
    blank = f.size == null || String(f.size).trim() == "",
    size = blank ? null : +f.size,
    price = amount(f.price);
  if (!name) fail("err.packName");
  if (!blank && !(size > 1 && Number.isFinite(size))) fail("err.packSize");
  if (blank && price > 0) fail("err.packCountFirst");
  return { name, size, barcode: String(f.barcode || "").trim() || null, price };
}

/** Boxes of a pack still waiting to be counted (size null), from the copy in hand. */
export const waitingBoxes = (receipts, packId) =>
  (receipts || []).filter((r) => r.pack_id == packId && r.size == null).reduce((a, r) => a + +r.boxes, 0);
