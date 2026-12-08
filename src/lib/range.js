// The dates picked on the Export page: sales, movements and orders between
// them. Kept apart from export.js (which loads fonts) so the tests can load it.
// From / To (YYYY-MM-DD, either may be empty), kept on this device only.
const RANGE = "rapidewms.repRange";
export function repRange() {
  try {
    const r = JSON.parse(localStorage[RANGE] || "null");
    if (r && typeof r == "object") return { from: String(r.from || ""), to: String(r.to || "") };
  } catch {}
  return { from: "", to: "" };
}
export function setRepRange(r) {
  try {
    localStorage[RANGE] = JSON.stringify({ from: r.from || "", to: r.to || "" });
  } catch {}
}
/** The sets the dates apply to; the others are as of now. */
export const DATED = ["Sales", "Movements", "Orders", "Staff"];
/** Days of history each device keeps (remote.js reload); older dates are
 * downloaded for an export (store.history). */
const KEEP_DAYS = 30;
/** The most days one export may cover. */
export const MAX_DAYS = 366;
// From after To was meant the other way round (swapped when used, not while typing).
export const ordered = ({ from = "", to = "" } = {}) => (from && to && from > to ? { from: to, to: from } : { from, to });
/** The dates as times: from the start of From to the end of To (open when empty). */
export function bounds(range = {}) {
  const { from, to } = ordered(range);
  return {
    a: from ? new Date(from + "T00:00:00").getTime() : -Infinity,
    b: to ? new Date(to + "T00:00:00").getTime() + 864e5 : Infinity,
  };
}
/** Whole days the dates cover (To empty: up to today); 0 with no From. */
export function spanDays(range) {
  const { a, b } = bounds(range);
  return a == -Infinity ? 0 : Math.ceil((Math.min(b, Date.now()) - a) / 864e5);
}
/** From reaches back further than this device keeps: the export downloads those dates. */
export const needsHistory = (range) => {
  const { a } = bounds(range);
  return a > -Infinity && a < Date.now() - KEEP_DAYS * 864e5;
};
/** The shop's history narrowed to the dates picked (a whole day each end).
 * salesAll keeps every sale, so a refund or a movement in these dates still
 * finds its receipt when the sale was made before them. */
export function inRange(s, range = {}) {
  const { from, to } = ordered(range);
  if (!from && !to) return s;
  const { a, b } = bounds(range),
    on = (x) => {
      const v = new Date(x).getTime();
      return v >= a && v < b;
    },
    sales = (s.sales || []).filter((x) => on(x.created_at)),
    kept = new Set(sales.map((x) => x.id));
  return {
    ...s,
    // the dates themselves, for a report that checks each action's own time (Staff)
    range: { a, b },
    salesAll: s.salesAll || s.sales || [],
    sales,
    saleLines: (s.saleLines || []).filter((l) => kept.has(l.sale_id)),
    returns: (s.returns || []).filter((r) => on(r.created_at)),
    movements: (s.movements || []).filter((m) => on(m.created_at)),
    orders: (s.orders || []).filter((o) => on(o.created_at)),
    transfers: (s.transfers || []).filter((x) => on(x.created_at)),
    // a delivery scanned or checked in these dates
    waiting: (s.waiting || []).filter((w) => on(w.created_at) || (w.checked_at && on(w.checked_at))),
  };
}
