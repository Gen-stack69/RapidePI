// One receipt, shown on screen and printed. The print copy fits a 58 mm or an
// 80 mm receipt printer (chosen on the receipt, remembered on this device,
// since each till may have its own printer) and still reads fine on A4.
import { $, E, fmt, num, dt } from "./util.js";
import { t } from "../i18n/index.js";
import { saleNo } from "../data/apply.js";

// batches: item id → [[batch number or null, units], …] (saleBatchQty).
// One batch: "Batch: LOT-A". More: "Batch: LOT-A ×12, (no batch) ×1" (#12).
export const batchText = (list) =>
  !list?.length
    ? ""
    : list.length == 1
      ? list[0][0] || ""
      : list.map(([b, n]) => `${b || t("rc.noBatch")} ×${num(n)}`).join(", ");
// The paper this device prints on: "58" or "80". Only a convenience, so a
// browser that keeps nothing (private window) just prints on 80 mm.
const PAPER = "receiptPaper";
export function paper() {
  try {
    return localStorage[PAPER] == "58" ? "58" : "80";
  } catch {
    return "80";
  }
}
export function setPaper(p) {
  try {
    localStorage[PAPER] = p == "58" ? "58" : "80";
  } catch {}
}

// returns: the sale's customer returns (035), shown under the total.
// A product sold on several lines (a carton and loose units) lists its
// batches once, under its last line.
const last = (l, i, all) => !all.slice(i + 1).some((x) => x.item_id == l.item_id);

export function receiptHtml(shop, sale, lines, batches = new Map(), returns = []) {
  const row = (a, b, cls = "") => `<tr class="${cls}"><td>${a}</td><td>${b}</td></tr>`;
  return `<div class="receipt p${paper()}"><h4>${E(shop.name)}</h4><p class="c">${t("rc.no", { n: saleNo(sale) })}<br>${dt(
    sale.created_at,
  )}</p>${
    sale.status == "void" ? `<p class="c void">${t("rc.void")}</p>` : ""
  }<table>${lines
    .map(
      (l, i, all) =>
        `<tr><td colspan="2">${E(l.name)}</td></tr>${row(
          // A pack line: "2 × Carton (24) × ₭210,000"; a line at an expiring price is marked.
          l.pack_qty
            ? `${num(l.pack_qty)} × ${E(l.pack_name)} (${num(l.pack_size)}) × ${fmt(l.line_total / l.pack_qty)}`
            : `${num(l.qty)} × ${fmt(l.unit_price)}${l.wholesale ? ` <small>${t("pos.wholesale")}</small>` : ""}${
                l.expiry ? ` <small>${t("rc.cut")}</small>` : ""
              }`,
          fmt(l.line_total),
          "sub",
        )}${last(l, i, all) && batchText(batches.get(l.item_id)) ? `<tr class="sub"><td colspan="2"><small>${t("rc.batch", { b: E(batchText(batches.get(l.item_id))) })}</small></td></tr>` : ""}`,
    )
    .join("")}</table><table class="sum">${row(t("pos.subtotal"), fmt(sale.subtotal))}${
    +sale.discount ? row(t("pos.discount"), "−" + fmt(sale.discount)) : ""
  }${row(`<b>${t("pos.total")}</b>`, `<b>${fmt(sale.total)}</b>`, "big")}${
    +sale.vat ? row(t("rc.vat", { r: num(sale.vat_rate) }), fmt(sale.vat), "sub") : ""
  }${row(
    t(sale.method == "cash" ? "pos.cash" : "pos.transfer"),
    fmt(sale.paid),
  )}${sale.method == "cash" ? row(t("pos.change"), fmt(sale.change_due)) : ""}</table>${returnsHtml(sale, returns, row)}<p class="c">${t("rc.thanks")}</p></div>`;
}

// Each return: when, what came back and the money given back; then what the
// customer kept paid for.
function returnsHtml(sale, returns, row) {
  if (!returns.length) return "";
  const by = new Map();
  for (const r of [...returns].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))))
    (by.get(r.client_id) || by.set(r.client_id, []).get(r.client_id)).push(r);
  const given = returns.reduce((a, r) => a + +r.refund, 0);
  return `<table class="sum">${[...by.values()]
    .map((list) => {
      const per = new Map();
      for (const r of list) {
        const x = per.get(r.item_id) || per.set(r.item_id, { name: r.name, qty: 0, refund: 0 }).get(r.item_id);
        x.qty += +r.qty;
        x.refund += +r.refund;
      }
      return `${row(`<b>${t("rc.returned")}</b>`, `<small>${dt(list[0].created_at)}</small>`)}${[...per.values()]
        .map((x) => row(`${num(x.qty)} × ${E(x.name)}`, "−" + fmt(x.refund), "sub"))
        .join("")}${row(t(list[0].method == "cash" ? "rc.backCash" : "rc.backTransfer"), "−" + fmt(list.reduce((a, r) => a + +r.refund, 0)))}`;
    })
    .join("")}${row(`<b>${t("rc.kept")}</b>`, `<b>${fmt(Math.max(+sale.total - given, 0))}</b>`, "big")}</table>`;
}

// Print just the receipt: the page hides everything else while printing.
export function printReceipt(html) {
  const box = $("#print");
  box.innerHTML = html;
  document.body.classList.add("printing");
  const done = () => {
    document.body.classList.remove("printing");
    removeEventListener("afterprint", done);
  };
  addEventListener("afterprint", done);
  print();
  setTimeout(done, 1500); // browsers without afterprint
}
