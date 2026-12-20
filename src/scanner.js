import { $, E, num, toast, form, dateText, expiryNote, checkExpiry, batchField, reasonFields, reasonOf, dt } from "./lib/util.js";
import { t, errText } from "./i18n/index.js";
import * as store from "./data/store.js";
import { state, cashierUi } from "./data/store.js";
import * as camera from "./lib/camera.js";
import { lookupCode, parseTyped, status } from "./lib/expiry.js";
import * as count from "./lib/count.js";
import { pinField, pinCheck } from "./pinask.js";
import { heldIn, unplaced } from "./data/apply.js";

let expFor = null; // the product the date in the scanner's expiry box was entered for

/** The shop checks deliveries before they go into stock (036): goods scanned
 * in wait on a list, and anyone in the shop (cashiers too) may scan them in. */
export const checkOn = () => !!state.settings?.check_deliveries;

/** An owner or manager checks a delivery on the list: how many are good
 * (those go into stock), and why the rest were turned away. */
export async function approveIt(cid) {
  const w = state.waiting.find((x) => x.client_id == cid && x.status == "waiting");
  if (!w) return;
  const it = state.items.find((i) => i.id == w.item_id),
    qty = +w.qty;
  let good = qty;
  const f = await form(
    t("dlv.approveTitle", { name: it?.name || "?" }),
    [{ k: "good", label: t("dlv.good"), type: "number", value: qty, hint: t("dlv.goodHint", { n: num(qty) }) }, ...reasonFields("check"), ...pinField("approve")],
    t("dlv.approve"),
    E(
      t("dlv.approveNote", {
        n: num(qty),
        date: dt(w.created_at),
        party: w.party || "—",
      }),
    ),
    async (v) => {
      good = +v.good;
      if (String(v.good).trim() === "" || !(good >= 0 && good <= qty)) return t("err.deliveryGood", { n: num(qty) });
      let r = null;
      if (good < qty) {
        const why = reasonOf(v);
        if (why.why) return why.why;
        r = why;
      }
      // the manager PIN (039): a shortage, or worth the shop's amount or more
      const no = await pinCheck(v, "approve", { short: good < qty, value: good * (+w.unit_cost || +it?.cost || 0) });
      if (no) return no;
      await store.approveDelivery(cid, good, r);
      return "";
    },
    (fm) => {
      const g = +fm.elements.good.value;
      return fm.elements.good.value !== "" && g >= 0 && g < qty ? t("dlv.rejectLive", { n: num(qty - g) }) : "";
    },
  );
  if (f) toast(t("dlv.done", { n: num(good), bad: num(qty - good), name: it?.name || "" }));
}

export const active = camera.active;

/**
 * Camera on or off in the #rd box of the current screen. `handler` gets each
 * code. `opts.single` reads one aimed code at a time (the till); see camera.js.
 */
export async function cam(on, handler = onScan, opts = {}) {
  await camera.stop();
  if (!on) return;
  const host = $("#rd");
  if (!host) return;
  try {
    // The Scanner screen beeps in onScan, for the camera and a USB scanner alike.
    await camera.start(host, handler, handler == onScan ? { ...opts, quiet: true } : opts);
  } catch {
    host.innerHTML = "";
    toast(t("scan.blocked"), true);
  }
}

const log = (h) => $("#res")?.insertAdjacentHTML("afterbegin", `<p style="margin-bottom:8px">${h}</p>`);

// The soonest date on the shelf for a product, for look-ups and results.
export function nextExpiry(itemId) {
  return state.lots.find((l) => l.item_id == itemId)?.expiry || null;
}
const expTag = (iso) =>
  iso ? ` · <span class="${status(iso) == "ok" ? "mut" : "warn"}">${t("exp.short")} ${dateText(iso)}${expiryNote(iso)}</span>` : "";

// "31/12/2027" — the form an expiry box shows a date in, and reads back.
export const typedDate = (iso) => (iso ? iso.split("-").reverse().join("/") : "");

/** Ask for the expiry date and batch no. of stock being received.
 * { expiry, batch }, or null = don't receive. */
export async function askReceive(it, date = "", batch = "") {
  const f = await form(
    t("scan.expTitle", { name: it.name }),
    [
      {
        k: "expiry",
        type: "expiry",
        label: t("f.expiry"),
        value: date,
        tools: [{ act: "readDate", label: t("btn.readDate") }],
        hint: t("scan.expHint"),
      },
      { ...batchField(), value: batch },
    ],
    t("scan.expOk"),
  );
  return f ? { expiry: f.expiry || null, batch: f.batch?.trim() || "" } : null;
}

/** What a new product made from the scanner starts with: in Receive mode, the
 * date printed in the code, else the boxes when they were typed for the next
 * product (not left over from another one). Look up / Remove: nothing. */
export function receiveStart(printed = "") {
  if ($("#mode")?.value != "in") return null;
  const fresh = !expFor;
  return {
    expiry: typedDate(printed) || (fresh ? $("#sexp")?.value || "" : ""),
    batch: fresh ? $("#sbatch")?.value.trim() || "" : "",
  };
}

/** The scan log's batch button: "Batch L100 ✎", or "Add batch no." */
export const batchLabel = (b) => (b ? `${t("exp.batchShort")} ${b} ✎` : t("exp.addBatch"));

// "QR" or "Barcode EAN-13" in front of a result, when the camera read it.
const kindTag = (format) =>
  format ? `<span class="tag">${camera.isQr(format) ? t("scan.qr") : t("scan.barcode", { f: camera.formatName(format) })}</span> ` : "";

// Scans are handled one at a time, in the order they were read. The camera can
// read several codes in one frame, and receiving a consumable stops to ask for
// its expiry date; codes read meanwhile used to be dropped without a word
// (3 cans scanned, 1 received). Now they wait here until the dialog closes.
let queue = Promise.resolve(),
  pending = 0; // scans read but not yet handled, including the one in progress
const dialogClosed = () =>
  new Promise((res) => {
    const d = $("#dlg");
    if (!d?.open) return res();
    d.addEventListener("close", () => setTimeout(res), { once: true });
  });

//
// Every scan counts, also the same code twice in a row: a USB scanner reads
// one box per press, so 5 boxes of one product are 5 scans. The camera itself
// reports a code again only after it has left view (camera.js), so a box held
// in front of it still counts once.
export function onScan(c, format) {
  c = String(c).trim();
  if (!c) return queue;
  camera.feedback();
  // Say so when a code has to wait behind another one or behind an open
  // dialog, so nobody scans it a second time.
  if (pending || $("#dlg").open) log(`<span class="mut">${t("scan.waiting", { code: `<b>${E(c)}</b>` })}</span>`);
  pending++;
  queue = queue
    .then(async () => {
      // Wait until no dialog is open, including one opened by the previous scan.
      while ($("#dlg").open) await dialogClosed();
      await handle(c, format);
    })
    // Writes report their own errors; anything else is shown, not lost.
    .catch((e) => log(`<span class="warn">${E(errText(e))}</span>`))
    .finally(() => pending--);
  return queue;
}

// ---------- boxes ----------
//
// Stock is counted in single units; a box is a pack of its product (packs).
// A box's own barcode always means the box. The single item's barcode is
// ambiguous when one of its boxes has no barcode or carries the same one, so
// the scanner asks once per product, "single or which box?", and keeps the
// answer for the rest of the delivery. #su can also say "always singles" or
// "always boxes".
let chosen = new Map(); // product id -> pack id, or "" for single units
// unit: "auto" | "unit" | "box"; party: the supplier or customer typed for
// this delivery (031); mode: receive, ship out, count or look up; review: the
// stock count's review table is open; place: the id of the place (032) stock
// goes into or comes from, "" for none. Kept here so a redraw of the screen
// keeps them. counted() redraws the count list after a scan (set by main.js).
export const scanUi = { unit: "auto", party: "", place: "", mode: "in", review: false, counted: () => {} };
/** An active place by its code, whatever the case (032). */
export const placeByCode = (code) => {
  const c = String(code || "").trim().toLowerCase();
  return (c && state.locations.find((l) => !l.retired_at && l.code.trim().toLowerCase() == c)) || null;
};
/** The Place box shows once a shop has a place besides its first site. */
export const usesPlaces = () => state.locations.filter((l) => !l.retired_at).length > 1;
// The count functions take the place being counted: the Scanner screen's
// (scanUi.place) unless worker mode passes its own.
/** The place being counted (033), or null for the whole shop. */
export const countPlace = (at = scanUi.place) => (usesPlaces() && state.locations.find((l) => l.id == at && !l.retired_at)) || null;
/** The count list's key: the shop's, or one place's (lib/count.js). */
export const countKey = (at = scanUi.place) => state.shop.id + (countPlace(at) ? ":" + countPlace(at).id : "");
/** What the app has of a product where it is being counted. */
export const countSys = (at = scanUi.place) => {
  const p = countPlace(at);
  return p ? (it) => heldIn(state.places, it, p.id) : undefined;
};
/**
 * Apply the count on show (the whole shop, or one place): each difference
 * becomes one stock change, reason "Count correction", through the offline
 * queue like any other. A line is taken off the list as soon as its change is
 * made, so a failure halfway keeps only the rest. One shelf (033): extra found
 * comes from Not placed first (a move), the rest is new stock into the shelf;
 * less found is a loss from the shelf. Returns how many products changed.
 */
export async function applyCount(at = scanUi.place) {
  const shop = countKey(at),
    place = countPlace(at)?.id || null,
    rows = count.diffs(count.load(shop), state.items, countSys(at));
  let done = 0;
  for (const r of rows) {
    if (r.diff) {
      const fix = place ? count.shelfFix(r.diff, unplaced(state.places, state.items.find((i) => i.id == r.item.id) || r.item)) : { move: 0, adjust: r.diff };
      if (fix.move) await store.moveStock(r.item.id, null, place, fix.move);
      if (fix.adjust) await store.adjust(r.item.id, fix.adjust, "count", null, { code: "count" }, null, "", place);
      done++;
    }
    count.save(shop, count.remove(count.load(shop), r.item.id));
  }
  count.save(shop, []);
  return done;
}
/** The active places as select options: [[id, "A-01 · Front shelf"]], by code. */
export const placeOptions = () =>
  state.locations
    .filter((l) => !l.retired_at)
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((l) => [l.id, l.code + (l.name ? " · " + l.name : "")]);
// "A-01-03: 40 · B-02: 6": where a product's stock is.
const whereIs = (itemId) =>
  state.places
    .filter((p) => p.item_id == itemId)
    .map((p) => `${E(state.locations.find((l) => l.id == p.location_id)?.code || "?")}: ${num(+p.qty)}`)
    .join(" · ");
export function unitModeChanged() {
  scanUi.unit = $("#su")?.value || "auto";
  chosen = new Map();
}

const packsOf = (it) => state.packs.filter((p) => p.item_id == it.id);
const packLabel = (p) => `${p.name} × ${p.size == null ? "?" : +p.size}`;

/** The pack this scan counts in: a pack, null for single units, undefined when
 * the person cancelled. every: ask on each scan of the product's own barcode
 * (stock count: one shelf holds loose units, packs and boxes of a product),
 * with the last answer picked; otherwise ask once per product. */
async function pickPack(it, pack, code, every = false) {
  if (pack) return pack;
  const packs = packsOf(it),
    how = scanUi.unit;
  if (!packs.length || how == "unit") return null;
  if (how == "auto") {
    const unitCode = String(it.barcode || "").trim(),
      unclear = packs.some((p) => !p.barcode || String(p.barcode).trim() == unitCode || String(p.barcode).trim() == code);
    if (!unclear && !every) return null;
  } else if (packs.length == 1) return packs[0];
  if (chosen.has(it.id) && !every) return packs.find((p) => p.id == chosen.get(it.id)) || null;
  const f = await form(
    t("scan.whichTitle", { name: it.name }),
    [
      {
        k: "pack",
        label: t(every ? "scan.whichCount" : "scan.whichLabel"),
        type: "select",
        // The last answer for this product, when it is still one of the choices.
        value: chosen.has(it.id) && (how != "box" || chosen.get(it.id)) ? chosen.get(it.id) : how == "box" ? packs[0].id : "",
        options: [
          ...(how == "box" ? [] : [["", t("scan.single", { unit: it.unit || t("f.unitWord") })]]),
          ...packs.map((p) => [p.id, packLabel(p)]),
        ],
        hint: t(every ? "scan.whichCountHint" : "scan.whichHint"),
      },
    ],
    t("btn.next"),
  );
  if (!f) return undefined;
  chosen.set(it.id, f.pack);
  return packs.find((p) => p.id == f.pack) || null;
}

async function handle(c, format) {
  const { item: it, pack: scannedPack, code, expiry: printed } = lookupCode(state.items, c, state.packs),
    // A cashier only looks up, whatever the page says, or scans goods onto
    // the list to be checked when the shop checks deliveries (036).
    m = cashierUi() ? (checkOn() && $("#mode")?.value == "in" ? "in" : "look") : $("#mode").value,
    n = Math.max(1, +$("#sq").value || 1);
  // A QR that is no product is usually a link or a payment slip: show it, don't offer to add it.
  if (!it && camera.isQr(format))
    return log(`${kindTag(format)}<span class="mut">${t("scan.qrText", { text: `<b>${E(c.slice(0, 120))}</b>` })}</span>`);
  // A shelf spot's or site's own code (032): the place for the next scans, or
  // what it holds when looking up. A product with that code wins.
  const place = !it && !cashierUi() && placeByCode(code);
  if (place && m == "look") {
    const here = state.places
      .filter((p) => p.location_id == place.id)
      .map((p) => `${E(state.items.find((i) => i.id == p.item_id)?.name || "?")} <b>${num(+p.qty)}</b>`)
      .join(" · ");
    return log(`${kindTag(format)}<span class="tag">${E(place.code)}</span> ${here || `<span class="mut">${t("scan.placeEmpty")}</span>`}`);
  }
  if (place && (m == "in" || m == "out" || m == "count")) {
    scanUi.place = place.id;
    if ($("#splace")) $("#splace").value = place.code;
    if (m == "count") {
      scanUi.review = false;
      scanUi.counted();
    }
    return log(`${kindTag(format)}<span class="tag">${E(place.code)}</span> ${t("scan.placeSet")}`);
  }
  // An unknown code is often a carton of something already here: offer to link
  // it as that product's box rather than make a second product of it.
  if (!it)
    return log(
      `${kindTag(format)}<span class="warn">${t("scan.unknown", { code: `<b>${E(code)}</b>` })}</span>${cashierUi() ? "" : ` <button class="g" data-act="linkBox" data-code="${E(code)}" data-scan="${E(c)}">${t("scan.linkBox")}</button> <button class="g" data-act="addItem" data-code="${E(code)}" data-exp="${E(printed || "")}">${t("scan.addNew")}</button>`}`,
    );
  if (m == "look")
    return log(
      kindTag(format) +
      (scannedPack ? `<span class="tag">${E(packLabel(scannedPack))}</span> ` : "") +
      t("scan.inStock", { name: E(it.name), sku: E(it.sku), qty: `<b>${+it.qty}</b>` }) +
        expTag(printed || nextExpiry(it.id)) +
        (whereIs(it.id) ? ` <span class="mut">· ${whereIs(it.id)}</span>` : ""),
    );
  // "Count boxes" for a product with no box yet: offer to add one.
  if (!scannedPack && scanUi.unit == "box" && !packsOf(it).length)
    return log(
      `<span class="warn">${t("scan.noBox", { name: E(it.name) })}</span> <button class="g" data-act="linkBox" data-item="${E(it.id)}" data-code="${E(code == it.barcode || code.toLowerCase() == it.sku.toLowerCase() ? "" : code)}" data-scan="${E(c)}">${t("scan.linkBox")}</button>`,
    );
  const pack = await pickPack(it, scannedPack, code, m == "count");
  if (pack === undefined) return log(`<span class="mut">${t("scan.cancelled", { sku: E(it.sku) })}</span>`);
  const packTag = pack ? `<span class="tag">${E(packLabel(pack))}</span> ` : "";
  if (pack && pack.size == null && (m == "out" || m == "count"))
    return log(`${packTag}<span class="warn">${E(it.sku)}: ${t("err.packNotCounted")}</span>`);
  // Stock count: only the list on this device changes; the stock changes when
  // the count is applied. What the app has is not shown (a blind count).
  if (m == "count") {
    const q = n * (pack ? +pack.size : 1),
      shop = countKey(),
      lines = count.add(count.load(shop), it.id, q);
    count.save(shop, lines);
    scanUi.review = false;
    scanUi.counted();
    return log(
      `${kindTag(format)}${packTag}<span class="in">${t("cnt.scanned", {
        name: E(it.name),
        sku: E(it.sku),
        q,
        n: `<b>${lines.find((l) => l.id == it.id).n}</b>`,
      })}</span>`,
    );
  }

  let expiry = null,
    batch = "";
  if (m == "in") {
    const box = $("#sexp"),
      bbox = $("#sbatch");
    // The batch box, like the date box, was filled for one product; so was the cost.
    if (bbox && expFor && expFor != it.id) bbox.value = "";
    if ($("#scost") && expFor && expFor != it.id) $("#scost").value = "";
    // A GS1 barcode carries its own date. Otherwise use the box, asking when a
    // consumable arrives without one, or when the box was filled for another product.
    expiry = printed || parseTyped(box?.value) || null;
    // A non-consumable is never asked, but doesn't take a date meant for another product either.
    if (!printed && it.kind != "consumable" && expFor && expFor != it.id) expiry = null;
    if (!printed && it.kind == "consumable" && (!expiry || (expFor && expFor != it.id))) {
      const asked = await askReceive(it, box?.value || "", bbox?.value.trim() || "");
      if (asked === null) return log(`<span class="mut">${t("scan.cancelled", { sku: E(it.sku) })}</span>`);
      expiry = asked.expiry;
      if (box) {
        box.value = typedDate(expiry);
        checkExpiry(box);
      }
      // Kept in the box for the next scans of this product, like the date.
      if (bbox) bbox.value = asked.batch;
    }
    expFor = it.id;
    // With or without a date (undated stock keeps its number on the product).
    // Boxes still waiting for their count add no stock, so no number either.
    batch = pack && pack.size == null ? "" : bbox?.value.trim() || "";
  }
  try {
    // Boxes received go through receivePack, which remembers the delivery; a
    // box with no count yet waits there and adds nothing to stock.
    // A cost in baht, dollars or yuan goes with its rate (027).
    const cur = $("#scur")?.value || "LAK",
      cost =
        m != "in" || !$("#scost")?.value
          ? null
          : cur == "LAK"
            ? $("#scost").value
            : { currency: cur, amount: $("#scost").value, rate: $("#srate")?.value };
    // Who the goods came from or went to, kept for the next scans (031).
    const party = $("#sparty")?.value.trim() || "",
      // The place it goes into or comes from (032), kept for the next scans.
      loc = usesPlaces() ? scanUi.place || null : null;
    // Checked first (036): onto the list, not into stock. Boxes with no
    // count yet still go through receivePack, which adds no stock anyway.
    if (m == "in" && checkOn() && !(pack && pack.size == null)) {
      const q = n * (pack ? +pack.size : 1);
      await store.holdDelivery(it.id, q, expiry, batch, cost, party, loc);
      return log(
        `${kindTag(format)}${packTag}<span class="warn">${t("dlv.held", { name: E(it.name), sku: E(it.sku), q })}</span>${expTag(expiry)}${batch ? ` <span class="tag">${E(batch)}</span>` : ""}`,
      );
    }
    if (pack && m == "in") await store.receivePack(pack.id, n, expiry, cost, party, loc);
    else await store.adjust(it.id, (m == "in" ? 1 : -1) * n * (pack ? +pack.size : 1), "scan", expiry, null, cost, party, loc);
    if (batch) await store.setLotBatch(it.id, expiry, batch);
    const now = state.items.find((i) => i.id == it.id);
    if (pack && pack.size == null)
      return log(
        `${kindTag(format)}${packTag}<span class="warn">${t("scan.boxWaiting", { n, pack: E(pack.name), name: E(it.name) })}</span>${expTag(expiry)}`,
      );
    const q = n * (pack ? +pack.size : 1);
    log(
      `${kindTag(format)}${packTag}<span class="${m}">${t("scan.ok", {
        name: E(it.name),
        sku: E(it.sku),
        sign: m == "in" ? "+" : "−",
        q,
        qty: `<b>${+now.qty}</b>`,
      })}</span>${loc ? ` <span class="tag">${E(state.locations.find((l) => l.id == loc)?.code || "")}</span>` : ""}${expTag(expiry)}${
        m == "in" ? ` ${batchBtn(it.id, expiry, batch)}` : ""
      }`,
    );
  } catch (e) {
    log(`<span class="warn">${E(it.sku)}: ${E(errText(e))}</span>`);
  }
}

// Received stock with a date: a button to add or correct its batch no. later,
// for scans that went through without the dialog (box filled, GS1 date).
function batchBtn(itemId, expiry, batch = "") {
  const item = `data-act="lotBatch" data-item="${E(itemId)}"`;
  if (expiry) {
    const lot = state.lots.find((l) => l.item_id == itemId && l.expiry == expiry);
    return lot ? `<button class="g" ${item} data-exp="${E(expiry)}">${E(batchLabel(lot.batch || ""))}</button>` : "";
  }
  // No date (019): this delivery became the product's newest no-date batch if
  // it had a number; otherwise the button gives it one.
  return batch
    ? `<button class="g" ${item} data-latest="1">${E(batchLabel(batch))}</button>`
    : `<button class="g" ${item} data-new="1">${E(batchLabel(""))}</button>`;
}

// A date typed into the scanner's box by hand applies to the next product scanned.
export const dateTyped = () => (expFor = null);
