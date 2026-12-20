// The till. Scan or search to add products, take cash or a transfer, print a
// receipt. The cart lives here, not in the shop data, and this screen updates
// its own pieces: a till always has a field in focus, which would otherwise
// stop the page redrawing.
import { $, E, fmt, num, dt, toast, dateText, form, reasonFields, reasonOf } from "../lib/util.js";
import { t, tn, fTime } from "../i18n/index.js";
import * as store from "../data/store.js";
import { state, isOwner, canWrite, cashierUi, tillPage } from "../data/store.js";
import { lookupCode, status } from "../lib/expiry.js";
import { receiptHtml, printReceipt, paper } from "../lib/receipt.js";
import { isQr } from "../lib/camera.js";
import { exact, blockedQty, linePrice, priceOf, vatOf, saleNo, saleBatchQty, expiredQty, returnable, refundOf, returnLate, RETURN_DAYS } from "../data/apply.js";
import { today } from "../lib/expiry.js";
import { describe, tillQr, qrSvg, saleRef } from "../lib/payqr.js";

// The shop's bank QR for this total, or null when there is nothing to show.
// The sale's id is made here when the QR first shows, so the reference in the
// QR is the one the sale is saved with (any change to the cart makes a new one).
function payQr(total) {
  const code = state.settings.pay_qr;
  if (st.method != "transfer" || !code || !(total > 0)) return null;
  st.cid ||= crypto.randomUUID();
  return {
    ...tillQr(code, total, state.settings.pay_qr_amount !== false, saleRef(st.cid)),
    merchant: describe(code).merchant,
  };
}

const refHtml = (q) => (q.ref ? `<p class="mut">${t("pos.qrRef", { ref: E(q.ref) })}</p>` : "");

// Redrawn only when the QR or the total changes: refresh() runs on every keystroke.
function qrBoxHtml(total) {
  const q = payQr(total);
  if (!q)
    return st.method == "transfer" && !state.settings.pay_qr && isOwner() ? `<p class="mut mt">${t("pos.qrSetUp")}</p>` : "";
  return `<div class="payqr">${qrSvg(q.text)}</div>${q.merchant ? `<p class="mt"><b>${E(q.merchant)}</b></p>` : ""}<p class="mut">${t(
    q.hasAmount ? "pos.qrHasAmount" : "pos.qrTypeAmount",
    { total: fmt(total) },
  )}</p>${refHtml(q)}<button class="g" data-act="posQrBig">${t("pos.qrBig")}</button>`;
}

/** The QR full-screen, to turn towards the customer. */
export function showQr() {
  const total = totals().total,
    q = payQr(total);
  if (!q) return;
  const dlg = $("#dlg");
  dlg.innerHTML = `<div class="qrdlg">${q.merchant ? `<h3>${E(q.merchant)}</h3>` : ""}<div class="payqr big">${qrSvg(
    q.text,
  )}</div><b class="n big">${fmt(total)}</b><p class="mut">${t(q.hasAmount ? "pos.qrHasAmount" : "pos.qrTypeAmount", {
    total: fmt(total),
  })}</p>${refHtml(q)}<div class="row mt"><button class="b" data-act="closeDlg">${t("btn.close")}</button></div></div>`;
  dlg.showModal();
  dlg.querySelector(".b").focus();
}

// cid: this sale's id for the database, made once and kept across retries, so
// a sale resent after a dropped connection is not sold twice. Any change to
// the cart makes it a different sale, with a new id.
// A cart line: { k, id, qty, pack, exp }. pack: a pack id (qty counts packs);
// exp: the expiry date of a batch sold at its expiring price. k tells lines apart.
const st = { cart: [], discount: "", method: "cash", paid: "", cid: null, q: "" };

const item = (id) => state.items.find((i) => i.id == id);
// What can be sold: blocked batches (034) stay off the counter.
const sellable = (it) => Math.max(+it.qty - blockedQty(state, it.id), 0);
const keyOf = (id, pack, exp) => [id, pack || "", exp || ""].join("|");
const packOf = (l) => (l.pack ? state.packs.find((p) => p.id == l.pack) : null);
// The line's price as create_sale() will work it out; null when it can't be priced.
const priceLine = (it, l) => {
  try {
    return priceOf(state, it, { qty: l.qty, pack_id: l.pack, expiry: l.exp });
  } catch {
    return { price: 0, ws: false, pack: null, base: l.qty };
  }
};
// The cheapest batch of a product with an expiring price, if any.
const cutLot = (it) =>
  state.lots.filter((x) => x.item_id == it.id && x.price != null).sort((a, b) => a.price - b.price)[0] || null;

// A line at a batch's expiring price for more than that batch holds: the
// price would go on every unit, the full-price ones too. Charge waits until
// the rest is on its own line. Returns how many the batch has, or 0 when fine.
const cutShort = (l) => {
  if (!l.exp || l.pack) return 0;
  const lot = state.lots.find((x) => x.item_id == l.id && x.expiry == l.exp && x.price != null);
  return lot && l.qty > +lot.qty ? +lot.qty : 0;
};

// Expired stock (025): how many units of a product are still in date, and
// whether this sale would need some of the expired ones. Off by default:
// the shop can allow it in Settings (settings.sell_expired).
const inDate = (it) => Math.max(+it.qty - expiredQty(state, it.id), 0);
const needsExpired = (it, n, lines) =>
  (expiredQty(state, it.id) > 0 && n > inDate(it)) ||
  lines.some((l) => l.id == it.id && !l.pack && l.exp && l.exp < today());
const sellExpired = () => !!state.settings.sell_expired;

// linePrice: the same rule as create_sale() in the database; shown here, decided there.
export { linePrice };

function totals() {
  let sub = 0,
    problems = 0;
  const need = new Map(); // units each product needs, packs counted out
  for (const l of st.cart) {
    const it = item(l.id);
    if (!it) continue;
    const { price: p, base } = priceLine(it, l);
    sub = exact(sub + p * l.qty);
    need.set(it.id, (need.get(it.id) || 0) + base);
    if (!(p > 0)) problems++;
    if (cutShort(l)) problems++;
  }
  // Offline, the count on this device can be behind (another till received
  // stock): the goods are in the customer's hand, so the sale goes ahead and
  // the server flags it if the stock really wasn't there.
  if (state.online) for (const [id, n] of need) if (n > sellable(item(id))) problems++;
  // Expired units stay off the counter unless the shop allows them. Dates
  // don't depend on the server, so this holds offline too.
  if (!sellExpired()) for (const [id, n] of need) if (needsExpired(item(id), n, st.cart)) problems++;
  // A discount is whole kip from 0 up to the subtotal. Anything else blocks
  // Charge with a note under the box, never quietly capped: a typo of 999999
  // must not hand the goods over for ₭0 (create_sale() refuses it as well).
  const d = String(st.discount).trim() == "" ? 0 : +st.discount,
    discBad = !Number.isInteger(d) || d < 0 || d > sub;
  if (discBad) problems++;
  const discount = discBad ? 0 : d,
    total = exact(sub - discount),
    paid = st.method == "cash" ? +st.paid || 0 : total;
  return { sub, discount, discBad, total, paid, change: exact(paid - total), problems, need };
}

const changed = () => {
  st.cid = null;
  refresh();
};

export function add(id, qty = 1, pack = null, exp = null) {
  const it = item(id);
  if (!it) return;
  const k = keyOf(id, pack, exp),
    l = st.cart.find((x) => x.k == k);
  if (l) l.qty += qty;
  else st.cart.unshift({ k, id, qty, pack, exp });
  st.q = "";
  const q = $("#pq");
  if (q) q.value = "";
  changed();
}

/** A scanned or typed code: find the product and add it. */
export function addCode(code, format) {
  code = String(code || "").trim();
  if (!code) return;
  const { item: it, pack } = lookupCode(state.items, code, state.packs);
  // A box nobody has counted (or priced) yet can't be sold as a box.
  if (pack && pack.size == null) return toast(t("err.packNotCounted"), true);
  if (it) return add(it.id, 1, pack?.id ?? null);
  // A camera QR that is no product (a payment slip, a link): say so, don't search names.
  if (isQr(format)) return toast(t("scan.qrText", { text: code.slice(0, 60) }), true);
  // Not a code: the first product whose name matches what was typed.
  const m = matches(code);
  if (m.length == 1 || (m.length && code.length >= 3)) return add(m[0].id);
  toast(t("pos.notFound", { code }), true);
}

function matches(q) {
  q = q.toLowerCase();
  if (!q) return [];
  return state.items
    .filter((i) => [i.sku, i.name, i.barcode, i.category].join(" ").toLowerCase().includes(q))
    .slice(0, 8);
}

export const setQty = (k, q) => {
  const l = st.cart.find((x) => x.k == k);
  if (!l) return;
  q = Math.round(+q * 1000) / 1000;
  if (q > 0) l.qty = q;
  else st.cart = st.cart.filter((x) => x != l);
  changed();
};
export const inc = (k, d) => {
  const l = st.cart.find((x) => x.k == k);
  if (l) setQty(k, l.qty + d);
};
/** Switch a line between the normal price and its batch's expiring price. */
export function toggleCut(k) {
  const l = st.cart.find((x) => x.k == k),
    it = l && item(l.id);
  if (!it || l.pack) return;
  const lot = l.exp ? null : cutLot(it);
  st.cart = st.cart.filter((x) => x != l);
  add(it.id, l.qty, null, lot ? lot.expiry : null);
}
export const remove = (id) => setQty(id, 0);
/** Forget the sale in progress entirely, search box included: another shop is opening. */
export function reset() {
  st.q = "";
  st.cid = null;
  clear();
}
export const clear = () => {
  st.cart = [];
  st.discount = st.paid = "";
  // Every sale starts on Cash. Left on Transfer / QR, a cash sale would be
  // recorded as a transfer without asking for the cash, and the drawer would
  // not match the day's cash total. Forgetting to pick QR is harmless by
  // comparison: Charge stays blocked until cash received is filled in.
  st.method = "cash";
  changed();
  for (const s of ["#pdisc", "#ppaid"]) if ($(s)) $(s).value = "";
};
export function setMethod(m) {
  st.method = m;
  refresh();
}
export function quick(v) {
  st.paid = String(v);
  $("#ppaid").value = st.paid;
  refresh();
}
export function typed(el) {
  if (el.id == "pq") {
    st.q = el.value;
    return suggest();
  }
  if (el.id == "pdisc") st.discount = el.value;
  if (el.id == "ppaid") st.paid = el.value;
  if (el.dataset.qty) return typedQty(el);
  if (el.id == "pdisc") st.cid = null;
  refresh();
}

// A quantity being typed. Half-typed values ("", "-", "0") leave the line as it
// was, marked red, instead of dropping it from the sale while it stays on
// screen; ✕ is what removes a line. The line's amount is updated in place,
// since the cart isn't redrawn under the cursor.
function typedQty(el) {
  const l = st.cart.find((x) => x.k == el.dataset.qty),
    it = l && item(l.id);
  if (!it) return;
  const v = el.value.trim() == "" ? NaN : Math.round(+el.value * 1000) / 1000,
    ok = v > 0;
  el.classList.toggle("bad", !ok);
  if (ok && v != l.qty) {
    l.qty = v;
    st.cid = null;
  }
  const lt = el.closest("tr")?.querySelector(".lt");
  if (lt) lt.textContent = fmt(exact(priceLine(it, l).price * l.qty));
  refresh();
}

// Leaving the box (or Enter): put back the line's real quantity if what's in
// the box wasn't one, and redraw the cart so its notes (stock, price) are current.
if (typeof document != "undefined")
  document.addEventListener("change", (ev) => {
    const el = ev.target;
    if (!el.dataset?.qty || !$("#cart")?.contains(el)) return;
    const k = el.dataset.qty,
      keep = document.activeElement == el;
    $("#cart").innerHTML = cartHtml(totals().need);
    if (keep) $("#cart").querySelector(`[data-qty="${CSS.escape(k)}"]`)?.focus();
  });

function suggest() {
  const box = $("#psug");
  if (!box) return;
  box.innerHTML = matches(st.q)
    .map((i) => {
      const pic = store.photoSrc(i),
        text = `<b>${E(i.name)}</b><small>${E(i.sku)} · ${fmt(i.price)} · ${t("pos.inStock", { n: num(i.qty) })}</small>`;
      // With a photo: the picture, as big as in the stock list, and the words beside it.
      return pic
        ? `<button class="g hasph" data-act="posAdd" data-id="${E(i.id)}"><img class="ph" src="${E(pic)}" alt="" loading="lazy"><span class="st">${text}</span></button>`
        : `<button class="g" data-act="posAdd" data-id="${E(i.id)}">${text}</button>`;
    })
    .join("");
}

// With a server, only a device registered as a till sells (004_till_limit.sql).
const noTill = () => store.configured && !store.myTill();
const tillProblem = () => t(state.tillFull ? "err.tillFull" : "err.noTill", { max: state.shop?.max_tills ?? "", page: t(tillPage()) });

export async function charge() {
  if (!canWrite()) return toast(t("err.readonly"), true);
  if (noTill()) return toast(tillProblem(), true);
  const tt = totals();
  if (!st.cart.length) return toast(t("err.emptySale"), true);
  if (tt.discBad) {
    $("#pdisc")?.focus();
    return toast(t("pos.discBad", { sub: fmt(tt.sub) }), true);
  }
  if (tt.problems > 0 || qtyBeingFixed()) return;
  if (st.method == "cash" && tt.paid < tt.total) {
    $("#ppaid")?.focus();
    return toast(t("err.cashShort"), true);
  }
  st.cid ||= crypto.randomUUID();
  const sale = await store.createSale({
    client_id: st.cid,
    lines: st.cart.map((l) => ({ item_id: l.id, qty: l.qty, pack_id: l.pack, expiry: l.exp })),
    discount: tt.discount,
    method: st.method,
    paid: tt.paid,
  });
  clear();
  if (sale?.pending) toast(t("sync.savedHere"));
  showReceipt(sale.client_id);
}

// Receipts are found by the till's id for the sale (client_id), which stays
// the same when a sale made offline reaches the server and gets its own id.
const find = (cid) => state.sales.find((x) => x.client_id == cid || x.id == cid);

export function showReceipt(cid) {
  const sale = find(cid);
  if (!sale) return;
  const id = sale.client_id,
    lines = state.saleLines.filter((l) => l.sale_id == sale.id),
    html = receiptHtml(state.shop, sale, lines, saleBatchQty(state.movements, sale.id), returnsOf(sale)),
    dlg = $("#dlg");
  const p = paper(),
    size = (n) =>
      `<button type="button" class="g${p == n ? " on" : ""}" data-act="rcptPaper" data-p="${n}" data-id="${E(id)}" aria-pressed="${p == n}">${t("rc.mm", { n })}</button>`;
  dlg.innerHTML = `${html}<div class="row seg" role="group" aria-label="${E(t("rc.paper"))}">${size("58")}${size("80")}</div><div class="row mt"><button class="b" data-act="posPrint" data-id="${E(id)}">${t(
    "pos.print",
  )}</button><button class="g" data-act="closeDlg">${t(sale.status == "void" ? "btn.close" : "pos.next")}</button></div>`;
  dlg.showModal();
  dlg.querySelector(".b").focus();
}

export function printSale(cid) {
  const sale = find(cid);
  if (sale)
    printReceipt(
      receiptHtml(
        state.shop,
        sale,
        state.saleLines.filter((l) => l.sale_id == sale.id),
        saleBatchQty(state.movements, sale.id),
        returnsOf(sale),
      ),
    );
}

export async function voidIt(cid) {
  const sale = find(cid);
  if (!sale) return;
  // The app's own window, with why (025), instead of the browser's confirm().
  const f = await form(
    t("pos.void") + " #" + saleNo(sale),
    reasonFields("void"),
    t("pos.void"),
    E(t("pos.askVoid", { n: saleNo(sale), total: fmt(sale.total) })),
    async (v) => {
      const why = reasonOf(v);
      if (why.why) return why.why;
      await store.voidSale(sale.id, why);
      return "";
    },
  );
  if (f) toast(t("pos.voided", { n: saleNo(sale) }));
}

// ---------- customer returns (035) ----------
// Owners and managers, up to RETURN_DAYS after the sale, always from a receipt.
const returnsOf = (sale) => state.returns.filter((r) => r.sale_id == sale.id);
const mayReturn = () => state.role != "cashier" && !cashierUi() && canWrite();
// "A-0042", "a42", "#A-42" and "A 42" are the same receipt.
const receiptKey = (v) => {
  const s = String(v || "").toUpperCase().replace(/[#\s]/g, ""),
    m = /^([A-Z]*)-?0*(\d+)$/.exec(s);
  return m ? m[1] + "-" + +m[2] : s;
};
const left = (sale) => returnable({ sale_lines: state.saleLines, returns: state.returns }, sale);
// Why this receipt can't take a return, or "".
function cantReturn(sale) {
  if (sale.status == "void") return t("err.saleVoided");
  if (returnLate(sale)) return t("err.returnLate", { n: RETURN_DAYS });
  if (!left(sale).some((x) => x.left > 0)) return t("ret.allBack");
  return "";
}

/** ↩ Return: find the receipt by its number, then take the return. */
export async function returnFind() {
  let found = null;
  const f = await form(
    t("ret.title"),
    [{ k: "no", label: t("ret.receiptNo"), required: true, hint: t("ret.receiptHint", { n: RETURN_DAYS }) }],
    t("ret.find"),
    "",
    (v) => {
      const k = receiptKey(v.no),
        s = state.sales.find((x) => receiptKey(saleNo(x)) == k);
      if (!s) return t("ret.notFound", { n: String(v.no).trim() });
      const why = cantReturn(s);
      if (why) return why;
      found = s;
      return "";
    },
  );
  if (f && found) await returnIt(found.client_id);
}

/** The return itself: how many of each product come back, and whether they go back on the shelf. */
export async function returnIt(cid) {
  const sale = find(cid);
  if (!sale) return;
  const why = cantReturn(sale);
  if (why) return toast(why, true);
  const rows = left(sale).filter((x) => x.left > 0),
    qtyOf = (v, i) => Math.min(Math.max(+v["q" + i] || 0, 0), rows[i].left),
    fields = rows.flatMap((x, i) => [
      { k: "q" + i, label: x.name, type: "number", hint: t("ret.left", { n: num(x.left), sold: num(x.sold) }) },
      { k: "k" + i, label: t("ret.restock"), type: "checkbox", value: true },
    ]);
  fields.push(
    { k: "method", label: t("ret.method"), type: "select", value: sale.method, options: [["cash", t("pos.cash")], ["transfer", t("pos.transfer")]] },
    ...reasonFields("return"),
  );
  let refund = 0,
    units = 0,
    lastWhy = "";
  const f = await form(
    t("ret.titleN", { n: saleNo(sale) }),
    fields,
    t("ret.ok"),
    E(t("ret.note", { date: dt(sale.created_at), total: fmt(sale.total) })),
    async (v) => {
      const lines = rows
        .map((x, i) => ({ item_id: x.item_id, qty: +v["q" + i] || 0, restock: !!v["k" + i] }))
        .filter((l) => l.qty > 0);
      if (!lines.length) return t("err.returnNothing");
      const why = reasonOf(v);
      if (why.why) return why.why;
      units = lines.reduce((a, l) => a + l.qty, 0);
      refund = await store.returnSale(sale.id, { lines, method: v.method, reason: why });
      return "";
    },
    (fm) => {
      // Damaged or expired goods don't go back on sale: picking that reason
      // unticks "Back on the shelf" (once, so a box ticked again stays ticked).
      const why = fm.elements.reason.value;
      if (why != lastWhy) {
        const bad = (w) => w == "damaged" || w == "expired";
        if (bad(why) != bad(lastWhy)) rows.forEach((x, i) => (fm.elements["k" + i].checked = !bad(why)));
        lastWhy = why;
      }
      const v = Object.fromEntries(new FormData(fm));
      const sum = rows.reduce((a, x, i) => a + (qtyOf(v, i) ? refundOf(x, qtyOf(v, i)) : 0), 0);
      return sum ? t("ret.refundLive", { total: fmt(sum) }) : "";
    },
  );
  if (f) toast(tn("ret.done", units, { total: fmt(refund) }));
}

// ---------- drawing ----------

function cartHtml(need) {
  if (!st.cart.length) return `<p class="mut c pad">${t("pos.empty")}</p>`;
  return `<table class="cart">${st.cart
    .map((l) => {
      const it = item(l.id);
      if (!it) return "";
      const { price, ws } = priceLine(it, l),
        pack = packOf(l),
        cut = !l.pack && cutLot(it),
        expired = state.lots.find((x) => x.item_id == it.id && status(x.expiry) == "expired"),
        k = E(l.k),
        notes = [
          pack ? `<span class="tag">${E(pack.name)} × ${num(pack.size)}${it.unit ? " " + E(it.unit) : ""}</span>` : "",
          ws ? `<span class="tag in">${t("pos.wholesale")}</span>` : "",
          l.exp ? `<span class="tag warn">${t("pos.cutTag", { d: dateText(l.exp) })}</span>` : "",
          cutShort(l) ? `<span class="bad">${t("pos.cutOnly", { n: num(cutShort(l)) })}</span>` : "",
          // A batch of this product sells for less: one tap switches the line to it.
          cut
            ? `<button class="g" data-act="posCut" data-id="${k}">${
                l.exp ? t("pos.cutOff") : t("pos.cutOn", { p: fmt(cut.price), n: num(cut.qty) })
              }</button>`
            : "",
          (need.get(it.id) || 0) > sellable(it) ? `<span class="bad">${t("pos.onlyN", { n: num(sellable(it)) })}</span>` : "",
          price > 0 ? "" : `<span class="bad">${t("pos.noPrice")}</span>`,
          // 025: only expired units left for this line: blocked (or, when the
          // shop allows it, said plainly); else a reminder to write them off.
          needsExpired(it, need.get(it.id) || 0, st.cart)
            ? sellExpired()
              ? `<span class="warn">${t("pos.expiredSelling")}</span>`
              : `<span class="bad">${t(cashierUi() ? "pos.expiredBlockCs" : "pos.expiredBlock", { n: num(inDate(it)) })}</span>`
            : expired
              ? `<span class="warn">${t("pos.expiredStock", { d: dateText(expired.expiry) })}</span>`
              : "",
        ].join(" ");
      return `<tr><td class="nm"><b>${E(it.name)}</b><br><small class="mut">${E(it.sku)} · ${fmt(
        price,
      )}</small> ${notes}</td><td class="qty"><button class="g" data-act="posDec" data-id="${k}">−</button><input type="number" min="0" step="any" value="${l.qty}" data-input="pos" data-qty="${k}"><button class="g" data-act="posInc" data-id="${k}">＋</button></td><td class="lt">${fmt(
        price * l.qty,
      )}</td><td><button class="g" data-act="posDel" data-id="${k}" title="${E(t("tip.delete"))}">✕</button></td></tr>`;
    })
    .join("")}</table>`;
}

// Notes a cashier hands over: 5,000 up to 100,000 kip.
const NOTES = [10000, 20000, 50000, 100000];

function quickHtml(total) {
  const up = new Set([total]);
  for (const n of NOTES) if (total > 0) up.add(Math.ceil(total / n) * n);
  return [...up]
    .filter((v) => v > 0)
    .sort((a, b) => a - b)
    .slice(0, 4)
    .map((v) => `<button class="g" data-act="posQuick" data-v="${v}">${fmt(v)}</button>`)
    .join("");
}

const isToday = (iso) => new Date(iso).toDateString() == new Date().toDateString();

function salesHtml() {
  const today = state.sales.filter((x) => isToday(x.created_at)),
    ok = today.filter((x) => x.status != "void"),
    sum = (L) => L.reduce((a, x) => a + +x.total, 0),
    count = new Map();
  for (const l of state.saleLines) count.set(l.sale_id, (count.get(l.sale_id) || 0) + +l.qty);
  // money given back per sale (035), and today's; units sold and back, for ↩
  const back = new Map(),
    soldU = new Map(),
    backU = new Map();
  for (const l of state.saleLines) if (l.item_id) soldU.set(l.sale_id, (soldU.get(l.sale_id) || 0) + +l.qty);
  for (const r of state.returns) {
    back.set(r.sale_id, (back.get(r.sale_id) || 0) + +r.refund);
    backU.set(r.sale_id, (backU.get(r.sale_id) || 0) + +r.qty);
  }
  // counted once here, not per receipt (a busy till redraws this after every sale)
  const may = mayReturn(),
    canBack = (x) => may && x.status != "void" && !returnLate(x) && (backU.get(x.id) || 0) < (soldU.get(x.id) || 0);
  const refunds = state.returns.filter((r) => isToday(r.created_at)).reduce((a, r) => a + +r.refund, 0);
  return `<h3>${t("pos.today")}<small>${tn("pos.todaySum", ok.length, {
    total: fmt(sum(ok)),
    cash: fmt(sum(ok.filter((x) => x.method == "cash"))),
    transfer: fmt(sum(ok.filter((x) => x.method != "cash"))),
  })}${refunds ? ` · ${t("ret.today", { total: fmt(refunds) })}` : ""}</small></h3>${
    may ? `<p class="row"><button class="g" data-act="posReturnFind">↩ ${t("ret.btn")}</button></p>` : ""
  }${
    today.length
      ? `<table class="rt">${today
          .map(
            (x) =>
              `<tr class="${x.status == "void" ? "void" : ""}"><td data-l="${E(t("th.receipt"))}"><b>#${E(saleNo(x))}</b>${
                x.pending ? ` <span class="tag wait">${t("sync.tag")}</span>` : ""
              }</td><td data-l="${E(
                t("th.time"),
              )}">${fTime(x.created_at, false)}</td><td data-l="${E(t("th.qty"))}">${num(
                count.get(x.id) || 0,
              )}</td><td data-l="${E(t("th.total"))}">${fmt(x.total)}</td><td data-l="${E(t("th.method"))}">${t(
                x.status == "void" ? "pos.voidTag" : x.method == "cash" ? "pos.cash" : "pos.transfer",
              )}${back.get(x.id) ? ` <span class="tag warn">↩ −${fmt(back.get(x.id))}</span>` : ""}</td><td class="act"><button class="g" data-act="posReceipt" data-id="${E(x.client_id)}" title="${E(
                t("pos.receipt"),
              )}">🧾</button>${
                canBack(x)
                  ? ` <button class="g" data-act="posReturn" data-id="${E(x.client_id)}" title="${E(t("ret.btn"))}">↩</button>`
                  : ""
              }${
                isOwner() && !cashierUi() && x.status != "void" && !back.has(x.id)
                  ? ` <button class="g" data-act="posVoid" data-id="${E(x.client_id)}">${t("pos.void")}</button>`
                  : ""
              }</td></tr>`,
          )
          .join("")}</table>`
      : `<p class="mut mt">${t("pos.noSales")}</p>`
  }`;
}

// Quick add: the products sold most (units, over the sales on this device's
// copy, voided ones left out), up to 8. Counted again only when a sale, a void
// or a product comes or goes.
let fav = { key: "", ids: [] };
function favIds() {
  const voided = new Set(state.sales.filter((x) => x.status == "void").map((x) => x.id)),
    key = [state.saleLines.length, voided.size, state.items.length].join(":");
  if (fav.key != key) {
    const n = new Map(),
      have = new Set(state.items.map((i) => i.id));
    for (const l of state.saleLines) if (l.item_id && !voided.has(l.sale_id)) n.set(l.item_id, (n.get(l.item_id) || 0) + +l.qty);
    fav = {
      key,
      ids: [...n]
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id)
        .filter((id) => have.has(id))
        .slice(0, 8),
    };
  }
  return fav.ids;
}
function favHtml() {
  // a product deleted since the list was made (here or on another device) is left out
  const ids = favIds().filter((id) => item(id));
  if (!ids.length) return "";
  return `<div class="card"><h3>${t("pos.fav")}<small>${t("pos.favSub")}</small></h3><div class="fav">${ids
    .map((id) => {
      const it = item(id),
        q = +it.qty,
        name = `<b>${E(it.name)}</b>`;
      // No price yet: shown, but it can't be sold (the same rule as the cart).
      if (!(+it.price > 0)) return `<div class="fv off">${name}<span class="warn">${t("pos.noPriceYet")}</span><small>${t("pos.favSetPrice")}</small></div>`;
      const stock =
        q <= 0
          ? `<small class="bad">${t("pos.favOut")}</small>`
          : q <= Math.max(+it.min_qty || 0, 3)
            ? `<small class="warn">${t("pos.favLeft", { n: num(q) })}</small>`
            : `<small>${t("pos.inStock", { n: num(q) + (it.unit ? " " + E(it.unit) : "") })}</small>`;
      return `<button type="button" class="fv" data-act="posAdd" data-id="${E(it.id)}">${name}<span>${fmt(it.price)}</span>${stock}</button>`;
    })
    .join("")}</div></div>`;
}

// A quantity box showing something that isn't a quantity: the sale would go
// through with the old number, not the one on screen, so Charge waits.
const qtyBeingFixed = () => !!document.querySelector("#cart input.bad");

// ---------- the sale in progress survives a reload ----------
// A reload (an app update, a phone closing the browser) would otherwise lose
// the sale being rung up. Kept per shop on this device; a sale left for a day
// is not brought back. cid is kept too: a sale already sent before the reload
// keeps its id, so the server does not take it twice.
const cartKey = (shop) => "rapidewms.cart." + shop;
const DAY_MS = 864e5;
function save() {
  const shop = st.shop || state.shop?.id;
  if (!shop) return;
  try {
    if (!st.cart.length) localStorage.removeItem(cartKey(shop));
    else {
      const { cart, discount, method, paid, cid } = st;
      localStorage.setItem(cartKey(shop), JSON.stringify({ cart, discount, method, paid, cid, at: Date.now() }));
    }
  } catch {
    // storage blocked or full: the till still works, the sale just isn't kept
  }
}
function restore() {
  const shop = state.shop?.id;
  if (!shop || st.shop == shop) return;
  st.shop = shop;
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(cartKey(shop)) || "null");
  } catch {}
  if (!saved || !(Date.now() - saved.at < DAY_MS) || !Array.isArray(saved.cart)) return;
  // A product or pack deleted since then can't be sold.
  const cart = saved.cart.filter((l) => item(l.id) && (!l.pack || state.packs.some((p) => p.id == l.pack)));
  if (!cart.length || st.cart.length) return;
  Object.assign(st, {
    cart,
    discount: saved.discount ?? "",
    method: saved.method == "transfer" ? "transfer" : "cash",
    paid: saved.paid ?? "",
    cid: cart.length == saved.cart.length ? saved.cid || null : null,
  });
  toast(t("pos.restored"));
}

/** Redraw the parts that change, never the fields being typed in. */
export function refresh() {
  save();
  if (!$("#pos")) return;
  const tt = totals(),
    focus = document.activeElement;
  // Not while a qty is being typed: redrawing would drop the cursor.
  if (!($("#cart").contains(focus) && focus.tagName == "INPUT")) $("#cart").innerHTML = cartHtml(tt.need);
  $("#psub").textContent = fmt(tt.sub);
  $("#ptot").textContent = fmt(tt.total);
  const rate = +state.settings.vat_rate || 0;
  if ($("#pvat")) $("#pvat").textContent = rate ? t("pos.vatIn", { r: rate, v: fmt(vatOf(tt.total, rate)) }) : "";
  $("#pchg").textContent = tt.change >= 0 ? fmt(tt.change) : "−" + fmt(-tt.change);
  $("#pchg").className = "n " + (tt.change >= 0 ? "in" : "bad");
  $("#pcashbox").hidden = st.method != "cash";
  const qb = $("#pqrbox"),
    qrHtml = st.cart.length ? qrBoxHtml(tt.total) : "";
  if (qb && qb.dataset.html != qrHtml) {
    qb.innerHTML = qrHtml;
    qb.dataset.html = qrHtml;
  }
  $("#pquick").innerHTML = quickHtml(tt.total);
  // The tiles show stock left, which a sale changes; redrawn only when it did.
  const fb = $("#pfav"),
    favNow = favHtml();
  if (fb && fb.dataset.html != favNow) {
    fb.innerHTML = favNow;
    fb.dataset.html = favNow;
  }
  document.querySelectorAll("[data-act=posMethod]").forEach((b) => b.classList.toggle("on", b.dataset.m == st.method));
  $("#ptill").hidden = !noTill();
  $("#ptill").textContent = noTill() ? tillProblem() : "";
  const db = $("#pdiscbad");
  if (db) {
    db.hidden = !tt.discBad;
    db.textContent = tt.discBad ? t("pos.discBad", { sub: fmt(tt.sub) }) : "";
  }
  // The amount on the button too: on a phone it is the bar pinned above the tabs.
  $("#pcharge").textContent = st.cart.length && tt.total > 0 ? t("pos.chargeAmt", { total: fmt(tt.total) }) : t("pos.charge");
  $("#pcharge").disabled =
    noTill() ||
    !st.cart.length ||
    tt.problems > 0 ||
    qtyBeingFixed() ||
    (st.method == "cash" && tt.paid < tt.total);
  $("#pcount").textContent = st.cart.length ? t("pos.lines", { n: [...tt.need.values()].reduce((a, n) => a + n, 0) }) : "";
  $("#psales").innerHTML = salesHtml();
  // The search results show stock left: after a sale it has changed.
  suggest();
}

export default function pos() {
  restore();
  queueMicrotask(() => {
    refresh();
    suggest();
  });
  // Left: search and Quick add. Right: the sale itself, its totals and payment.
  return `<div id="pos" class="pos"><div><div class="card"><div class="tools"><input id="pq" data-input="pos" autocomplete="off" placeholder="${E(
    t("pos.search"),
  )}" value="${E(st.q)}"><button class="g" data-act="posCam">${t("pos.cam")}</button></div><div id="psug" class="sug"></div><div id="rd"></div></div><div id="pfav"></div></div><div class="paycol"><div class="card pay"><h3>${t(
    "pos.cart",
  )}<small id="pcount"></small><button type="button" class="clr" data-act="posClear">${t("pos.clear")}</button></h3><div id="cart"></div><div class="sums"><div class="sh">${t(
    "pos.subtotal",
  )}<b id="psub"></b></div><label>${t("pos.discount")}<input id="pdisc" type="number" min="0" step="1" data-input="pos" value="${E(
    st.discount,
  )}" placeholder="0"></label><small class="bad" id="pdiscbad" hidden></small><small class="mut" id="pvat"></small></div><div class="totl"><span>${t(
    "pos.total",
  )}</span><b class="n big" id="ptot"></b></div><div class="row seg"><button class="g" data-act="posMethod" data-m="cash">${t(
    "pos.cash",
  )}</button><button class="g" data-act="posMethod" data-m="transfer">${t(
    "pos.transfer",
  )}</button></div><div id="pqrbox"></div><div id="pcashbox"><label class="mt">${t(
    "pos.received",
  )}<input id="ppaid" type="number" min="0" step="any" data-input="pos" value="${E(
    st.paid,
  )}" placeholder="0"></label><div class="row quick" id="pquick"></div><div class="chgl"><span class="sh">${t(
    "pos.change",
  )}</span><b class="n" id="pchg"></b></div></div><p class="plan expired mt" id="ptill" hidden></p><div class="chgbar"><button class="b charge" id="pcharge" data-act="posCharge">${t(
    "pos.charge",
  )}</button></div></div></div><div class="card ts wide" id="psales"></div></div>`;
}
