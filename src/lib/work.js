// Worker mode: the lists the four warehouse jobs work through. Pure (state in,
// lists out), so the rules are tested without a screen.
import { linesOf, toCome } from "./report.js";

// Quantities may have decimals (kg, litres); keep sums free of float dust.
export const r3 = (n) => Math.round(n * 1000) / 1000;
// "A-2" before "A-10", as a worker walks the shelves.
const byCode = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const live = (s) => new Map(s.locations.filter((l) => !l.retired_at).map((l) => [l.id, l]));

/** Orders still waiting, of one type ("in" or "out"), oldest first. */
export const waitingOrders = (s, type) =>
  s.orders.filter((o) => o.type == type && o.status == "pending").sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

/** An order's lines with something still to come: [{ line, item, left }]. */
export const openLines = (s, o) =>
  linesOf(s, o)
    .map((line) => ({ line, item: s.items.find((i) => i.id == line.item_id), left: r3(toCome(line)) }))
    .filter((x) => x.item && x.left > 0);

/** Products with stock in "Not placed", to be put on a shelf: [{ item, n }], by
 * name. What is placed is added up once per product (apply.js unplaced, but in
 * one pass over the places: the list is drawn on every scan, in big shops too). */
export function putList(s) {
  const placed = new Map();
  for (const p of s.places) placed.set(p.item_id, (placed.get(p.item_id) || 0) + +p.qty);
  return s.items
    .map((item) => ({ item, n: r3(Math.max(+item.qty, 0) - (placed.get(item.id) || 0)) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => byCode(a.item.name, b.item.name));
}

/** The shelves that already hold a product, as suggestions: [{ loc, qty }], most first. */
export function shelvesOf(s, itemId) {
  const L = live(s);
  return s.places
    .filter((p) => p.item_id == itemId && +p.qty > 0 && L.has(p.location_id))
    .map((p) => ({ loc: L.get(p.location_id), qty: +p.qty }))
    .sort((a, b) => b.qty - a.qty || byCode(a.loc.code, b.loc.code));
}

/**
 * An outbound order's pick list: where to take each product from, as stops in
 * walking order (by shelf code; "Not placed" last). A line is taken from the
 * shelves that hold it, in shelf order, and what they can't cover from Not
 * placed. [{ key, line, item, place, code, qty }]; place "" is Not placed.
 */
export function pickList(s, o) {
  const L = live(s),
    stops = [];
  for (const { line, item, left } of openLines(s, o)) {
    let want = left;
    const held = s.places
      .filter((p) => p.item_id == item.id && +p.qty > 0 && L.has(p.location_id))
      .map((p) => ({ place: p.location_id, code: L.get(p.location_id).code, qty: +p.qty }))
      .sort((a, b) => byCode(a.code, b.code));
    for (const h of held) {
      if (want <= 0) break;
      const q = r3(Math.min(want, h.qty));
      stops.push({ key: line.id + ":" + h.place, line: line.id, item: item.id, place: h.place, code: h.code, qty: q });
      want = r3(want - q);
    }
    if (want > 0) stops.push({ key: line.id + ":", line: line.id, item: item.id, place: "", code: "", qty: want });
  }
  return stops.sort((a, b) => (a.place ? 0 : 1) - (b.place ? 0 : 1) || byCode(a.code, b.code));
}

/** The numbers on the worker's home tiles. places: the shop uses shelves
 * (with none, nothing is ever "to put away"). */
export const jobCounts = (s, places) => ({
  recv: waitingOrders(s, "in").length,
  put: places ? putList(s).length : 0,
  pick: waitingOrders(s, "out").length,
});
