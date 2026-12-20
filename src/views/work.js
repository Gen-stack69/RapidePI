// Worker mode's screen (#work): four warehouse jobs as big steps, one thing to
// do per screen, scan first. Drawn from workUi (src/worker.js changes it).
import { E, num } from "../lib/util.js";
import { t, tn } from "../i18n/index.js";
import { ic } from "../lib/icons.js";
import * as count from "../lib/count.js";
import { waitingOrders, openLines, putList, shelvesOf, pickList, jobCounts } from "../lib/work.js";
import { usesPlaces, placeOptions, countKey, countPlace, countSys } from "../scanner.js";
import { unplaced } from "../data/apply.js";

/**
 * What the worker is doing. job: null (the list of jobs), "recv", "put",
 * "pick" or "count". order/line/item: ids being worked on. qty, expiry, batch:
 * the boxes being filled in. place: the shelf id ("" = Not placed; when
 * counting, "" = the whole shop). stop: the pick stop the checks are for;
 * shelfOk: its shelf was scanned. skipped: pick stops passed over. counting:
 * the count's place is chosen; review: its differences are shown. msg: the
 * last scan's answer, { bad, text }. busy: a Confirm or Apply is being saved.
 */
export const workUi = {
  job: null,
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
};

const JOBS = [
  ["recv", "down", "wk.recv"],
  ["put", "shelf", "wk.put"],
  ["pick", "up", "wk.pick"],
  ["count", "tally", "wk.count"],
];
const itemOf = (s, id) => s.items.find((i) => i.id == id);
/** The order being worked on while it still waits; closed or done elsewhere, none. */
export const liveOrder = (s, id) => s.orders.find((x) => x.id == id && x.status == "pending") || null;
const placeCode = (s, id) => s.locations.find((l) => l.id == id)?.code || "";
const name = (it) => `<b>${E(it.name)}</b> <span class="mut">${E(it.sku)}</span>`;

/** The whole screen: the camera box stays put while the part below redraws. */
export default function work(s) {
  // #wlive: the last answer, read out by screen readers (it stays while #wk redraws)
  return `<div class="work"><p id="wlive" class="sr" aria-live="assertive"></p><div id="rd"></div><div id="wk">${body(s)}</div></div>`;
}

/** Everything below the camera box. */
export function body(s) {
  const u = workUi;
  if (!u.job) return msg() + home(s) + scanBar();
  const inner = { recv, put, pick, count: counting }[u.job](s);
  return `<div class="wbar"><button class="g" data-act="workBack">← ${t("wk.back")}</button><h2>${t("wk." + u.job)}</h2></div>${msg()}${inner}${scanBar()}`;
}

// The last scan's answer. A wrong one stays until it is tapped away.
function msg() {
  const m = workUi.msg;
  return m
    ? `<button class="wmsg${m.bad ? " bad" : ""}" data-act="workMsg">${m.bad ? ic("alert", 22) : "✓"} <span>${E(m.text)}</span></button>`
    : "";
}

// Camera on/off and a box to type a code when a label won't scan.
const scanBar = () =>
  `<div class="wscan"><button class="g" data-act="workCam">${t("scan.camOn")}</button><button class="g" data-act="camOff">${t(
    "scan.camOff",
  )}</button><input id="wman" autocomplete="off" placeholder="${E(t("wk.typeCode"))}" aria-label="${E(t("wk.typeCode"))}"></div>`;

// A big instruction: what to scan or do next.
const ask = (text, sub = "") => `<div class="wask">${ic("scan", 30)}<div><b>${text}</b>${sub ? `<small>${sub}</small>` : ""}</div></div>`;

// The amount box: − / + around a big number.
const amount = (label) =>
  `<div class="wamt"><label for="wqty">${label}</label><span class="wq"><button type="button" class="g" data-act="workStep" data-d="-1" aria-label="−1">−</button><input id="wqty" type="number" min="0" step="any" inputmode="decimal" data-input="workQty" value="${E(
    workUi.qty,
  )}"><button type="button" class="g" data-act="workStep" data-d="1" aria-label="+1">+</button></span></div>`;

// A shelf picker for when a shelf code can't be scanned; "" is Not placed.
const placePick = (label, none = true) =>
  `<label class="mt">${label}<select data-input="workPlace">${none ? `<option value="">${t("loc.unplaced")}</option>` : `<option value="">–</option>`}${placeOptions()
    .map(([id, l]) => `<option value="${E(id)}"${id == workUi.place ? " selected" : ""}>${E(l)}</option>`)
    .join("")}</select></label>`;

// Locked while the last Confirm is still being saved, so it can't go twice.
const confirmBtn = (label) => `<button class="b wgo" data-act="workConfirm"${workUi.busy ? " disabled" : ""}>${label}</button>`;

// ---------- home: the jobs and the orders waiting ----------
function home(s) {
  const n = jobCounts(s, usesPlaces()),
    sub = { recv: tn("wk.recvSub", n.recv), put: tn("wk.putSub", n.put), pick: tn("wk.pickSub", n.pick), count: t("wk.countSub") };
  const tiles = JOBS.map(
    ([k, i, l]) =>
      `<button class="card wjob${n[k] ? " on" : ""}" data-act="workJob" data-job="${k}"><i class="ic">${ic(i, 26)}</i><b>${t(l)}</b>${
        k == "count" ? "" : `<em>${num(n[k])}</em>`
      }<small>${sub[k]}</small></button>`,
  ).join("");
  const orders = [...waitingOrders(s, "in"), ...waitingOrders(s, "out")]
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((o) => orderRow(s, o, o.type == "in" ? "recv" : "pick"))
    .join("");
  return `<div class="wjobs">${tiles}</div><div class="card"><h3>${t("wk.tasks")}</h3>${orders ? `<div class="wlist">${orders}</div>` : `<p class="mut">${t("wk.noTasks")}</p>`}</div>`;
}

// One order as a big row: who, how many lines are left, and its job.
const orderRow = (s, o, job) => {
  const left = openLines(s, o);
  return `<button class="wrow" data-act="workOrder" data-job="${job}" data-id="${E(o.id)}"><span><b>${E(o.party) || "—"}</b><small>${E(
    tn("wk.linesLeft", left.length),
  )}</small></span><span class="tag ${o.type == "in" ? "in" : "out"}">${t(job == "recv" ? "wk.recv" : "wk.pick")} →</span></button>`;
};

// The order on show was closed or finished on another device.
const gone = () => (workUi.order ? `<p class="card warn">${t("wk.orderGone")}</p>` : "");

const orderList = (s, type, job) => {
  const list = waitingOrders(s, type);
  return list.length
    ? `${ask(t("wk.pickOrder"))}<div class="wlist">${list.map((o) => orderRow(s, o, job)).join("")}</div>`
    : `<p class="card mut">${t(type == "in" ? "wk.noRecv" : "wk.noPick")}</p>`;
};

// ---------- Receive: an inbound order, product by product ----------
function recv(s) {
  const u = workUi,
    o = liveOrder(s, u.order);
  if (!o) return gone() + orderList(s, "in", "recv");
  const lines = openLines(s, o),
    cur = lines.find((x) => x.line.id == u.line);
  if (!cur)
    return `${ask(t("wk.scanFromOrder"), E(o.party || ""))}<div class="wlist">${lines
      .map(
        ({ line, item, left }) =>
          `<button class="wrow" data-act="workLine" data-id="${E(line.id)}"><span>${name(item)}</span><em>${E(t("ord.toCome", { n: num(left) }))}</em></button>`,
      )
      .join("")}</div>`;
  const it = cur.item;
  return `<div class="card wcur"><p>${name(it)}</p><p class="mut">${E(t("ord.toCome", { n: num(cur.left) }))}</p>${amount(t("wk.howMany"))}${
    it.kind == "consumable"
      ? `<div class="row mt"><label>${t("f.expiry")}<input type="date" data-input="workExp" value="${E(u.expiry)}"></label><label>${t(
          "f.batch",
        )}<input data-input="workBatch" autocomplete="off" value="${E(u.batch)}"></label></div>`
      : ""
  }${usesPlaces() ? placePick(t("wk.putOn")) + `<small class="mut">${t("wk.orScanShelf")}</small>` : ""}${confirmBtn(t("wk.receive"))}</div>`;
}

// ---------- Put away: from Not placed onto a shelf ----------
function put(s) {
  const u = workUi;
  if (!usesPlaces()) return `<p class="card mut">${t("wk.noShelves")}</p>`;
  const it = itemOf(s, u.item),
    n = it ? unplaced(s.places, it) : 0;
  if (!it || n <= 0) {
    const list = putList(s);
    // the first 50; any other is found by scanning it (a big shop that has just
    // added shelves has every product here)
    return list.length
      ? `${ask(t("wk.scanToPut"))}<div class="wlist">${list
          .slice(0, 50)
          .map(({ item, n }) => `<button class="wrow" data-act="workItem" data-id="${E(item.id)}"><span>${name(item)}</span><em>${num(n)}</em></button>`)
          .join("")}</div>${list.length > 50 ? `<p class="mut">${tn("wk.moreToPut", list.length - 50)}</p>` : ""}`
      : `<p class="card mut">${t("wk.allPlaced")}</p>`;
  }
  const near = shelvesOf(s, it.id);
  return `<div class="card wcur"><p>${name(it)}</p><p class="mut">${t("wk.notPlacedN", { n: num(n) })}</p>${
    u.place ? `<p class="wplace">${ic("shelf", 22)} <b>${E(placeCode(s, u.place))}</b></p>` : ask(t("wk.scanShelf"))
  }${
    near.length
      ? `<p class="mut mt">${t("wk.alreadyOn")}</p><div class="row">${near
          .map(({ loc, qty }) => `<button class="g" data-act="workPlaceSet" data-id="${E(loc.id)}">${E(loc.code)} · ${num(qty)}</button>`)
          .join("")}</div>`
      : ""
  }${placePick(t("wk.orPickShelf"), false)}${amount(t("wk.howMany"))}${confirmBtn(t("wk.putHere"))}</div>`;
}

// ---------- Pick: an outbound order, shelf by shelf ----------
function pick(s) {
  const u = workUi,
    o = liveOrder(s, u.order);
  if (!o) return gone() + orderList(s, "out", "pick");
  const stops = pickList(s, o),
    left = stops.filter((x) => !u.skipped.includes(x.key)),
    st = left[0],
    // the checks done count only for this stop (another device may have picked it)
    shelfOk = st && u.stop == st.key && u.shelfOk,
    itemOk = st && u.stop == st.key && u.item == st.item;
  if (!st)
    return `<div class="card wcur"><p><b>${t(stops.length ? "wk.pickSkipped" : "wk.pickDone")}</b></p><div class="row mt">${
      stops.length ? `<button class="b" data-act="workRestart">${t("wk.again")}</button>` : ""
    }<button class="g" data-act="workBack">${t("wk.toJobs")}</button></div></div>`;
  const it = itemOf(s, st.item),
    where = st.place ? t("wk.goTo", { code: E(st.code) }) : t("wk.fromUnplaced");
  const step =
    st.place && !shelfOk
      ? ask(t("wk.scanShelfCode", { code: E(st.code) }))
      : !itemOk
        ? ask(t("wk.scanProduct", { name: E(it.name) }), E(it.sku))
        : `${amount(t("wk.howManyTaken"))}${confirmBtn(t("wk.picked"))}`;
  return `<p class="mut">${t("wk.stop", { n: stops.length - left.length + 1, of: stops.length })}</p><div class="card wcur"><p class="wplace">${ic(
    "shelf",
    22,
  )} <b>${where}</b></p><p>${name(it)}</p><p class="wbig">${t("wk.take", { n: num(st.qty) })}</p>${step}<div class="row mt"><button class="g" data-act="workSkip" data-key="${E(
    st.key,
  )}">${t("wk.skip")}</button></div></div>`;
}

// ---------- Count: one shelf or the whole shop ----------
function counting(s) {
  const u = workUi;
  if (!u.counting)
    return `${ask(t("wk.scanShelfToCount"))}<div class="card">${placePick(t("wk.orPickShelf"), false)}<div class="row mt"><button class="g" data-act="workCountAt" data-id="">${t(
      "wk.wholeShop",
    )}</button></div></div>`;
  const p = countPlace(u.place),
    where = p ? E(p.code) : t("wk.wholeShop"),
    lines = count.load(countKey(u.place));
  if (u.review) {
    const rows = count.diffs(lines, s.items, countSys(u.place));
    return `<div class="card"><h3>${t("wk.reviewAt", { where })}</h3>${
      rows.length
        ? `<table class="rt"><thead><tr><th>${t("cnt.product")}</th><th>${t("cnt.counted")}</th><th>${t("cnt.sys")}</th><th>${t("cnt.diff")}</th></tr></thead><tbody>${rows
            .map(
              (r) =>
                `<tr><td data-l="${E(t("cnt.product"))}"><span class="v">${E(r.item.name)}</span></td><td data-l="${E(t("cnt.counted"))}"><span class="v">${num(r.counted)}</span></td><td data-l="${E(
                  t("cnt.sys"),
                )}"><span class="v">${num(r.sys)}</span></td><td data-l="${E(t("cnt.diff"))}"><span class="v ${r.diff < 0 ? "bad" : r.diff > 0 ? "in" : ""}">${
                  r.diff > 0 ? "+" : ""
                }${num(r.diff)}</span></td></tr>`,
            )
            .join("")}</tbody></table>`
        : `<p class="mut">${t("wk.nothingCounted")}</p>`
    }<div class="row mt">${rows.length ? `<button class="b wgo" data-act="workApply"${u.busy ? " disabled" : ""}>${t("wk.applyCount")}</button>` : ""}<button class="g" data-act="workReview">${t(
      "wk.keepCounting",
    )}</button></div></div>`;
  }
  return `${ask(t("wk.scanEach"), t("wk.countingAt", { where }))}<div class="card">${
    lines.length
      ? `<div class="wlist">${lines
          .map((l) => {
            const it = itemOf(s, l.id);
            return it
              ? `<div class="wrow wcnt"><span>${name(it)}</span><span class="wq"><button type="button" class="g" data-act="workCnt" data-id="${E(
                  it.id,
                )}" data-d="-1" aria-label="−1">−</button><b>${num(l.n)}</b><button type="button" class="g" data-act="workCnt" data-id="${E(it.id)}" data-d="1" aria-label="+1">+</button></span></div>`
              : "";
          })
          .join("")}</div><button class="b wgo" data-act="workReview">${t("wk.review")}</button>`
      : `<p class="mut">${t("wk.nothingCounted")}</p>`
  }</div>`;
}
