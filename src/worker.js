// Worker mode's actions: what a scan, a tap or Confirm does in each job.
// Every stock change goes through the store's usual functions (receiveLine,
// moveStock, adjust), so the database checks it and it queues offline.
import { $, num, toast } from "./lib/util.js";
import { t, tn } from "./i18n/index.js";
import * as store from "./data/store.js";
import { state, canWrite, isOwner } from "./data/store.js";
import { lookupCode } from "./lib/expiry.js";
import { feedback } from "./lib/camera.js";
import * as count from "./lib/count.js";
import * as scanner from "./scanner.js";
import { unplaced } from "./data/apply.js";
import { openLines, pickList, r3 } from "./lib/work.js";
import { makeWedge } from "./lib/wedge.js";
import { workUi, liveOrder } from "./views/work.js";

let redraw = () => {};
/** main.js passes how to redraw the screen. */
export const setRedraw = (fn) => (redraw = fn);

const itemOf = (id) => state.items.find((i) => i.id == id);
const codeOf = (id) => state.locations.find((l) => l.id == id)?.code || "";
// What is left Not placed of a product, as the amount box shows it.
const loose = (it) => r3(unplaced(state.places, it));

// Tell the worker, by sound and on screen; then redraw.
function say(bad, text) {
  feedback(bad ? "bad" : "ok");
  workUi.msg = { bad, text };
  redraw();
  const live = $("#wlive");
  if (live) live.textContent = text;
}

/** Start a job (or go back to the list), keeping nothing from the last one.
 * Also when the shop changes, the person signs out or leaves worker mode. */
export function reset(job = null) {
  Object.assign(workUi, {
    job,
    order: null,
    line: null,
    item: null,
    stop: null,
    qty: "",
    expiry: "",
    batch: "",
    place: "",
    shelfOk: false,
    skipped: [],
    counting: false,
    review: false,
    msg: null,
    busy: false,
  });
}

// The pick stop being worked on, or null. A stop that changed under the
// worker (another device picked it) starts over: its shelf is scanned again.
function stop() {
  const o = liveOrder(state, workUi.order),
    st = o ? pickList(state, o).find((x) => !workUi.skipped.includes(x.key)) || null : null;
  if (st?.key != workUi.stop) Object.assign(workUi, { stop: st?.key ?? null, shelfOk: false, item: null });
  return st;
}

// Counting: the whole shop ("") or one shelf. The count's place is the
// worker's own (workUi.place), never the Scanner screen's.
function countAt(id) {
  Object.assign(workUi, { place: id, counting: true, review: false });
}
const countKey = () => scanner.countKey(workUi.place);

/** A scanned (or typed) code, sent to the job on show. */
export function scan(raw) {
  const { item: it, pack, code } = lookupCode(state.items, raw, state.packs),
    place = !it && scanner.placeByCode(code),
    u = workUi;
  if (!code) return;
  if (u.busy) return say(true, t("wk.busy"));
  if (!it && !place) return say(true, t("wk.unknown", { code }));
  // On the list of jobs: just say what it is.
  if (!u.job)
    return it ? say(false, t("wk.lookup", { name: it.name, n: num(+it.qty) })) : say(false, t("wk.shelfSet", { code: place.code }));
  if (u.job == "recv") {
    const o = liveOrder(state, u.order);
    if (!o) return say(true, t("wk.pickOrderFirst"));
    if (place) {
      u.place = place.id;
      return say(false, t("wk.shelfSet", { code: place.code }));
    }
    const l = openLines(state, o).find((x) => x.item.id == it.id);
    if (!l) return say(true, t("wk.notOnOrder", { name: it.name }));
    if (u.line != l.line.id) Object.assign(u, { line: l.line.id, qty: String(l.left), expiry: "", batch: "" });
    return say(false, it.name);
  }
  if (u.job == "put") {
    if (place) {
      if (!itemOf(u.item)) return say(true, t("wk.productFirst"));
      u.place = place.id;
      return say(false, t("wk.shelfSet", { code: place.code }));
    }
    const n = loose(it);
    if (n <= 0) return say(true, t("wk.nothingToPut", { name: it.name }));
    Object.assign(u, { item: it.id, qty: String(n), place: "" });
    return say(false, it.name);
  }
  if (u.job == "pick") {
    const st = stop();
    if (!st) return say(true, t("wk.pickOrderFirst"));
    if (place) {
      if (!st.place) return say(true, t("wk.notThisShelf", { code: place.code, want: t("loc.unplaced") }));
      if (place.id != st.place) return say(true, t("wk.notThisShelf", { code: place.code, want: st.code }));
      u.shelfOk = true;
      return say(false, t("wk.shelfOk", { code: place.code }));
    }
    if (st.place && !u.shelfOk) return say(true, t("wk.shelfFirst", { code: st.code }));
    if (it.id != st.item) return say(true, t("wk.wrongProduct", { name: it.name, want: itemOf(st.item)?.name || "" }));
    if (u.item != it.id) Object.assign(u, { item: it.id, qty: String(st.qty) });
    return say(false, it.name);
  }
  // count
  if (place) {
    // A shop whose only place is its site counts the whole shop.
    const at = scanner.countPlace(place.id)?.id || "";
    if (u.counting && at != u.place && count.load(countKey()).length) return say(true, t("wk.finishCount"));
    countAt(at);
    return say(false, t("wk.countingAt", { where: at ? place.code : t("wk.wholeShop") }));
  }
  if (!u.counting) {
    if (scanner.usesPlaces()) return say(true, t("wk.shelfOrShop"));
    countAt("");
  }
  if (pack && pack.size == null) return say(true, t("err.packNotCounted"));
  const key = countKey(),
    lines = count.add(count.load(key), it.id, pack ? +pack.size : 1);
  count.save(key, lines);
  u.review = false;
  return say(false, t("wk.counted", { name: it.name, n: num(lines.find((l) => l.id == it.id).n) }));
}

const needWrite = () => canWrite() || (toast(t("err.readonly"), true), false);
// Confirm and Apply save once: another tap (on a button redrawn by an update
// meanwhile) or a scan waits until the save is done.
async function saving(fn) {
  if (workUi.busy || !needWrite()) return;
  workUi.busy = true;
  try {
    await fn();
  } finally {
    workUi.busy = false;
    redraw();
  }
}
const amount = () => {
  const q = +String(workUi.qty).replace(",", ".");
  return Number.isFinite(q) && q > 0 ? q : 0;
};
// The owner receives at the cost agreed on the order, as on the Orders screen;
// a manager's cost is never sent (the database keeps costs the owner's).
const lineCost = (l) =>
  !isOwner() || l?.unit_cost == null
    ? null
    : l.cost_currency && l.cost_currency != "LAK"
      ? { currency: l.cost_currency, amount: l.cost_orig, rate: l.cost_rate }
      : l.unit_cost;

/** The worker's buttons (data-act), added to main.js's list. */
export const acts = {
  workJob(el) {
    reset(el.dataset.job);
    // A shop with no shelves counts the whole shop straight away.
    if (el.dataset.job == "count" && !scanner.usesPlaces()) countAt("");
    redraw();
  },
  workOrder(el) {
    reset(el.dataset.job);
    workUi.order = el.dataset.id;
    redraw();
  },
  workBack() {
    const u = workUi;
    if (u.busy) return;
    u.msg = null;
    if (u.job == "recv" && u.line) u.line = null;
    else if (u.job == "recv" && u.order) u.order = null;
    else if (u.job == "put" && u.item) Object.assign(u, { item: null, place: "" });
    else if (u.job == "pick" && u.order) Object.assign(u, { order: null, item: null, stop: null, shelfOk: false, skipped: [] });
    else if (u.job == "count" && u.review) u.review = false;
    else if (u.job == "count" && u.counting && scanner.usesPlaces()) u.counting = false;
    else reset();
    redraw();
  },
  workMsg() {
    workUi.msg = null;
    redraw();
  },
  workLine(el) {
    const o = liveOrder(state, workUi.order),
      l = o && openLines(state, o).find((x) => x.line.id == el.dataset.id);
    if (!l) return;
    Object.assign(workUi, { line: l.line.id, qty: String(l.left), expiry: "", batch: "", msg: null });
    redraw();
  },
  workItem(el) {
    const it = itemOf(el.dataset.id);
    if (!it) return;
    Object.assign(workUi, { item: it.id, qty: String(loose(it)), place: "", msg: null });
    redraw();
  },
  workPlaceSet(el) {
    workUi.place = el.dataset.id;
    redraw();
  },
  workStep(el) {
    workUi.qty = String(Math.max(0, r3(amount() + +el.dataset.d)));
    const box = $("[data-input=workQty]");
    if (box) box.value = workUi.qty;
  },
  workSkip(el) {
    Object.assign(workUi, { item: null, shelfOk: false, msg: null });
    workUi.skipped.push(el.dataset.key);
    redraw();
  },
  workRestart() {
    Object.assign(workUi, { skipped: [], item: null, shelfOk: false, msg: null });
    redraw();
  },
  workCountAt(el) {
    countAt(el.dataset.id || "");
    workUi.msg = null;
    redraw();
  },
  workCnt(el) {
    if (workUi.busy) return;
    const key = countKey(),
      lines = count.load(key),
      n = r3((lines.find((l) => l.id == el.dataset.id)?.n || 0) + +el.dataset.d);
    count.save(key, n > 0 ? count.set(lines, el.dataset.id, n) : count.remove(lines, el.dataset.id));
    redraw();
  },
  workReview() {
    if (workUi.busy) return;
    Object.assign(workUi, { review: !workUi.review, msg: null });
    redraw();
  },
  workApply: () =>
    saving(async () => {
      const done = await scanner.applyCount(workUi.place);
      reset("count");
      if (!scanner.usesPlaces()) countAt("");
      say(false, done ? tn("wk.countApplied", done) : t("cnt.same"));
    }),
  workCam: () => scanner.cam(true, scan, { quiet: true }),
  /** Confirm: receive the line, put the product on the shelf, or take the pick. */
  workConfirm: () => saving(confirmJob),
};

// Confirm: receive the line, put the product on the shelf, or take the pick.
// After the save, the answer is only shown if the worker is still on the same
// job and order (the shop may have been switched, or the order closed elsewhere).
async function confirmJob() {
  const u = workUi,
    q = amount(),
    job = u.job,
    order = u.order,
    still = () => workUi.job == job && workUi.order == order;
  if (!q) return say(true, t("wk.needAmount"));
  if (job == "recv") {
    const l = state.orderLines.find((x) => x.id == u.line),
      it = itemOf(l?.item_id);
    if (!l) return say(true, t("wk.pickOrderFirst"));
    await store.receiveLine(l.id, q, u.expiry || null, u.batch.trim(), lineCost(l), u.place || null);
    if (!still()) return;
    Object.assign(u, { line: null, qty: "", expiry: "", batch: "" });
    return finished("wk.received", q, it);
  }
  if (job == "put") {
    if (!u.place) return say(true, t("wk.scanShelf"));
    const it = itemOf(u.item),
      code = codeOf(u.place);
    await store.moveStock(u.item, null, u.place, q);
    if (!still()) return;
    Object.assign(u, { item: null, qty: "", place: "" });
    return say(false, t("wk.putDone", { n: num(q), name: it?.name || "", code }));
  }
  if (job == "pick") {
    const st = stop();
    if (!st) return say(true, t("wk.pickOrderFirst"));
    // the stop changed under the worker (another device picked it): scan again
    if (u.item != st.item || (st.place && !u.shelfOk)) return say(true, t("wk.scanAgain"));
    await store.receiveLine(st.line, q, null, "", null, st.place || null);
    if (!still()) return;
    Object.assign(u, { item: null, stop: null, qty: "", shelfOk: false });
    return finished("wk.pickedN", q, itemOf(st.item));
  }
}
// After a line: the order still waits, it is now done, or it was closed elsewhere.
function finished(key, q, it) {
  const o = workUi.order && state.orders.find((x) => x.id == workUi.order),
    vars = { n: num(q), name: it?.name || "" };
  if (o?.status == "pending") return say(false, t(key, vars));
  workUi.order = null;
  say(false, t(o?.status == "done" ? "wk.orderDone" : key, vars));
}

// The shelf picker: the job's shelf, or the shelf being counted.
function setPlace(v) {
  if (workUi.job == "count") {
    // Same rule as scanning another shelf: finish this count first.
    if (workUi.counting && v != workUi.place && count.load(countKey()).length) return say(true, t("wk.finishCount"));
    if (v) countAt(v);
  } else workUi.place = v;
}

/** The worker's boxes (data-input). */
export function input(el) {
  const k = el.dataset.input;
  if (k == "workQty") workUi.qty = el.value;
  if (k == "workExp") workUi.expiry = el.value;
  if (k == "workBatch") workUi.batch = el.value;
  if (k == "workPlace") {
    setPlace(el.value);
    redraw();
  }
}

// A handheld scanner (lib/wedge.js). A burst typed into the shelf list jumps
// it from shelf to shelf before the Enter shows it was a scan, so the choices
// made before the burst are put back along with the box's own value.
/** Every key on the worker's screen: true when it finished a handheld scan. */
export const wedge = makeWedge(
  (code, start) => {
    if (start?.el && "value" in start.el) start.el.value = start.value;
    if (start?.snap) Object.assign(workUi, start.snap);
    scan(code);
  },
  () => ({ place: workUi.place, counting: workUi.counting, review: workUi.review, qty: workUi.qty, expiry: workUi.expiry, batch: workUi.batch }),
);

