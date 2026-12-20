import { E, fmt, num, dateText, expiryNote } from "../lib/util.js";
import { t } from "../i18n/index.js";
import { catText } from "../lib/report.js";
import { isOwner, cashierUi, photoSrc } from "../data/store.js";
import { status, undatedBatches } from "../lib/expiry.js";
import { SIGN } from "../lib/rates.js";
import { blockTag, blockBtns } from "./exp.js";
import { usesPlaces } from "../scanner.js";
import { STEP, moreRow } from "../lib/more.js";
import { ic } from "../lib/icons.js";

// q: search text. f: all | consumable | durable | soon | expired | loss. s: sort order (SORTS)
// open: products whose batch list is rolled down (kept while the list redraws).
// n: how many rows are drawn (Show more adds STEP; a new search, filter or sort starts again).
export const ui = { q: "", f: "all", s: "name", open: new Set(), n: STEP };

// Lists counted once per product, then looked up: going through every pack,
// place or delivery again for each product froze the screen at 10,000+ products.
// key: what to group by; add: what to sum (nothing: keep the rows themselves).
function per(list, key, add) {
  const m = new Map();
  for (const x of list || [])
    if (add) m.set(x[key], (m.get(x[key]) || 0) + add(x));
    else (m.get(x[key]) || m.set(x[key], []).get(x[key])).push(x);
  return m;
}

// Column order, shared by the header and the per-cell mobile labels
// (styles.css shows `data-l` instead of the hidden header on narrow screens).
const COLS = ["th.sku", "th.name", "th.category", "th.qty", "th.min", "th.cost", "th.price", "th.value"];
// What the shop pays is the owner's business: cashiers see no cost, and no value
// (quantity × cost would give it away).
const cols = () => (cashierUi() ? COLS.filter((k) => k != "th.cost" && k != "th.value") : COLS);

// The soonest expiry per product (lots arrive sorted by date).
const firstExpiry = (s) => {
  const m = new Map();
  for (const l of s.lots) if (!m.has(l.item_id)) m.set(l.item_id, l.expiry);
  return m;
};

// Every batch per product: the dated ones soonest first, then the undated
// stock when it has a batch no. (018).
const batchesOf = (s) => {
  const m = new Map();
  for (const l of [...s.lots, ...undatedBatches(s)]) {
    if (!m.has(l.item_id)) m.set(l.item_id, []);
    m.get(l.item_id).push(l);
  }
  return m;
};
// "EXP 31/12/2026 · in 40 days", or "No date" for undated stock.
// Sold under what it cost (cost is kept in kip, whatever it was typed in):
// a warning only, a loss leader can be meant.
export const belowCost = (i) => +i.cost > 0 && +i.price > 0 && +i.price < +i.cost;
export const wBelowCost = (i) => +i.cost > 0 && +i.price_wholesale > 0 && +i.price_wholesale < +i.cost;

const when = (l) => (l.expiry ? `${t("exp.short")} ${dateText(l.expiry)}${expiryNote(l.expiry)}` : t("inv.noDate"));

// Where a product's stock is (032): its places, by code, and what is in none.
function placesOf(s) {
  const code = new Map(s.locations.map((l) => [l.id, l.code])),
    by = new Map();
  for (const p of s.places) (by.get(p.item_id) || by.set(p.item_id, []).get(p.item_id)).push({ code: code.get(p.location_id) || "?", qty: +p.qty });
  for (const list of by.values()) list.sort((a, b) => a.code.localeCompare(b.code));
  return by;
}

/** The products shown now: the search, filter and order on screen. */
export function shown(s, bats = batchesOf(s), where = placesOf(s)) {
  const q = ui.q.toLowerCase(),
    next = firstExpiry(s),
    // products with a batch that is soon / expired: any of its dated batches,
    // not only the first (a product with an expired batch can also have one expiring soon)
    hit = ui.f == "soon" || ui.f == "expired" ? new Set(s.lots.filter((l) => status(l.expiry) == ui.f).map((l) => l.item_id)) : null,
    pass = (i) => {
      switch (ui.f) {
        case "consumable":
        case "durable":
          return (i.kind || "durable") == ui.f;
        case "soon":
        case "expired":
          return hit.has(i.id);
        case "loss":
          return belowCost(i) || wBelowCost(i);
      }
      return true;
    },
    L = s.items.filter(
      (i) =>
        pass(i) &&
        (!q ||
          [i.sku, i.name, i.category, catText(i.category), i.barcode, ...(bats.get(i.id) || []).map((l) => l.batch || ""), ...(where.get(i.id) || []).map((p) => p.code)]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
  sortBy(L, next);
  return L;
}

export function rows(s) {
  const q = ui.q.toLowerCase(), // a search for a batch no. opens that product's batch list
    bats = batchesOf(s),
    where = placesOf(s),
    L = shown(s, bats, where);
  // every column, plus the one for the ⋮ menu
  const C = cols(),
    span = C.length + 1;
  if (!L.length)
    return `<tr><td colspan="${span}" class="mut">${t(s.items.length ? "inv.noMatch" : "inv.none")}</td></tr>`;
  // each column's label, for the phone layout; a column not in it is not shown
  const l = Object.fromEntries(C.map((k) => [k, E(t(k))])),
    // Cashier mode: look only (stock, batches, dates), no buttons that change anything.
    ro = cashierUi(),
    packsOf = per(s.packs, "item_id"),
    boxes = per(
      (s.packReceipts || []).filter((r) => r.size == null),
      "pack_id",
      (r) => +r.boxes,
    ),
    waits = per(
      (s.waiting || []).filter((w) => w.status == "waiting"),
      "item_id",
      (w) => +w.qty,
    );
  return (
    L.slice(0, ui.n)
      .map((i) => rowOf(s, i, q, ro, l, bats, where, packsOf, boxes, waits))
      .join("") + moreRow(L.length - ui.n, "invMore", span)
  );
}

// One product's row (and its rolled-down batch list).
function rowOf(s, i, q, ro, l, bats, where, packsOf, boxes, waits) {
  const low = +i.qty < +i.min_qty,
    id = E(i.id),
    td = (k, v, cls) => (k in l ? `<td data-l="${l[k]}"${cls ? ` class="${cls}"` : ""}><span class="v">${v}</span></td>` : ""),
    kind = i.kind == "consumable" ? "consumable" : "durable";
  // Its packs ("Carton × 24 · ₭210,000"). Tapping one changes it: the owner
  // any, staff only one with no price yet. "× ?" is a box not counted yet.
  const packs = (packsOf.get(i.id) || [])
    .map((p) => {
      const edit = !ro && (isOwner() || !+p.price),
        wait = boxes.get(p.id) || 0;
      return `<${edit ? `button class="tag pk${p.size == null ? " warn" : ""}" data-act="editPack" data-item="${id}" data-id="${E(p.id)}"` : 'span class="tag"'}>${E(
        p.name,
      )} × ${p.size == null ? "?" : num(p.size)}${+p.price ? ` · ${fmt(p.price)}` : ""}${
        wait ? ` · ${t("inv.waiting", { n: num(wait) })}` : ""
      }</${edit ? "button" : "span"}>`;
    })
    .join(" ");
  // One batch: its line under the name (date · batch no. · how many).
  // Several: a button that rolls down a list of them under the product, so
  // two deliveries of the same product are never mixed up.
  const B = bats.get(i.id) || [],
    cls = (l) => (!l.expiry || status(l.expiry) == "ok" ? "mut" : "warn"),
    batchNo = (l) => (l.batch ? `${t("exp.batchShort")} ${E(l.batch)}` : `<span class="mut">${t("inv.noBatchNo")}</span>`),
    open = B.length > 1 && (ui.open.has(i.id) || (q && B.some((l) => String(l.batch || "").toLowerCase().includes(q)))),
    lines =
      B.length == 1
        ? `<br><small class="${cls(B[0])}">${when(B[0])}${
            B[0].batch ? ` · ${t("exp.batchShort")} ${E(B[0].batch)}` : ""
          } · ${num(B[0].qty)}</small>${blockTag(B[0])}${ro ? "" : ` <span class="blk1">${blockBtns(B[0])}</span>`}`
        : B.length > 1
          ? `<br><button type="button" class="bt${open ? " on" : ""}${B.some((l) => cls(l) == "warn") ? " warn" : ""}" data-act="invBatches" data-id="${id}" aria-expanded="${!!open}"><i class="chev" aria-hidden="true">▸</i><span class="bt-t"><b>${t("inv.batchesN", { n: B.length })}${B.some((l) => l.blocked_at) ? " ⛔" : ""}</b><span>${
              B[0].expiry ? `${t("exp.short")} ${dateText(B[0].expiry)}` : t("inv.noDate")
            }</span>${nums(B) ? `<small class="bt-n">${nums(B)}</small>` : ""}</span></button>`
          : "",
    detail =
      B.length > 1
        ? `<tr class="bd${open ? " open" : ""}" data-for="${id}"><td colspan="${Object.keys(l).length + 1}"><div class="bdw"><div class="bl">${B.map(
            (l) =>
              `<div class="br ${cls(l)}"><span>${when(l)}${blockTag(l)}</span><span>${batchNo(l)}</span><span class="q">${num(
                l.qty,
              )}${i.unit ? " " + E(i.unit) : ""}</span><span>${ro ? "" : `${blockBtns(l)}<button class="g" data-act="lotBatch" ${
                `data-id="${E(l.id)}"`
              }>${t(
                l.batch ? "exp.editBatch" : "exp.addBatch",
              )}</button>`}</span></div>`,
          ).join("")}${ro ? "" : `<p class="mt"><a href="#exp" data-act="expFor" data-sku="${E(i.sku)}">${t("inv.openExpiry")}</a></p>`}</div></div></td></tr>`
        : "";
  // "A-01-03: 40 · Not placed: 60", for a product with stock in a place,
  // and a Move button (033) once the shop has places to move between.
  const P = where.get(i.id) || [],
    // what is in no place (the same sum as unplaced() in data/apply.js)
    rest = Math.max(+i.qty, 0) - P.reduce((a, p) => a + p.qty, 0),
    mv = !ro && usesPlaces() && (P.length || rest > 0),
    placed =
      P.length || mv
        ? `<br><small class="mut">📍 ${[...P.map((p) => `${E(p.code)}: ${num(p.qty)}`), ...(rest > 0 ? [`${t("loc.unplaced")}: ${num(rest)}`] : [])].join(" · ")}</small>${
            mv ? ` <button class="g mv" data-act="placeMove" data-id="${id}">⇄ ${t("loc.move")}</button>` : ""
          }`
        : "";
  const pic = photoSrc(i),
    wq = waits.get(i.id) || 0,
    name = `${E(i.name)} <span class="tag ${kind}">${t("kind." + kind)}</span>${wq ? ` <span class="tag warn">${t("dlv.tag", { n: num(wq) })}</span>` : ""}${packs ? "<br>" + packs : ""}${lines}${placed}`;
  const cost =
    fmt(i.cost) +
    (i.cost_currency && i.cost_currency != "LAK" ? `<br><small class="mut">${SIGN[i.cost_currency]}${num(i.cost_orig)}</small>` : "");
  // The product's photo, if it has one, sits beside its SKU.
  return `<tr>${td(
    "th.sku",
    pic ? `<span class="skuph"><img class="ph" src="${E(pic)}" alt="" loading="lazy"><b>${E(i.sku)}</b></span>` : `<b>${E(i.sku)}</b>`,
    pic ? "sku hasph" : "sku",
  )}${td("th.name", name, "nm")}${td("th.category", E(catText(i.category)))}${td(
    "th.qty",
    num(i.qty) + (i.unit ? " " + E(i.unit) : "") + (low ? " ⚠" : ""),
    low ? "warn" : "",
  )}${td("th.min", num(i.min_qty))}${td("th.cost", cost)}${td(
    "th.price",
    fmt(i.price) +
      (!ro && belowCost(i) ? `<br><small class="warn">⚠ ${t("inv.belowCost")}</small>` : "") +
      (!ro && wBelowCost(i) ? `<br><small class="warn">⚠ ${t("inv.wBelowCost")}</small>` : ""),
  )}${td(
    "th.value",
    fmt(i.qty * i.cost),
  )}<td class="act">${ro ? "" : menu(i, id)}</td></tr>${detail}`;
}

// A product's actions, in one ⋮ menu (main.js opens and places it).
const menu = (i, id) => {
  const item = (act, icon, tip, more = "") => `<button type="button" class="g${act == "delItem" ? " bad" : ""}" data-act="${act}" data-id="${id}"${more}>${icon} ${t(tip)}</button>`;
  return `<details class="menu"><summary title="${E(t("inv.actions"))}" aria-label="${E(t("inv.actions"))}">${ic("dots")}</summary><div>${[
    item("adj", "＋", "tip.addStock", ' data-dir="1"'),
    item("adj", "－", "tip.removeStock", ' data-dir="-1"'),
    item("editItem", "✎", "tip.edit"),
    item("addPack", "📦", "tip.addPack"),
    item("itemLabels", "🏷️", "tip.labels"),
    isOwner() ? item("delItem", "🗑", "tip.delete") : "",
  ].join("")}</div></details>`;
};

const FILTERS = ["all", "consumable", "durable", "soon", "expired", "loss"];
// The batch numbers of a product's batches, soonest date first, each once:
// "L001, L002" (the first 3, then "+N"), so they show without opening the list.
function nums(B) {
  const all = [];
  for (const l of B)
    for (const n of String(l.batch || "").split(","))
      if (n.trim() && !all.some((x) => x.toLowerCase() == n.trim().toLowerCase())) all.push(n.trim());
  if (!all.length) return "";
  return `${E(all.slice(0, 3).join(", "))}${all.length > 3 ? ` +${all.length - 3}` : ""}`;
}

const SORTS = ["name", "sku", "expiry", "recent", "qty", "low"];

// Products with no date go last when sorting by expiry; ties keep name order.
function sortBy(L, next) {
  const byName = (a, b) => a.name.localeCompare(b.name),
    far = "9999-12-31",
    by = {
      name: byName,
      sku: (a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true }),
      expiry: (a, b) => (next.get(a.id) || far).localeCompare(next.get(b.id) || far) || byName(a, b),
      recent: (a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || byName(a, b),
      qty: (a, b) => a.qty - b.qty || byName(a, b),
      low: (a, b) => a.qty - a.min_qty - (b.qty - b.min_qty) || byName(a, b),
    }[ui.s];
  if (by) L.sort(by);
}

export default function inv(s) {
  return `<div class="card"><div class="row"><input id="q" placeholder="${E(t("inv.search"))}" value="${E(
    ui.q,
  )}" data-input="search"><select data-input="invSort" aria-label="${E(t("inv.sortBy"))}">${SORTS.map(
    (k) => `<option value="${k}"${k == ui.s ? " selected" : ""}>${t("inv.s." + k)}</option>`,
  ).join("")}</select>${
    cashierUi() ? "" : `<button class="g" data-act="invLabels">🏷️ ${t("lbl.print")}</button><button class="g" data-act="blockFind">${t("blk.find")}</button>`
  }</div><div class="chips" role="radiogroup" aria-label="${E(t("inv.filterBy"))}">${FILTERS.filter((f) => f != "loss" || !cashierUi())
    .map(
      (f) =>
        `<label><input type="radio" name="invf" value="${f}" data-input="invFilter"${f == ui.f ? " checked" : ""}><span>${t("inv.f." + f)}${
          f == "all" ? ` · ${num(s.items.length)}` : ""
        }</span></label>`,
    )
    .join("")}</div></div><div class="card ts"><table class="rt invt"><thead><tr>${cols().map(
    (k) => `<th>${t(k)}</th>`,
  ).join("")}<th></th></tr></thead><tbody id="tb">${rows(s)}</tbody></table></div>`;
}
