// The printed-form layout of every export (Excel, PDF, print), laid out like a
// Lao warehouse form: shop and report title on top, date and document number
// on the right, numbered rows (ລດ) grouped with a total under each group, a
// summary, and signature lines at the bottom.
//
// The model is plain data, so the three outputs draw the same report:
//   { key, shop, title, date, no, by, period,
//     tables: [{ title, cols: [{ h, type }], groups: [{ title, rows, total }], grand }],
//     summary: [[label, value, type]], sign: [role, ...] }
// A column type is "s" text, "c" centred text, "n" a quantity, "m" an amount in kip.
// Quantities are only added up when the rows share one unit: 12 boxes and
// 3 cartons do not make 15 of anything.
import { t } from "../i18n/index.js";
import { saleNo, unplaced } from "../data/apply.js";
import { daysLeft, status, SOON_DAYS } from "./expiry.js";
import { colName } from "./xlsxw.js";

/** A product's category to show. "General" is what a product without one is
 * saved with (remote.js saveItem, imports): shown in the person's language. */
export const catText = (c) => {
  const s = String(c ?? "").trim();
  return !s || s == "General" ? t("cat.general") : s;
};

const p2 = (n) => String(n).padStart(2, "0");
const asDate = (x) => (typeof x == "string" && /^\d{4}-\d{2}-\d{2}$/.test(x) ? new Date(x + "T00:00:00") : new Date(x));
/** 05/09/2026: one date format in every report, day first. */
export const dmy = (x) => {
  if (!x) return "";
  const d = asDate(x);
  return isNaN(d) ? "" : `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
};
/** 05/09/2026 14:03 */
export const dmyhm = (x) => {
  if (!x) return "";
  const d = asDate(x);
  return isNaN(d) ? "" : `${dmy(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

// Document number prefix: STK-20261120.
const PREFIX = { Inventory: "STK", Sales: "SAL", Expiry: "EXP", Orders: "ORD", Movements: "MOV", Places: "LOC", Staff: "STF" };
const SIGN = {
  Inventory: ["counted", "whHead", "stockAcct"],
  Places: ["counted", "whHead", "stockAcct"],
  Expiry: ["counted", "whHead", "stockAcct"],
  Orders: ["prepared", "whHead", "stockAcct"],
  Movements: ["prepared", "whHead", "stockAcct"],
  Sales: ["cashier", "acct", "manager"],
  Staff: ["prepared", "manager"],
};

const col = (k, type = "s") => ({ h: t("rp.c." + k), type });

// A movement's note in words ("scan" → "Scanned"); a note typed by hand stays as it is.
const NOTES = ["scan", "box", "box counted", "box count fixed", "order", "manual", "in", "out", "import", "initial", "edit", "count", "sale", "void", "return", "written off", "expired", "ship"];
export const noteText = (n) => (NOTES.includes(String(n || "").toLowerCase()) ? t("mk.note." + String(n).toLowerCase().replace(/ /g, "_")) : n || "");

// ---------- what kind of stock change a movement is ----------
// The order the movement report shows them in.
export const MOVE_KINDS = ["received", "approved", "returned", "voidBack", "sold", "shipped", "writtenOff", "counted", "other"];
const IN_NOTES = new Set(["scan", "box", "box counted", "box count fixed", "order", "manual", "in", "import", "initial"]),
  OUT_NOTES = new Set(["scan", "order", "manual", "out", "ship"]);
/** kinds(s).of(m): the kind of a movement (MOVE_KINDS). Stock that came in
 * when a delivery check (036) was approved is "approved": the approval's
 * movement is a scan-in of that product, that many, at the time it was
 * checked. kinds(s).returnOf(m): the customer return (035) a movement put
 * back, with its sale. */
export function kinds(s) {
  // The approved checks by product, amount and 2-minute slot, so a year of
  // movements finds its check at once instead of searching every check.
  const slot = (v) => Math.floor(v / 120e3),
    checked = new Map(),
    used = new Set(),
    approvedIds = new Set();
  for (const w of s.waiting || [])
    if (w.status == "done" && +w.good > 0) {
      const v = new Date(w.checked_at).getTime(),
        k = `${w.item_id}|${+w.good}|${slot(v)}`;
      (checked.get(k) || checked.set(k, []).get(k)).push([w, v]);
    }
  for (const m of s.movements || []) {
    if (m.type != "in" || m.note != "scan" || !checked.size) continue;
    const v = new Date(m.created_at).getTime();
    let w = null;
    for (let d = -1; d <= 1 && !w; d++)
      for (const [c, at] of checked.get(`${m.item_id}|${+m.qty}|${slot(v) + d}`) || [])
        if (!used.has(c) && Math.abs(at - v) < 120e3) {
          w = c;
          break;
        }
    if (w) {
      used.add(w);
      approvedIds.add(m.id);
    }
  }
  const sale = new Map((s.salesAll || s.sales || []).map((x) => [x.id, x])),
    returnOf = (m) => {
      if (m.type != "in" || m.note != "return") return null;
      const r = (s.returns || []).find(
        (r) => r.item_id == m.item_id && r.restock && String(r.created_at) == String(m.created_at) && (r.expiry || null) == (m.expiry || null),
      );
      return r ? { ...r, sale: sale.get(r.sale_id) } : null;
    };
  const of = (m) => {
    const note = String(m.note || "").toLowerCase();
    if (m.reason_code == "count" || note == "count") return "counted";
    if (m.type == "in") {
      if (approvedIds.has(m.id)) return "approved";
      if (note == "return") return "returned";
      if (note == "void") return "voidBack";
      return IN_NOTES.has(note) && !m.reason_code ? "received" : "other";
    }
    if (m.sale_id) return "sold";
    if (m.reason_code || note == "written off" || note == "expired") return "writtenOff";
    return OUT_NOTES.has(note) ? "shipped" : "other";
  };
  return { of, returnOf };
}

/** Why stock left (025): "Damaged", or "Other: fell off the van". */
export const reasonLabel = (code, text) => (code ? t("reason." + code) + (text ? ": " + text : "") : "");
// Someone who is or was in the shop (037: the owner's and managers' devices
// know everyone, with "(left)" for someone no longer in it).
const person = (s, id) => (s.names || []).find((m) => m.user_id == id);
const left = (p) => (p?.left_at ? " " + t("rp.left") : "");
/** Who did it: an email when this device knows it, else the start of the
 * user id, so two people still differ. */
export const whoOf = (s, id) => {
  if (!id) return "";
  if (id == s.user?.id) return s.user.email || "";
  const p = person(s, id);
  return p?.email ? p.email + left(p) : String(id).slice(0, 8);
};
/** Who did it, short, for a screen: "you", or the name before the @.
 * Empty when this device doesn't know the person (a cashier's device): a
 * code would mean nothing there. */
export const whoShort = (s, id) => {
  if (!id) return "";
  if (id == s.user?.id) return t("sys.you");
  const p = person(s, id);
  return p?.email ? p.email.split("@")[0] + left(p) : "";
};
/** owner / manager / cashier, as far as this device knows. */
const roleOf = (s, id) => {
  const r = id == s.user?.id ? s.role : person(s, id)?.role;
  return r ? t("role." + r) : "";
};

// ---------- who did what (Staff activity) ----------
/** What a person's day is counted in: receipts sold, sales voided, customer
 * returns, stock received / shipped out / written off / count corrections /
 * other changes, deliveries scanned for checking and checked (036), and
 * moves between places (033). */
const STAFF_KEYS = ["receipts", "voids", "returns", "received", "shipped", "writtenOff", "counted", "other", "scanned", "checked", "moves"];
/** One row per person and day: each action counted at its own time (inside
 * the dates picked, s.range), the kip they sold, their first and last action.
 * A sale counts for its cashier; a void for who voided it; stock that came
 * back with a void, a return or an approved check is not counted again. */
export function staffWork(s) {
  const kind = kinds(s),
    days = new Map(),
    inside = (v) => !s.range || (v >= s.range.a && v < s.range.b);
  const add = (who, at, k, kip = 0) => {
    const v = new Date(at).getTime();
    if (!who || !at || isNaN(v) || !inside(v)) return;
    const d = new Date(v),
      day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
      key = who + "|" + day;
    let r = days.get(key);
    if (!r) days.set(key, (r = { who, day, first: v, last: v, sales: 0, ...Object.fromEntries(STAFF_KEYS.map((x) => [x, 0])) }));
    r[k]++;
    r.sales += kip;
    r.first = Math.min(r.first, v);
    r.last = Math.max(r.last, v);
  };
  // Every sale known (salesAll): one made before the dates may be voided in them.
  for (const x of s.salesAll || s.sales || [])
    if (x.status == "void") add(x.voided_by, x.voided_at || x.created_at, "voids");
    else add(x.cashier, x.created_at, "receipts", +x.total || 0);
  // One return of several products is one action.
  const seen = new Set();
  for (const r of s.returns || []) {
    const k = r.created_by + "|" + r.sale_id + "|" + r.created_at;
    if (!seen.has(k) && seen.add(k)) add(r.created_by, r.created_at, "returns");
  }
  const MOVE = { received: "received", shipped: "shipped", writtenOff: "writtenOff", counted: "counted", other: "other" };
  for (const m of s.movements || []) {
    const k = MOVE[kind.of(m)];
    if (k) add(m.created_by, m.created_at, k);
  }
  for (const w of s.waiting || []) {
    add(w.created_by, w.created_at, "scanned");
    if (w.status == "done") add(w.checked_by, w.checked_at, "checked");
  }
  for (const x of s.transfers || []) add(x.created_by, x.created_at, "moves");
  return [...days.values()].map((r) => ({ ...r, actions: STAFF_KEYS.reduce((a, k) => a + r[k], 0) }));
}
// ---------- write-offs by person ----------
/** What each person wrote off (a write-off, or stock taken out by hand with a
 * reason) in each of the periods asked for ([from, to] times in ms): how many
 * times, and what it was worth at the product's cost today (items.cost), in
 * all and by reason. Biggest value first. Units aren't added up: 12 boxes and
 * 3 pieces don't make 15 of anything. A PIN proves who did it; this shows the
 * owner how much (a dishonest manager hides loss as write-offs). One pass for
 * all the periods: the dashboard asks for two weeks on every redraw, over 30
 * days of movements (every sale line is one). */
export function writeOffsIn(s, periods) {
  // Whether a movement is a write-off doesn't depend on the delivery checks
  // or returns, so kinds() is built without them.
  const kind = kinds({ movements: [], waiting: [] }),
    per = periods.map(() => new Map());
  // the products by id and sku, made only once a write-off needs a price
  let byId, bySku;
  for (const m of s.movements || []) {
    // the kind first: most movements are sale lines, and reading a date is the slow part
    if (m.sale_id || m.type != "out" || kind.of(m) != "writtenOff") continue;
    const v = new Date(m.created_at).getTime(),
      i = periods.findIndex(([a, b]) => v >= a && v < b);
    if (i < 0) continue;
    if (!byId) {
      byId = new Map(s.items.map((x) => [x.id, x]));
      bySku = new Map(s.items.map((x) => [x.sku, x]));
    }
    const it = byId.get(m.item_id) || bySku.get(m.sku),
      kip = Math.abs(+m.qty || 0) * (+it?.cost || 0),
      // a write-off from before reasons (025) was always an expired batch
      code = m.reason_code || "expired",
      who = m.created_by || "";
    let p = per[i].get(who);
    if (!p) per[i].set(who, (p = { who, n: 0, value: 0, reasons: {} }));
    const r = (p.reasons[code] ||= { n: 0, value: 0 });
    p.n++;
    p.value += kip;
    r.n++;
    r.value += kip;
  }
  return per.map((m) => [...m.values()].sort((x, y) => y.value - x.value || y.n - x.n));
}
/** writeOffsIn for one period (open at either end when left out). */
export const writeOffsBy = (s, a = -Infinity, b = Infinity) => writeOffsIn(s, [[a, b]])[0];
/** The reasons in the order the − form lists them (fields.js), then any other. */
export const REASON_ORDER = ["expired", "damaged", "theft", "own_use", "returned", "other"];

/** A place's code by id ("" for none: Not placed, 033). */
export const placeCode = (s, id) => (!id ? "" : (s.locations || []).find((l) => l.id == id)?.code || "?");
/** The places in reading order: each site, then its shelf spots, by code. */
export const placeOrder = (s) => {
  const live = (s.locations || []).filter((l) => !l.retired_at),
    byCode = (a, b) => String(a.code).localeCompare(String(b.code));
  return live
    .filter((l) => l.kind == "site")
    .sort(byCode)
    .flatMap((site) => [site, ...live.filter((l) => l.parent_id == site.id).sort(byCode)]);
};
const sum = (rows, i) => rows.reduce((a, r) => a + (+r[i] || 0), 0);
const oneUnit = (units) => new Set(units.map((u) => String(u || "").trim().toLowerCase())).size <= 1;
/** A total row: the label first, then the sums at their column numbers. */
const totalRow = (n, label, sums) => {
  const r = Array(n).fill("");
  r[0] = label;
  for (const [i, v] of Object.entries(sums)) if (v !== null) r[i] = v;
  return r;
};
const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""));

// ---------- orders (029) ----------
/** An order's number, for the screen and the printed form: ORD-20261201-3F2A. */
export const orderNo = (o) => {
  const d = asDate(o.created_at);
  return `ORD-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${String(o.id).slice(0, 4).toUpperCase()}`;
};
export const linesOf = (s, o) => (s.orderLines || []).filter((l) => l.order_id == o.id);
/** What is still to come of a line; never below zero (more may come than ordered). */
export const toCome = (l) => Math.max(+l.qty - +l.received, 0);
/** Waiting, Partly received (or sent), Done or Closed. */
export const orderStatus = (s, o) =>
  t(
    o.status == "done"
      ? "xw.done"
      : o.status == "closed"
        ? "xw.closed"
        : linesOf(s, o).some((l) => +l.received > 0)
          ? o.type == "in"
            ? "xw.partIn"
            : "xw.partOut"
          : "xw.pending",
  );
const number = (rows) => rows.map((r, i) => [i + 1, ...r]);

/** "13 × Carton (12) + 7": stock counted in the product's biggest pack. */
function inPacks(qty, p) {
  const q = +qty,
    size = +p?.size;
  if (!p || !(size > 1) || !(q > 0) || !Number.isInteger(q)) return "";
  const full = Math.floor(q / size),
    rest = q % size;
  if (!full) return "";
  return `${full} × ${p.name} (${size})` + (rest ? ` + ${rest}` : "");
}

const BUILD = {
  Inventory(s) {
    const big = new Map();
    for (const p of s.packs || [])
      if (+p.size > 1 && !(+big.get(p.item_id)?.size >= +p.size)) big.set(p.item_id, p);
    const cols = [
      col("no", "c"),
      col("sku"),
      col("barcode"),
      col("name"),
      col("unit", "c"),
      col("packs"),
      col("qty", "n"),
      col("min", "n"),
      col("cost", "m"),
      col("price", "m"),
      col("value", "m"),
      col("note"),
    ];
    const n = cols.length,
      cats = new Map();
    for (const i of [...s.items].sort(byName)) {
      const c = catText(i.category);
      if (!cats.has(c)) cats.set(c, []);
      cats.get(c).push(i);
    }
    const note = (i) => (+i.qty <= 0 ? t("rp.out") : +i.qty < +i.min_qty ? t("rp.low") : "");
    const groups = [...cats.keys()]
      .sort((a, b) => a.localeCompare(b))
      .map((c) => {
        const list = cats.get(c),
          rows = number(
            list.map((i) => [
              i.sku,
              i.barcode || "",
              i.name,
              i.unit || "",
              inPacks(i.qty, big.get(i.id)),
              +i.qty,
              +i.min_qty,
              +i.cost,
              +i.price || 0,
              i.qty * i.cost,
              note(i),
            ]),
          );
        return {
          title: c,
          rows,
          total: totalRow(n, t("rp.total") + " " + c, {
            6: oneUnit(list.map((i) => i.unit)) ? sum(rows, 6) : null,
            10: sum(rows, 10),
          }),
        };
      });
    const all = groups.flatMap((g) => g.rows),
      value = s.items.reduce((a, i) => a + i.qty * i.cost, 0),
      atPrice = s.items.reduce((a, i) => a + i.qty * (+i.price || 0), 0);
    return {
      tables: [
        {
          cols,
          groups,
          grand:
            groups.length > 1
              ? totalRow(n, t("rp.grand"), { 6: oneUnit(s.items.map((i) => i.unit)) ? sum(all, 6) : null, 10: value })
              : null,
        },
      ],
      summary: [
        [t("rp.s.products"), s.items.length, "n"],
        [t("rp.s.low"), s.items.filter((i) => +i.qty > 0 && +i.qty < +i.min_qty).length, "n"],
        [t("rp.s.out"), s.items.filter((i) => +i.qty <= 0).length, "n"],
        [t("rp.s.valueCost"), value, "m"],
        [t("rp.s.valuePrice"), atPrice, "m"],
      ],
    };
  },

  Expiry(s) {
    const byId = new Map(s.items.map((i) => [i.id, i])),
      lots = (s.lots || []).filter((l) => byId.has(l.item_id) && +l.qty > 0),
      per = new Map();
    for (const l of lots) {
      if (!per.has(l.item_id)) per.set(l.item_id, []);
      per.get(l.item_id).push(l);
    }
    const cols = [col("no", "c"), col("batch"), col("expiry", "c"), col("days", "n"), col("status"), col("qty", "n"), col("cost", "m"), col("value", "m")];
    const n = cols.length,
      word = (e) => ({ expired: t("rp.expired"), soon: t("rp.soon", { n: SOON_DAYS }), ok: t("rp.ok") })[status(e)];
    const items = [...per.keys()].map((id) => byId.get(id)).sort(byName);
    const groups = items.map((i) => {
      const rows = number(
        per
          .get(i.id)
          .sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)))
          // a blocked batch (034) says so first
          .map((l) => [
            l.batch || "",
            dmy(l.expiry),
            daysLeft(l.expiry),
            (l.blocked_at ? `⛔ ${t("blk.r." + l.block_reason)} · ` : "") + word(l.expiry),
            +l.qty,
            +i.cost,
            l.qty * i.cost,
          ]),
      );
      return {
        title: `${i.sku} · ${i.name}` + (i.unit ? ` (${i.unit})` : ""),
        rows,
        total: totalRow(n, t("rp.total"), { 5: sum(rows, 5), 7: sum(rows, 7) }),
      };
    });
    const valueIf = (st) => lots.filter((l) => status(l.expiry) == st).reduce((a, l) => a + l.qty * byId.get(l.item_id).cost, 0);
    return {
      tables: [
        {
          cols,
          groups,
          grand:
            groups.length > 1
              ? totalRow(n, t("rp.grand"), {
                  5: oneUnit(items.map((i) => i.unit)) ? sum(groups.flatMap((g) => g.rows), 5) : null,
                  7: lots.reduce((a, l) => a + l.qty * byId.get(l.item_id).cost, 0),
                })
              : null,
        },
      ],
      summary: [
        [t("rp.s.lots"), lots.length, "n"],
        [t("rp.s.expiredValue"), valueIf("expired"), "m"],
        [t("rp.s.soonValue", { n: SOON_DAYS }), valueIf("soon"), "m"],
      ],
    };
  },

  Sales(s) {
    const sale = new Map((s.sales || []).map((x) => [x.id, x])),
      lines = (s.saleLines || [])
        .filter((l) => sale.has(l.sale_id))
        .sort(
          (a, b) =>
            String(sale.get(a.sale_id).created_at).localeCompare(String(sale.get(b.sale_id).created_at)) ||
            String(a.sale_id).localeCompare(String(b.sale_id)),
        );
    const cols = [
      col("no", "c"),
      col("date", "c"),
      col("receipt", "c"),
      col("sku"),
      col("name"),
      col("qty", "n"),
      col("unitPrice", "m"),
      col("lineTotal", "m"),
      col("vat", "m"),
      col("payment"),
      col("cashier"),
    ];
    const n = cols.length,
      pay = (m) => t(m == "transfer" ? "xw.transfer" : "xw.cash");
    const group = (title, list) => {
      const rows = number(
        list.map((l) => {
          const x = sale.get(l.sale_id);
          return [
            dmyhm(x.created_at),
            saleNo(x),
            l.sku,
            l.name + (l.pack_qty ? ` (${+l.pack_qty} × ${l.pack_name})` : ""),
            +l.qty,
            Math.round(+l.unit_price * 100) / 100,
            +l.line_total,
            // The sale's VAT shared out over its lines, so the lines add up to it.
            +x.subtotal ? Math.round(((+x.vat || 0) * l.line_total * 100) / x.subtotal) / 100 : 0,
            pay(x.method),
            whoOf(s, x.cashier),
          ];
        }),
      );
      return { title, rows, total: totalRow(n, t("rp.total"), { 7: sum(rows, 7), 8: sum(rows, 8) }) };
    };
    const paid = lines.filter((l) => sale.get(l.sale_id).status != "void"),
      voided = lines.filter((l) => sale.get(l.sale_id).status == "void"),
      groups = [group(t("rp.paid"), paid)];
    if (voided.length) groups.push(group(t("rp.voided"), voided));
    const ok = (s.sales || []).filter((x) => x.status != "void"),
      bad = (s.sales || []).filter((x) => x.status == "void"),
      add = (list, f) => list.reduce((a, x) => a + (+x[f] || 0), 0),
      dates = (s.sales || []).map((x) => x.created_at).sort();
    // One line per voided receipt: when, how much, why and who (025).
    const voidCols = [col("no", "c"), col("date", "c"), col("receipt", "c"), col("lineTotal", "m"), col("reason"), col("user")],
      voidRows = number(
        [...bad]
          .sort((a, b) => String(a.voided_at || a.created_at).localeCompare(String(b.voided_at || b.created_at)))
          .map((x) => [
            dmyhm(x.voided_at || x.created_at),
            saleNo(x),
            +x.total,
            reasonLabel(x.void_reason, x.void_reason_text),
            whoOf(s, x.voided_by),
          ]),
      );
    // One line per product and batch a customer brought back (035): every
    // refund given in these dates, also for a sale made before them, so the
    // summary matches the money that left the drawer.
    const anySale = new Map((s.salesAll || s.sales || []).map((x) => [x.id, x])),
      rets = s.returns || [],
      retCols = [
        col("no", "c"),
        col("date", "c"),
        col("receipt", "c"),
        col("sku"),
        col("name"),
        col("qty", "n"),
        col("refund", "m"),
        col("payment"),
        col("restock"),
        col("reason"),
        col("user"),
      ],
      retRows = number(
        [...rets]
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
          .map((r) => [
            dmyhm(r.created_at),
            anySale.has(r.sale_id) ? saleNo(anySale.get(r.sale_id)) : "",
            r.sku,
            r.name,
            +r.qty,
            +r.refund,
            pay(r.method),
            t(r.restock ? "rp.restockYes" : "rp.restockNo"),
            reasonLabel(r.reason, r.reason_text),
            whoOf(s, r.created_by),
          ]),
      ),
      given = add(rets, "refund");
    return {
      period: dates.length ? `${dmy(dates[0])} – ${dmy(dates[dates.length - 1])}` : "",
      tables: [
        { cols, groups, grand: null },
        ...(rets.length
          ? [
              {
                title: t("rp.returnList"),
                cols: retCols,
                groups: [{ title: "", rows: retRows, total: totalRow(retCols.length, t("rp.total"), { 5: sum(retRows, 5), 6: sum(retRows, 6) }) }],
                grand: null,
              },
            ]
          : []),
        ...(bad.length
          ? [
              {
                title: t("rp.voidList"),
                cols: voidCols,
                groups: [{ title: "", rows: voidRows, total: totalRow(voidCols.length, t("rp.total"), { 3: sum(voidRows, 3) }) }],
                grand: null,
              },
            ]
          : []),
      ],
      summary: [
        [t("rp.s.receipts"), ok.length, "n"],
        [t("rp.s.subtotal"), add(ok, "subtotal"), "m"],
        [t("rp.s.discount"), add(ok, "discount"), "m"],
        [t("rp.s.net"), add(ok, "total"), "m"],
        [t("rp.s.vat"), add(ok, "vat"), "m"],
        [t("rp.s.cash"), add(ok.filter((x) => x.method != "transfer"), "total"), "m"],
        [t("rp.s.transfer"), add(ok.filter((x) => x.method == "transfer"), "total"), "m"],
        [t("rp.s.voided", { n: bad.length }), add(bad, "total"), "m"],
        ...(rets.length
          ? [
              [t("rp.s.refunds", { n: new Set(rets.map((r) => r.client_id)).size }), given, "m"],
              [t("rp.s.kept"), add(ok, "total") - given, "m"],
            ]
          : []),
      ],
    };
  },

  // One row per product line (029), with what came and what is still to come.
  Orders(s) {
    const byId = new Map(s.items.map((i) => [i.id, i])),
      cols = [
        col("no", "c"),
        col("date", "c"),
        col("order", "c"),
        col("sku"),
        col("name"),
        col("ordered", "n"),
        col("received", "n"),
        col("toCome", "n"),
        col("unit", "c"),
        col("party"),
        col("status"),
      ];
    const n = cols.length,
      sorted = [...s.orders].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const groups = [
      ["in", t("rp.inbound")],
      ["out", t("rp.outbound")],
    ]
      .map(([type, title]) => {
        const lines = sorted
            .filter((o) => (o.type == "in") == (type == "in"))
            .flatMap((o) => linesOf(s, o).map((l) => [o, l])),
          rows = number(
            lines.map(([o, l]) => {
              const i = byId.get(l.item_id);
              return [dmy(o.created_at), orderNo(o), i?.sku || "", i?.name || "", +l.qty, +l.received, toCome(l), i?.unit || "", o.party || "", orderStatus(s, o)];
            }),
          );
        const one = oneUnit(lines.map(([, l]) => byId.get(l.item_id)?.unit));
        return {
          title,
          rows,
          total: totalRow(n, t("rp.total"), one ? { 5: sum(rows, 5), 6: sum(rows, 6), 7: sum(rows, 7) } : {}),
        };
      })
      .filter((g) => g.rows.length);
    const waiting = (type) => s.orders.filter((o) => (o.type == "in") == (type == "in") && o.status == "pending").length;
    return {
      tables: [{ cols, groups, grand: null }],
      summary: [
        [t("rp.s.pendingIn"), waiting("in"), "n"],
        [t("rp.s.pendingOut"), waiting("out"), "n"],
      ],
    };
  },

  // Like a stock card: totals per product first, then one table per kind of stock change, each with its own totals: received,
  // received after a delivery check (036), customer returns (035), cancelled
  // sales, sold, shipped out, written off, count corrections, other; then the
  // delivery checks themselves (approved / turned away / still waiting).
  Movements(s) {
    const bySku = new Map(s.items.map((i) => [i.sku, i])),
      list = [...s.movements].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
      inQ = (m) => (m.type == "in" ? Math.abs(+m.qty) : 0),
      outQ = (m) => (m.type == "in" ? 0 : Math.abs(+m.qty)),
      unitOf = (sku) => bySku.get(sku)?.unit || "",
      same = oneUnit(list.map((m) => unitOf(m.sku))),
      kind = kinds(s);
    const per = new Map();
    for (const m of list) {
      const r = per.get(m.sku) || { sku: m.sku, name: bySku.get(m.sku)?.name || "", in: 0, out: 0 };
      r.in += inQ(m);
      r.out += outQ(m);
      per.set(m.sku, r);
    }
    const sumCols = [col("no", "c"), col("sku"), col("name"), col("unit", "c"), col("in", "n"), col("out", "n"), col("net", "n")],
      sumRows = number([...per.values()].sort(byName).map((r) => [r.sku, r.name, unitOf(r.sku), r.in, r.out, r.in - r.out]));
    const tot = (rows, cols, n, one = same) => totalRow(n, t("rp.total"), Object.fromEntries(cols.map((i) => [i, one ? sum(rows, i) : null])));
    // What each column shows, by its key.
    const sale = new Map((s.salesAll || s.sales || []).map((x) => [x.id, x])),
      ret = kind.returnOf,
      F = {
        date: [col("date", "c"), (m) => dmyhm(m.created_at)],
        sku: [col("sku"), (m) => m.sku],
        name: [col("name"), (m) => bySku.get(m.sku)?.name || ""],
        qty: [col("qty", "n"), (m) => Math.abs(+m.qty)],
        in: [col("in", "n"), (m) => inQ(m) || ""],
        out: [col("out", "n"), (m) => outQ(m) || ""],
        unit: [col("unit", "c"), (m) => unitOf(m.sku)],
        expiry: [col("expiry", "c"), (m) => dmy(m.expiry)],
        batch: [col("batch"), (m) => m.batch || ""],
        supplier: [col("supplier"), (m) => m.party || ""],
        customer: [col("customer"), (m) => m.party || ""],
        party: [col("party"), (m) => m.party || ""],
        place: [col("place"), (m) => placeCode(s, m.location_id)],
        unitCost: [col("unitCost", "m"), (m) => (m.unit_cost != null ? +m.unit_cost : "")],
        // "฿4 × 750": what was paid in another currency, and at what rate (027).
        costOrig: [col("costOrig"), (m) => (m.cost_currency ? `${{ THB: "฿", USD: "$", CNY: "¥" }[m.cost_currency] || m.cost_currency}${+m.cost_orig} × ${+m.cost_rate}` : "")],
        receipt: [col("receipt", "c"), (m) => (m.sale_id && sale.get(m.sale_id) ? saleNo(sale.get(m.sale_id)) : ret(m)?.sale ? saleNo(ret(m).sale) : "")],
        reason: [col("reason"), (m) => reasonLabel(m.reason_code, m.reason_text)],
        note: [col("note"), (m) => noteText(m.note)],
        user: [col("user"), (m) => whoOf(s, m.created_by)],
      };
    const LAYOUT = {
      received: ["date", "sku", "name", "qty", "unit", "expiry", "batch", "supplier", "place", "unitCost", "costOrig", "user"],
      approved: ["date", "sku", "name", "qty", "unit", "expiry", "batch", "supplier", "place", "unitCost", "costOrig", "user"],
      returned: ["date", "receipt", "sku", "name", "qty", "unit", "expiry", "batch", "reason", "user"],
      voidBack: ["date", "receipt", "sku", "name", "qty", "unit", "expiry", "batch", "user"],
      sold: ["date", "receipt", "sku", "name", "qty", "unit", "expiry", "batch", "place", "user"],
      shipped: ["date", "sku", "name", "qty", "unit", "expiry", "batch", "customer", "place", "user"],
      writtenOff: ["date", "sku", "name", "qty", "unit", "expiry", "batch", "reason", "place", "user"],
      counted: ["date", "sku", "name", "in", "out", "unit", "expiry", "batch", "place", "user"],
      other: ["date", "sku", "name", "in", "out", "unit", "expiry", "batch", "party", "note", "reason", "user"],
    };
    const tables = [{ title: t("rp.byProduct"), cols: sumCols, groups: [{ title: "", rows: sumRows, total: tot(sumRows, [4, 5, 6], 7) }], grand: null }],
      units = {};
    for (const k of MOVE_KINDS) {
      const mine = list.filter((m) => kind.of(m) == k);
      units[k] = mine.reduce((a, m) => a + Math.abs(+m.qty), 0);
      if (!mine.length) continue;
      const keys = LAYOUT[k],
        rows = number(mine.map((m) => keys.map((c) => F[c][1](m)))),
        nums = keys.map((c, i) => (["qty", "in", "out"].includes(c) ? i + 1 : -1)).filter((i) => i > 0);
      tables.push({
        title: t("mk.title." + k),
        cols: [col("no", "c"), ...keys.map((c) => F[c][0])],
        groups: [{ title: "", rows, total: tot(rows, nums, keys.length + 1, oneUnit(mine.map((m) => unitOf(m.sku)))) }],
        grand: null,
      });
    }
    // The delivery checks (036): every delivery on the list in these dates.
    const W = [...(s.waiting || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
      item = new Map(s.items.map((i) => [i.id, i]));
    if (W.length) {
      const chkCols = [
          col("no", "c"),
          col("scanned", "c"),
          col("sku"),
          col("name"),
          col("arrived", "n"),
          col("approved", "n"),
          col("rejected", "n"),
          col("unit", "c"),
          col("status"),
          col("reason"),
          col("supplier"),
          col("scannedBy"),
          col("checkedBy"),
          col("checkedOn", "c"),
        ],
        chkRows = number(
          W.map((w) => {
            const it = item.get(w.item_id),
              done = w.status == "done";
            return [
              dmyhm(w.created_at),
              it?.sku || "",
              it?.name || "",
              +w.qty,
              done ? +w.good : "",
              done ? +w.qty - +w.good : "",
              it?.unit || "",
              t(!done ? "mk.st.waiting" : +w.good == +w.qty ? "mk.st.approved" : +w.good ? "mk.st.part" : "mk.st.rejected"),
              done && +w.good < +w.qty ? reasonLabel(w.reason, w.reason_text) : "",
              w.party || "",
              whoOf(s, w.created_by),
              done ? whoOf(s, w.checked_by) : "",
              done ? dmyhm(w.checked_at) : "",
            ];
          }),
        );
      tables.push({
        title: t("mk.title.check"),
        cols: chkCols,
        groups: [{ title: "", rows: chkRows, total: tot(chkRows, [4, 5, 6], chkCols.length, oneUnit(W.map((w) => item.get(w.item_id)?.unit))) }],
        grand: null,
      });
    }
    const done = W.filter((w) => w.status == "done");
    return {
      period: list.length ? `${dmy(list[0].created_at)} – ${dmy(new Date())}` : "",
      tables,
      summary: [
        [t("rp.s.moves"), list.length, "n"],
        ...MOVE_KINDS.filter((k) => units[k]).map((k) => [t("mk.sum." + k), units[k], "n"]),
        ...(W.length
          ? [
              [t("mk.sum.checkApproved"), done.reduce((a, w) => a + +w.good, 0), "n"],
              [t("mk.sum.checkRejected"), done.reduce((a, w) => a + +w.qty - +w.good, 0), "n"],
              [t("mk.sum.checkWaiting"), W.filter((w) => w.status == "waiting").reduce((a, w) => a + +w.qty, 0), "n"],
            ]
          : []),
      ],
    };
  },

  // Stock by place (033): what each place holds, what is in none, and the
  // moves between places of the last 30 days.
  Places(s) {
    const byId = new Map(s.items.map((i) => [i.id, i])),
      places = (s.places || []).filter((p) => byId.has(p.item_id)),
      cols = [col("no", "c"), col("sku"), col("name"), col("unit", "c"), col("qty", "n")],
      n = cols.length,
      group = (title, list) => {
        const rows = number(list.sort((a, b) => byName(a.it, b.it)).map((x) => [x.it.sku, x.it.name, x.it.unit || "", x.qty]));
        return { title, rows, total: totalRow(n, t("rp.total"), { 4: oneUnit(list.map((x) => x.it.unit)) ? sum(rows, 4) : null }) };
      };
    const groups = placeOrder(s)
      .map((l) => {
        const site = l.kind == "bin" && (s.locations || []).find((x) => x.id == l.parent_id);
        return group(
          (site ? `${l.code} (${site.code})` : l.code) + (l.name ? " · " + l.name : ""),
          places.filter((p) => p.location_id == l.id).map((p) => ({ it: byId.get(p.item_id), qty: +p.qty })),
        );
      })
      .filter((g) => g.rows.length);
    const rest = s.items.map((it) => ({ it, qty: unplaced(places, it) })).filter((x) => x.qty > 0);
    if (rest.length) groups.push(group(t("loc.unplaced"), rest));
    const all = groups.flatMap((g) => g.rows),
      units = [...places.map((p) => byId.get(p.item_id).unit), ...rest.map((x) => x.it.unit)],
      moves = [...(s.transfers || [])].filter((x) => byId.has(x.item_id)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
      none = t("loc.unplaced"),
      mvCols = [col("no", "c"), col("date", "c"), col("sku"), col("name"), col("from"), col("to"), col("qty", "n"), col("user")],
      mvRows = number(
        moves.map((x) => {
          const it = byId.get(x.item_id);
          return [dmyhm(x.created_at), it.sku, it.name, placeCode(s, x.from_location_id) || none, placeCode(s, x.to_location_id) || none, +x.qty, whoOf(s, x.created_by)];
        }),
      );
    return {
      period: moves.length ? `${dmy(moves[0].created_at)} – ${dmy(new Date())}` : "",
      tables: [
        { cols, groups, grand: groups.length > 1 ? totalRow(n, t("rp.grand"), { 4: oneUnit(units) ? sum(all, 4) : null }) : null },
        ...(mvRows.length ? [{ title: t("rp.moves"), cols: mvCols, groups: [{ title: "", rows: mvRows, total: null }], grand: null }] : []),
      ],
      summary: [
        [t("rp.s.places"), groups.length - (rest.length ? 1 : 0), "n"],
        [t("rp.s.inPlaces"), places.reduce((a, p) => a + +p.qty, 0), "n"],
        [t("rp.s.unplaced"), rest.reduce((a, x) => a + x.qty, 0), "n"],
        [t("rp.s.transfers"), moves.length, "n"],
      ],
    };
  },
};

// Staff activity: who did what, from the records the app keeps (ISO 9001:
// records of who did the work). It counts actions, not hours worked.
BUILD.Staff = (s) => {
  const days = staffWork(s),
    per = new Map();
  for (const r of days) {
    const p = per.get(r.who) || { who: r.who, days: 0, sales: 0, actions: 0, ...Object.fromEntries(STAFF_KEYS.map((x) => [x, 0])) };
    p.days++;
    p.sales += r.sales;
    p.actions += r.actions;
    for (const k of STAFF_KEYS) p[k] += r[k];
    per.set(r.who, p);
  }
  const known = new Map(),
    name = (id) => (known.has(id) ? known.get(id) : known.set(id, whoOf(s, id)).get(id)),
    people = [...per.values()].sort((a, b) => name(a.who).localeCompare(name(b.who))),
    hm = (v) => dmyhm(v).slice(11);
  const sellCols = [col("no", "c"), col("person"), col("role"), col("daysWorked", "n"), col("receipts", "n"), col("salesKip", "m"), col("voids", "n"), col("returns", "n")],
    sellRows = number(people.map((p) => [name(p.who), roleOf(s, p.who), p.days, p.receipts, p.sales, p.voids, p.returns])),
    stockKeys = ["received", "scanned", "checked", "shipped", "writtenOff", "counted", "other", "moves"],
    stockCols = [col("no", "c"), col("person"), ...stockKeys.map((k) => col("w." + k, "n")), col("actions", "n")],
    stockRows = number(people.map((p) => [name(p.who), ...stockKeys.map((k) => p[k]), p.actions])),
    dayCols = [col("no", "c"), col("date", "c"), col("person"), col("actions", "n"), col("first", "c"), col("last", "c")],
    dayRows = number(
      [...days]
        .sort((a, b) => a.day.localeCompare(b.day) || name(a.who).localeCompare(name(b.who)))
        .map((r) => [dmy(r.day), name(r.who), r.actions, hm(r.first), hm(r.last)]),
    ),
    sums = (rows, from, to) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, sum(rows, from + i)])),
    sorted = days.map((r) => r.day).sort();
  // Write-offs by person, with what they were worth and why (12 Dec): only
  // the reasons someone used get a column.
  const wo = writeOffsBy(s),
    used = new Set(wo.flatMap((p) => Object.keys(p.reasons))),
    codes = [...REASON_ORDER.filter((c) => used.has(c)), ...[...used].filter((c) => !REASON_ORDER.includes(c))],
    woCols = [col("no", "c"), col("person"), col("role"), col("w.writtenOff", "n"), col("value", "m"), ...codes.map((c) => ({ h: t("reason." + c), type: "m" }))],
    woRows = number(wo.map((p) => [p.who ? name(p.who) : t("wo.unknown"), roleOf(s, p.who), p.n, p.value, ...codes.map((c) => p.reasons[c]?.value || "")]));
  return {
    period: sorted.length ? `${dmy(sorted[0])} – ${dmy(sorted[sorted.length - 1])}` : "",
    tables: [
      { title: t("st.selling"), cols: sellCols, groups: [{ title: "", rows: sellRows, total: totalRow(sellCols.length, t("rp.total"), sums(sellRows, 4, 7)) }], grand: null },
      { title: t("st.stock"), cols: stockCols, groups: [{ title: "", rows: stockRows, total: totalRow(stockCols.length, t("rp.total"), sums(stockRows, 2, stockCols.length - 1)) }], grand: null },
      ...(woRows.length
        ? [{ title: t("wo.title"), cols: woCols, groups: [{ title: "", rows: woRows, total: totalRow(woCols.length, t("rp.total"), sums(woRows, 3, woCols.length - 1)) }], grand: null }]
        : []),
      { title: t("st.byDay"), cols: dayCols, groups: [{ title: "", rows: dayRows, total: totalRow(dayCols.length, t("rp.total"), { 3: sum(dayRows, 3) }) }], grand: null },
    ],
    summary: [
      [t("st.s.people"), people.length, "n"],
      [t("st.s.actions"), people.reduce((a, p) => a + p.actions, 0), "n"],
      [t("rp.s.receipts"), people.reduce((a, p) => a + p.receipts, 0), "n"],
      [t("st.s.sales"), people.reduce((a, p) => a + p.sales, 0), "m"],
      [t("wo.s.value"), wo.reduce((a, p) => a + p.value, 0), "m"],
      [t("st.s.note"), "", "s"],
    ],
  };
};

/** The report for one export set (keys as in export.js SETS). */
export function report(s, k, now = new Date()) {
  const r = BUILD[k](s),
    ymd = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}`;
  return {
    key: k,
    shop: s.shop?.name || "",
    title: t("rp.title." + k),
    date: dmy(now),
    no: `${PREFIX[k]}-${ymd}`,
    by: s.user?.email || "",
    period: "",
    ...r,
    sign: SIGN[k].map((x) => t("rp.sign." + x)),
  };
}

/** One order as a signed form, to print or send to the supplier (029). The
 * cost columns show only when a line has a cost agreed when ordering. */
export function orderReport(s, o, now = new Date()) {
  const byId = new Map(s.items.map((i) => [i.id, i])),
    lines = linesOf(s, o),
    costed = lines.some((l) => l.unit_cost != null),
    inb = o.type == "in",
    cols = [
      col("no", "c"),
      col("sku"),
      col("name"),
      col("unit", "c"),
      col("ordered", "n"),
      col("received", "n"),
      col("toCome", "n"),
      ...(costed ? [col("cost", "m"), col("lineTotal", "m")] : []),
    ];
  const rows = number(
    lines.map((l) => {
      const i = byId.get(l.item_id),
        c = l.unit_cost == null ? "" : +l.unit_cost;
      return [i?.sku || "", i?.name || t("ord.deletedItem"), i?.unit || "", +l.qty, +l.received, toCome(l), ...(costed ? [c, c === "" ? "" : c * +l.qty] : [])];
    }),
  );
  const sums = oneUnit(lines.map((l) => byId.get(l.item_id)?.unit)) ? { 4: sum(rows, 4), 5: sum(rows, 5), 6: sum(rows, 6) } : {};
  if (costed) sums[8] = sum(rows, 8);
  return {
    key: "Order",
    shop: s.shop?.name || "",
    title: t(inb ? "rp.title.orderIn" : "rp.title.orderOut"),
    date: dmy(now),
    no: orderNo(o),
    by: s.user?.email || "",
    period: "",
    tables: [{ cols, groups: [{ title: "", rows, total: totalRow(cols.length, t("rp.total"), sums) }], grand: null }],
    summary: [
      [t(inb ? "rp.s.supplier" : "rp.s.customer"), o.party || "—", "s"],
      [t("rp.s.ordered"), dmy(o.created_at), "s"],
      [t("rp.c.status"), orderStatus(s, o), "s"],
      ...(o.completed_at ? [[t(o.status == "closed" ? "rp.s.closedOn" : "rp.s.doneOn"), dmy(o.completed_at), "s"]] : []),
    ],
    sign: (inb ? ["prepared", "supplier", "whHead"] : ["prepared", "customer", "whHead"]).map((x) => t("rp.sign." + x)),
  };
}

/** 1,234 or 1,234.5: every report writes numbers the same way, whatever the app language. */
export const fmtNum = (v, type) =>
  v === "" || v == null ? "" : typeof v != "number" ? String(v) : v.toLocaleString("en-US", { maximumFractionDigits: type == "m" ? 2 : 3 });

export const NUM = (type) => type == "n" || type == "m";
/** How many columns the "Total" label spans: up to the first figure. */
export const labelSpan = (row) => {
  const i = row.findIndex((v, j) => j > 0 && v !== "" && v != null);
  return i < 0 ? row.length : i;
};


// ---------- Excel ----------

/** The report as a sheet: rows of styled cells, merges, widths. */
export function reportSheet(R) {
  const n = Math.max(...R.tables.map((tb) => tb.cols.length)),
    rows = [],
    merges = [],
    heights = {};
  let titleRows = "";
  const put = (cells, ht) => {
    rows.push(cells);
    if (ht) heights[rows.length] = ht;
    return rows.length;
  };
  // A value across columns a..b, with the style on every cell so borders show.
  const span = (cells, v, s, a, b) => {
    for (let c = a; c <= b; c++) cells[c] = { v: c == a ? v : "", s };
    if (b > a) merges.push(`${colName(a)}${rows.length + 1}:${colName(b)}${rows.length + 1}`);
    return cells;
  };
  const half = Math.max(1, Math.floor(n / 2));
  put(span([], R.shop, "shop", 0, n - 1), 20);
  put(span([], R.title, "title", 0, n - 1), 26);
  put(span(span([], R.by ? `${t("rp.by")}: ${R.by}` : "", "small", 0, half - 1), `${t("rp.date")}: ${R.date}`, "right", half, n - 1));
  put(span(span([], R.period ? `${t("rp.period")}: ${R.period}` : "", "small", 0, half - 1), `${t("rp.no")}: ${R.no}`, "right", half, n - 1));
  put([]);
  const fig = (v, type, tot) => {
    if (v === "" || v == null || !NUM(type) || typeof v != "number") return { v, s: tot ? "totLabel" : type == "c" ? "center" : "cell" };
    const int = Number.isInteger(v);
    return { v, s: tot ? (int ? "totInt" : "totDec") : int ? "int" : "dec" };
  };
  const totalLine = (r, cols) => {
    const k = labelSpan(r),
      cells = span([], r[0], "totLabel", 0, k - 1);
    for (let c = k; c < cols.length; c++) cells[c] = fig(r[c], cols[c].type, true);
    put(cells);
  };
  for (const tb of R.tables) {
    const m = tb.cols.length;
    if (tb.title) put([{ v: tb.title, s: "bold" }], 18);
    const h = put(tb.cols.map((c) => ({ v: c.h, s: "head" })), 30);
    titleRows ||= `${h}:${h}`;
    for (const g of tb.groups) {
      if (g.title) put(span([], g.title, "group", 0, m - 1));
      for (const r of g.rows) put(r.map((v, c) => fig(v, tb.cols[c].type, false)));
      if (g.total) totalLine(g.total, tb.cols);
    }
    if (tb.grand) totalLine(tb.grand, tb.cols);
    put([]);
  }
  // Summary on the right, like the totals block of a paper form.
  const la = Math.max(0, n - 4);
  put([{ v: t("rp.summary"), s: "bold" }]);
  for (const [label, v, type] of R.summary) {
    const cells = span([], label, "sumLabel", la, n - 2);
    cells[n - 1] = { v, s: Number.isInteger(v) ? "sumInt" : type == "m" || type == "n" ? "sumDec" : "plain" };
    put(cells);
  }
  put([]);
  put([]);
  // Column widths from what is in the tables.
  const widths = Array.from({ length: n }, (_, c) => {
    let w = 4;
    for (const tb of R.tables) {
      if (!tb.cols[c]) continue;
      w = Math.max(w, Math.min(24, tb.cols[c].h.length * 0.9));
      for (const g of tb.groups) for (const r of g.rows) w = Math.max(w, fmtNum(r[c], tb.cols[c].type).length * 1.1);
    }
    return Math.round(Math.min(42, w + 2));
  });
  widths[0] = Math.max(widths[0], 6);
  // Signatures spread over the width: role, room to sign, line, name, date.
  // Each block gets about the same width on paper, and at least 30 characters,
  // so a report with few columns is widened rather than its signatures cut.
  const k = R.sign.length,
    need = 30 * k,
    have = widths.reduce((a, w) => a + w, 0);
  if (have < need) for (let c = 0; c < n; c++) widths[c] = Math.round((widths[c] * need) / have);
  const total = widths.reduce((a, w) => a + w, 0),
    starts = [0];
  for (let i = 1, acc = 0, c = 0; i < k; i++) {
    while (c < n - 1 && acc + widths[c] / 2 < (total * i) / k) acc += widths[c++];
    starts.push(Math.max(c, starts[i - 1] + 1));
  }
  const seg = (i) => [starts[i], (i + 1 < k ? starts[i + 1] : n) - 1];
  const signRow = (text, s, ht) => {
    const cells = [];
    R.sign.forEach((role, i) => {
      const [a, b] = seg(i);
      span(cells, typeof text == "function" ? text(role) : text, s, a, Math.max(a, b));
    });
    put(cells, ht);
  };
  signRow((r) => r, "signRole");
  signRow("", "signLine", 42);
  signRow("..........................", "signLine");
  signRow(t("rp.signName"), "signLine");
  signRow(t("rp.signDate"), "signLine");
  return { name: "Report", rows, merges, heights, widths, titleRows };
}

/** The plain table as a sheet: the importer reads this one back. */
// "2026-11-28 11:03:23" or "2026-11-28" as an Excel date number (days since
// 1899-12-30), so the Data sheet has real dates that sort and filter (#11).
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/;
export const excelDate = (v) => {
  const m = ISO.exec(String(v ?? ""));
  if (!m) return null;
  const [, y, mo, d, h = 0, mi = 0, s = 0] = m;
  return { v: Date.UTC(+y, mo - 1, +d, +h, +mi, +s) / 864e5 + 25569, s: m[4] ? "dateTime" : "date" };
};
const DATE_COL = /^(date|expiry|next expiry)$/i;
export const dataSheet = (r) => ({
  name: "Data",
  rows: r.map((row, i) => row.map((v, c) => (i ? (DATE_COL.test(r[0][c]) && excelDate(v)) || v : { v, s: "bold" }))),
  widths: r[0].map((h) => Math.max(10, Math.min(30, String(h).length + 4))),
});

