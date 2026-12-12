// PDF / Excel / CSV / ZIP exports. Heavy libraries load only when used.
import { toCsv } from "./csv.js";
import { $, E, download } from "./util.js";
import { t, lang } from "../i18n/index.js";
import { saleNo, unplaced } from "../data/apply.js";
import { today as localToday } from "./expiry.js";
import { report, orderReport, orderNo, linesOf, toCome, fmtNum, NUM, labelSpan, reportSheet, dataSheet, reasonLabel, whoOf, placeCode, placeOrder, kinds, dmy, staffWork, writeOffsIn } from "./report.js";
import { xlsxBlob } from "./xlsxw.js";
import { repRange, inRange, DATED, ordered } from "./range.js";
import regularUrl from "../assets/fonts/pdf-regular.ttf?url";
import boldUrl from "../assets/fonts/pdf-bold.ttf?url";

// CSV stays a plain table with English headers: csvToItems() matches these
// header names when a shop re-imports its own export. Excel, PDF and print are
// for reading: they are laid out as a form (lib/report.js) in the app
// language, and the Excel file carries the plain table too, on a sheet called
// "Data" that the importer reads.
export const SETS = ["Inventory", "Sales", "Expiry", "Orders", "Movements", "Places", "Staff"];

const p2 = (n) => String(n).padStart(2, "0");
/** 2026-11-28 11:03:23, the shop's own clock: the same in every spreadsheet,
 * whatever its language (#11). The Excel "Data" sheet turns it into a real date. */
export const isoTime = (x) => {
  if (!x) return "";
  const d = new Date(x);
  return isNaN(d)
    ? ""
    : `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};
/** Kip to 2 decimals: a carton of 24 at ₭110,000 is ₭4,583.33 a unit, not 4583.333333 (#10). */
export const money2 = (n) => Math.round((+n || 0) * 100) / 100;

// The kind of each stock change, in the CSV's plain English (lib/report.js kinds()).
const KIND_EN = {
  received: "Received",
  approved: "Received after check",
  returned: "Customer return",
  voidBack: "Sale cancelled",
  sold: "Sold",
  shipped: "Shipped out",
  writtenOff: "Written off",
  counted: "Count correction",
  other: "Other",
};

const rangeText = ({ from, to }) => (from || to ? `${from ? dmy(from) : "…"} – ${to ? dmy(to) : dmy(new Date())}` : "");

export const sets = (s) => {
  const bySku = new Map(s.items.map((i) => [i.id, i.sku])),
    sku = (id) => bySku.get(id) ?? "",
    byId = new Map(s.items.map((i) => [i.id, i])),
    next = new Map();
  for (const l of s.lots || []) if (!next.has(l.item_id)) next.set(l.item_id, l.expiry);
  const sale = new Map((s.sales || []).map((x) => [x.id, x])),
    // every sale, for a movement's receipt (a sale before the dates picked)
    anySale = new Map((s.salesAll || s.sales || []).map((x) => [x.id, x])),
    kind = kinds(s);
  return {
    Inventory: [
      [
        "SKU",
        "Name",
        "Category",
        "Barcode",
        "Qty",
        "Min",
        "Cost (LAK)",
        "Price (LAK)",
        "Wholesale (LAK)",
        "Wholesale min",
        "Value (LAK)",
        // Appended, never inserted: older exports must still import.
        "Kind",
        "Next expiry",
        "Unit",
      ],
      ...s.items.map((i) => [
        i.sku,
        i.name,
        i.category,
        i.barcode ?? "",
        +i.qty,
        +i.min_qty,
        +i.cost,
        +i.price || 0,
        +i.price_wholesale || 0,
        +i.wholesale_min_qty || 0,
        i.qty * i.cost,
        i.kind == "consumable" ? "consumable" : "durable",
        next.get(i.id) || "",
        i.unit || "",
      ]),
    ],
    Sales: [
      // Pack and VAT appended, never inserted. VAT is the sale's VAT shared out
      // over its lines, so a sale's lines add up to its VAT.
      // Void reason and Voided by appended too (025): why a sale was cancelled, and by whom.
      // Cashier appended (who made the sale).
      [
        "Date",
        "Receipt",
        "SKU",
        "Name",
        "Qty",
        "Unit price (LAK)",
        "Wholesale",
        "Line total (LAK)",
        "Method",
        "Status",
        "Pack",
        "VAT (LAK)",
        "Void reason",
        "Voided by",
        "Cashier",
        // Appended (035): units of the product a customer brought back, and the
        // money given back, on the product's first line in the sale.
        "Returned",
        "Refund (LAK)",
      ],
      ...(s.saleLines || [])
        .filter((l) => sale.has(l.sale_id))
        .map((l) => {
          const x = sale.get(l.sale_id),
            first = (s.saleLines || []).find((o) => o.sale_id == l.sale_id && o.item_id == l.item_id) == l,
            back = first ? (s.returns || []).filter((r) => r.sale_id == l.sale_id && r.item_id == l.item_id) : [];
          return [
            isoTime(x.created_at),
            saleNo(x),
            l.sku,
            l.name,
            +l.qty,
            money2(l.unit_price),
            l.wholesale ? "yes" : "",
            +l.line_total,
            x.method,
            x.status,
            l.pack_qty ? `${+l.pack_qty} × ${l.pack_name} (${+l.pack_size})` : "",
            +x.subtotal ? Math.round(((+x.vat || 0) * l.line_total * 100) / x.subtotal) / 100 : 0,
            x.status == "void" ? reasonLabel(x.void_reason, x.void_reason_text) : "",
            x.status == "void" ? whoOf(s, x.voided_by) : "",
            whoOf(s, x.cashier),
            back.length ? back.reduce((a, r) => a + +r.qty, 0) : "",
            back.length ? back.reduce((a, r) => a + +r.refund, 0) : "",
          ];
        }),
    ],
    Expiry: [
      // "Blocked" (034) last, so files read before it still line up
      ["SKU", "Name", "Expiry", "Qty", "Value (LAK)", "Batch", "Blocked"],
      ...(s.lots || [])
        .filter((l) => byId.has(l.item_id))
        .map((l) => {
          const i = byId.get(l.item_id);
          return [i.sku, i.name, l.expiry, +l.qty, l.qty * i.cost, l.batch || "", l.block_reason || ""];
        }),
    ],
    // One row per product line of an order (029).
    Orders: [
      ["Date", "Order", "Type", "SKU", "Qty", "Received", "To come", "Unit cost (LAK)", "Party", "Status"],
      ...s.orders.flatMap((o) =>
        linesOf(s, o).map((l) => [
          isoTime(o.created_at),
          orderNo(o),
          o.type == "in" ? "Inbound" : "Outbound",
          sku(l.item_id),
          +l.qty,
          +l.received,
          toCome(l),
          l.unit_cost == null ? "" : money2(l.unit_cost),
          o.party,
          { pending: "Pending", done: "Done", closed: "Closed" }[o.status] || o.status,
        ]),
      ),
    ],
    Movements: [
      // User and Reason appended (025), Unit cost (026), never inserted.
      // Cost currency, Cost (original) and Rate (LAK) appended (027), Party (031), Place (033).
      // Kind, Expiry, Batch and Receipt appended: what kind of change it was,
      // in plain words; the deliveries checked (036) are rows too, at the end.
      ["Date", "SKU", "Type", "Qty", "Note", "User", "Reason", "Unit cost (LAK)", "Cost currency", "Cost (original)", "Rate (LAK)", "Party", "Place", "Kind", "Expiry", "Batch", "Receipt"],
      ...s.movements.map((m) => [
        isoTime(m.created_at),
        m.sku,
        m.type == "in" ? "In" : "Out",
        +m.qty,
        m.note,
        whoOf(s, m.created_by),
        reasonLabel(m.reason_code, m.reason_text),
        m.unit_cost != null ? +m.unit_cost : "",
        m.cost_currency || "",
        m.cost_orig != null ? +m.cost_orig : "",
        m.cost_rate != null ? +m.cost_rate : "",
        m.party || "",
        placeCode(s, m.location_id),
        KIND_EN[kind.of(m)],
        m.expiry || "",
        m.batch || "",
        m.sale_id && anySale.has(m.sale_id) ? saleNo(anySale.get(m.sale_id)) : kind.returnOf(m)?.sale ? saleNo(kind.returnOf(m).sale) : "",
      ]),
      // Each delivery checked (036): what arrived, how many were approved (Qty) and turned away.
      ...(s.waiting || [])
        .filter((w) => w.status == "done")
        .flatMap((w) => {
          const row = (q, kindText, why) => [
            isoTime(w.checked_at),
            sku(w.item_id),
            "Check",
            q,
            `arrived ${+w.qty}, scanned ${isoTime(w.created_at)} by ${whoOf(s, w.created_by) || "?"}`,
            whoOf(s, w.checked_by),
            why,
            w.unit_cost != null ? +w.unit_cost : "",
            "",
            "",
            "",
            w.party || "",
            placeCode(s, w.location_id),
            kindText,
            w.expiry || "",
            w.batch || "",
            "",
          ];
          return [
            ...(+w.good > 0 ? [row(+w.good, "Delivery checked: approved", "")] : []),
            ...(+w.good < +w.qty ? [row(+w.qty - +w.good, "Delivery checked: turned away", reasonLabel(w.reason, w.reason_text))] : []),
          ];
        }),
    ],
    // Stock by place (033): one row per product and place, then what is in no place.
    Places: [
      ["Place", "Site", "SKU", "Name", "Qty", "Unit"],
      ...placeOrder(s).flatMap((l) =>
        (s.places || [])
          .filter((p) => p.location_id == l.id && byId.has(p.item_id))
          .map((p) => {
            const i = byId.get(p.item_id);
            return [l.code, l.kind == "bin" ? placeCode(s, l.parent_id) : l.code, i.sku, i.name, +p.qty, i.unit || ""];
          }),
      ),
      ...s.items
        .map((i) => [i, unplaced(s.places || [], i)])
        .filter(([, q]) => q > 0)
        .map(([i, q]) => ["(Not placed)", "", i.sku, i.name, q, i.unit || ""]),
    ],
    Staff: staffCsv(s),
  };
};

// Staff activity: one row per person and day (one name lookup per person),
// with what their write-offs that day were worth at today's cost.
function staffCsv(s) {
  const known = new Map(),
    name = (id) => (known.has(id) ? known.get(id) : known.set(id, whoOf(s, id)).get(id)),
    work = staffWork(s),
    days = [...new Set(work.map((r) => r.day))],
    at = new Map(days.map((d, i) => [d, i])),
    wo = writeOffsIn(
      s,
      days.map((d) => {
        const a = new Date(d + "T00:00:00").getTime();
        return [a, a + 864e5];
      }),
    ),
    woValue = (r) => wo[at.get(r.day)].find((p) => p.who == r.who)?.value || 0;
  return [
    ["Date", "Person", "Receipts", "Sales (LAK)", "Voids", "Returns", "Received", "Scanned for checking", "Checked", "Shipped out", "Written off", "Written off (LAK)", "Count corrections", "Other stock changes", "Moves between places", "Actions", "First", "Last"],
    ...work
      .sort((a, b) => a.day.localeCompare(b.day) || name(a.who).localeCompare(name(b.who)))
      .map((r) => [
        r.day,
        name(r.who),
        r.receipts,
        r.sales,
        r.voids,
        r.returns,
        r.received,
        r.scanned,
        r.checked,
        r.shipped,
        r.writtenOff,
        woValue(r),
        r.counted,
        r.other,
        r.moves,
        r.actions,
        isoTime(r.first).slice(11),
        isoTime(r.last).slice(11),
      ]),
  ];
}

// The PDF font: Phetsarath for Lao, DejaVu for Latin (scripts/make-pdf-font.py).
let fontData = null;
function pdfFont() {
  const b64 = async (url) => {
    const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  };
  return (fontData ||= Promise.all([b64(regularUrl), b64(boldUrl)]).catch((e) => {
    fontData = null;
    throw e;
  }));
}

// The shop's own date: in Laos the UTC date is still yesterday before 7 am.
const today = () => localToday();
const fileName = (s, k, ext) =>
  `${k}-${String(s.shop?.name || "shop")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .slice(0, 40)}-${today()}.${ext}`;
// ---------- PDF ----------

async function reportPdf(R, name) {
  const [{ jsPDF }, { autoTable }, [regular, bold]] = await Promise.all([import("jspdf"), import("jspdf-autotable"), pdfFont()]);
  const d = new jsPDF({ orientation: "landscape" });
  d.addFileToVFS("rp-regular.ttf", regular);
  d.addFont("rp-regular.ttf", "RP", "normal");
  d.addFileToVFS("rp-bold.ttf", bold);
  d.addFont("rp-bold.ttf", "RP", "bold");
  const W = d.internal.pageSize.getWidth(),
    H = d.internal.pageSize.getHeight(),
    L = 14;
  d.setFont("RP", "bold");
  d.setFontSize(12);
  d.text(R.shop, L, 14);
  d.setFontSize(15);
  d.text(R.title, W / 2, 23, { align: "center" });
  d.setFont("RP", "normal");
  d.setFontSize(9);
  if (R.by) d.text(`${t("rp.by")}: ${R.by}`, L, 31);
  if (R.period) d.text(`${t("rp.period")}: ${R.period}`, L, 36);
  d.text(`${t("rp.date")}: ${R.date}`, W - L, 31, { align: "right" });
  d.text(`${t("rp.no")}: ${R.no}`, W - L, 36, { align: "right" });
  let y = 41;
  const base = { font: "RP", fontSize: 8.5, textColor: 20, lineColor: 140, lineWidth: 0.15, cellPadding: 1.6 },
    shade = 232;
  for (const tb of R.tables) {
    const m = tb.cols.length;
    if (tb.title) {
      d.setFont("RP", "bold");
      d.setFontSize(10);
      d.text(tb.title, L, y + 3);
      y += 6;
    }
    const line = (r, tot) => {
      if (!tot) return r.map((v, c) => fmtNum(v, tb.cols[c].type));
      const k = labelSpan(r);
      return [
        { content: r[0], colSpan: k, styles: { fontStyle: "bold", fillColor: shade, halign: "left" } },
        ...r.slice(k).map((v, i) => ({ content: fmtNum(v, tb.cols[k + i].type), styles: { fontStyle: "bold", fillColor: shade } })),
      ];
    };
    const body = [];
    for (const g of tb.groups) {
      if (g.title) body.push([{ content: g.title, colSpan: m, styles: { fontStyle: "bold", fillColor: 245, halign: "left" } }]);
      for (const r of g.rows) body.push(line(r, false));
      if (g.total) body.push(line(g.total, true));
    }
    if (tb.grand) body.push(line(tb.grand, true));
    autoTable(d, {
      head: [tb.cols.map((c) => c.h)],
      body,
      startY: y,
      margin: { left: L, right: L, bottom: 14 },
      styles: base,
      headStyles: { ...base, fontStyle: "bold", fillColor: shade, textColor: 0, halign: "center", valign: "middle" },
      columnStyles: Object.fromEntries(tb.cols.map((c, i) => [i, { halign: NUM(c.type) ? "right" : c.type == "c" ? "center" : "left" }])),
    });
    y = (d.lastAutoTable?.finalY ?? y) + 7;
  }
  autoTable(d, {
    head: [[t("rp.summary"), ""]],
    body: R.summary.map(([l, v, type]) => [l, fmtNum(v, type)]),
    startY: y,
    margin: { left: W - L - 110, right: L, bottom: 14 },
    tableWidth: 110,
    theme: "plain",
    styles: { font: "RP", fontSize: 9, cellPadding: 0.8, textColor: 20 },
    headStyles: { font: "RP", fontStyle: "bold" },
    columnStyles: { 1: { halign: "right", fontStyle: "bold" } },
  });
  // Signatures under the summary, or on a new page when they would not fit.
  y = (d.lastAutoTable?.finalY ?? y) + 8;
  if (y + 26 > H - 10) {
    d.addPage();
    y = 20;
  }
  const k = R.sign.length;
  R.sign.forEach((role, i) => {
    const x = L + ((W - 2 * L) * (i + 0.5)) / k;
    d.setFont("RP", "bold");
    d.setFontSize(10);
    d.text(role, x, y, { align: "center" });
    d.setFont("RP", "normal");
    d.setFontSize(9);
    d.text("..........................", x, y + 15, { align: "center" });
    d.text(t("rp.signName"), x, y + 20, { align: "center" });
    d.text(t("rp.signDate"), x, y + 25, { align: "center" });
  });
  const pages = d.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    d.setPage(p);
    d.setFont("RP", "normal");
    d.setFontSize(8);
    d.text(`${R.no} · ${p} / ${pages}`, W / 2, H - 7, { align: "center" });
  }
  d.save(name);
}

// ---------- print ----------

export const reportHtml = (R) => {
  const cls = (type) => (NUM(type) ? ' class="n"' : type == "c" ? ' class="c"' : "");
  const tables = R.tables
    .map((tb) => {
      const m = tb.cols.length,
        tot = (r) => {
          const k = labelSpan(r);
          return `<tr class="tot"><td colspan="${k}">${E(r[0])}</td>${r
            .slice(k)
            .map((v, i) => `<td${cls(tb.cols[k + i].type)}>${E(fmtNum(v, tb.cols[k + i].type))}</td>`)
            .join("")}</tr>`;
        };
      const body = tb.groups
        .map(
          (g) =>
            (g.title ? `<tr class="grp"><td colspan="${m}">${E(g.title)}</td></tr>` : "") +
            g.rows.map((r) => `<tr>${r.map((v, c) => `<td${cls(tb.cols[c].type)}>${E(fmtNum(v, tb.cols[c].type))}</td>`).join("")}</tr>`).join("") +
            (g.total ? tot(g.total) : ""),
        )
        .join("");
      return `${tb.title ? `<h5>${E(tb.title)}</h5>` : ""}<table><thead><tr>${tb.cols
        .map((c) => `<th>${E(c.h)}</th>`)
        .join("")}</tr></thead><tbody>${body}${tb.grand ? tot(tb.grand) : ""}</tbody></table>`;
    })
    .join("");
  return `<div class="report"><div class="rh"><b class="shop">${E(R.shop)}</b><h4>${E(R.title)}</h4><div class="meta"><span>${
    R.by ? E(`${t("rp.by")}: ${R.by}`) : ""
  }${R.period ? "<br>" + E(`${t("rp.period")}: ${R.period}`) : ""}</span><span class="r">${E(`${t("rp.date")}: ${R.date}`)}<br>${E(
    `${t("rp.no")}: ${R.no}`,
  )}</span></div></div>${tables}<table class="sum"><thead><tr><th colspan="2">${E(t("rp.summary"))}</th></tr></thead><tbody>${R.summary
    .map(([l, v, type]) => `<tr><td>${E(l)}</td><td class="n">${E(fmtNum(v, type))}</td></tr>`)
    .join("")}</tbody></table><div class="sign">${R.sign
    .map(
      (r) =>
        `<div><b>${E(r)}</b><span>....................................</span><span>${E(t("rp.signName"))}</span><span>${E(t("rp.signDate"))}</span></div>`,
    )
    .join("")}</div></div>`;
};

const printReport = (R) => printHtml(reportHtml(R));

/** Print a page of HTML on its own (a report, barcode stickers). */
export async function printHtml(html) {
  // The print font loads only when first used: wait for it, or the first
  // printout comes out in the fallback font.
  await Promise.all([
    document.fonts.load('10px "RAPIDE POS-IMS PDF"'),
    document.fonts.load('bold 10px "RAPIDE POS-IMS PDF"'),
  ]).catch(() => {});
  $("#print").innerHTML = html;
  document.body.classList.add("printing");
  const done = () => {
    document.body.classList.remove("printing");
    removeEventListener("afterprint", done);
  };
  addEventListener("afterprint", done);
  print();
  setTimeout(done, 1500); // browsers without afterprint
}

export async function exportSet(s, k, f) {
  // Sales, movements and orders for the dates picked on the Export page.
  const range = DATED.includes(k) ? ordered(repRange()) : {},
    when = rangeText(range);
  s = DATED.includes(k) ? inRange(s, range) : s;
  if (f == "csv") return download(new Blob(["﻿" + toCsv(sets(s)[k])], { type: "text/csv" }), fileName(s, k, "csv"));
  const R = report(s, k);
  if (when) R.period = when;
  if (f == "print") return printReport(R);
  if (f == "xlsx")
    return download(
      await xlsxBlob([reportSheet(R), dataSheet(sets(s)[k])], lang() == "lo" ? "Phetsarath OT" : "Calibri"),
      fileName(s, k, "xlsx"),
    );
  return reportPdf(R, fileName(s, k, "pdf"));
}

/** One order (029) as a printed form, a PDF or an Excel file. */
export async function exportOrder(s, o, f) {
  const R = orderReport(s, o);
  if (f == "print") return printReport(R);
  if (f == "xlsx") return download(await xlsxBlob([reportSheet(R)], lang() == "lo" ? "Phetsarath OT" : "Calibri"), fileName(s, R.no, "xlsx"));
  return reportPdf(R, fileName(s, R.no, "pdf"));
}

export async function exportZip(s) {
  const { default: JSZip } = await import("jszip");
  const z = new JSZip(),
    all = sets(s);
  for (const k in all) z.file(k + ".csv", "﻿" + toCsv(all[k]));
  // Every report as a printed form, one sheet each, for reading and printing.
  z.file(
    "Reports.xlsx",
    await xlsxBlob(
      SETS.map((k) => ({ ...reportSheet(report(s, k)), name: t("rp.title." + k) })),
      lang() == "lo" ? "Phetsarath OT" : "Calibri",
    ),
  );
  z.file(
    "backup.json",
    JSON.stringify(
      {
        shop: s.shop,
        items: s.items,
        packs: s.packs,
        customers: s.customers,
        lots: s.lots,
        // no-date batches (019), customer returns (035), deliveries waiting (036)
        undated_lots: s.ulots,
        returns: s.returns,
        deliveries_waiting: s.waiting,
        orders: s.orders,
        order_lines: s.orderLines,
        movements: s.movements,
        sales: s.sales,
        sale_lines: s.saleLines,
        // Places, what each holds, and the last 30 days' moves (032, 033).
        locations: s.locations,
        item_places: s.places,
        transfers: s.transfers,
        settings: s.settings,
        exported_at: new Date().toISOString(),
      },
      null,
      1,
    ),
  );
  const day = today(),
    shop = String(s.shop?.name || "shop")
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .slice(0, 40);
  download(await z.generateAsync({ type: "blob" }), `RAPIDE-POS-IMS-${shop}-${day}.zip`);
}
