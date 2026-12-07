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
export const DATED = ["Sales", "Movements", "Orders"];
/** The shop's history narrowed to the dates picked (a whole day each end). */
export function inRange(s, { from = "", to = "" } = {}) {
  if (!from && !to) return s;
  const a = from ? new Date(from + "T00:00:00").getTime() : -Infinity,
    b = to ? new Date(to + "T00:00:00").getTime() + 864e5 : Infinity,
    on = (x) => {
      const v = new Date(x).getTime();
      return v >= a && v < b;
    },
    sales = (s.sales || []).filter((x) => on(x.created_at)),
    kept = new Set(sales.map((x) => x.id));
  return {
    ...s,
    sales,
    saleLines: (s.saleLines || []).filter((l) => kept.has(l.sale_id)),
    returns: (s.returns || []).filter((r) => on(r.created_at)),
    movements: (s.movements || []).filter((m) => on(m.created_at)),
    orders: (s.orders || []).filter((o) => on(o.created_at)),
    // a delivery scanned or checked in these dates
    waiting: (s.waiting || []).filter((w) => on(w.created_at) || (w.checked_at && on(w.checked_at))),
  };
}
