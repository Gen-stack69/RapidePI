// First, so every module after it can make IDs (see uuid.js).
import "./lib/uuid.js";
import { takeLinkError } from "./lib/linkerr.js"; // before Supabase reads the address
import "./styles.css";
// Lao glyphs, bundled with the app rather than fetched from a CDN, so Lao still
// renders with no internet. Only the Lao subset is pulled in: ~9 KB a weight.
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource/noto-sans-lao/lao-400.css";
import "@fontsource/noto-sans-lao/lao-500.css";
import "@fontsource/noto-sans-lao/lao-600.css";
import "@fontsource/noto-sans-lao/lao-700.css";
import { $, E, toast, form, pickPhoto, checkExpiry, slashDate, dateText, fmt, num, dt, batchField, reasonFields, reasonOf, download } from "./lib/util.js";
import { t, tn, errText, setLang, other, applyStatic, fDateTime, fTime } from "./i18n/index.js";
import { readTable, guessKind, guessColumns, build, KINDS } from "./lib/importer.js";
import { exportSet, exportZip, exportOrder, printHtml } from "./lib/export.js";
import { repRange, setRepRange, DATED, ordered, bounds, spanDays, needsHistory, MAX_DAYS } from "./lib/range.js";
import { labelSheet, copies, LAYOUTS, MAX_LABELS, PER_SHEET } from "./lib/labels.js";
import { bars } from "./lib/barcode.js";
import { toCome } from "./lib/report.js";
import { toCsv } from "./lib/csv.js";
import { setPaper } from "./lib/receipt.js";
import * as store from "./data/store.js";
import { state, canWrite, isOwner, isCashier, cashierUi, CASHIER_SITE, CASHIER_URL, workerUi, setWorkMode } from "./data/store.js";
import { PRICE_KEYS, waitingBoxes, packRow, importPlan } from "./data/fields.js";
import { avgCost, unplaced, BLOCK_REASONS } from "./data/apply.js";
import { err } from "./i18n/index.js";

const fail = (code, params) => {
  throw err(code, params);
};
import { showAuth, showCreateShop, showNewPassword, showCashierSite } from "./auth.js";
import { pendingJoin, clearJoin, inviteLink } from "./lib/invite.js";
import * as scanner from "./scanner.js";
import { pinField, pinCheck, pinBox } from "./pinask.js";
import { makePin, validPin } from "./lib/pin.js";
import dash, { ui as dashUi } from "./views/dash.js";
import inv, { ui as invUi, rows as invRows, shown as invShown } from "./views/inv.js";
import { ui as expUi, lists as expLists } from "./views/exp.js";
import { STEP } from "./lib/more.js";
import ord, { ordUi } from "./views/ord.js";
import scan, { countPanel } from "./views/scan.js";
import * as count from "./lib/count.js";
import rep, { conv, refreshRates } from "./views/rep.js";
import auto from "./views/auto.js";
import sys from "./views/sys.js";
import settings from "./views/settings.js";
import pos, * as till from "./views/pos.js";
import exp from "./views/exp.js";
import work, { body as workBody } from "./views/work.js";
import * as worker from "./worker.js";
import admin, { load as loadAdmin, toggleHistory } from "./views/admin.js";
import { planName } from "./views/sys.js";
import { tillQr, qrSvg } from "./lib/payqr.js";
import { status, setSoonDays, daysLeft, lookupCode } from "./lib/expiry.js";
import { CUR, SIGN, kipPer, rateInfo } from "./lib/rates.js";
import { registerSW } from "virtual:pwa-register";
import { showTheme, switchTheme, setTheme } from "./lib/theme.js";
import { ic } from "./lib/icons.js";
import { STALE, isBug, startReporting } from "./lib/errors.js";

// Errors on this device go to Rapide (042), so a crash in a shop doesn't go unnoticed.
// The demo sends nothing (local.js).
const reportBug = startReporting(store.reportError, () => state.shop?.id);

// Registers the service worker that lets the app open with no internet. A
// new version is looked for every 30 minutes and whenever the app comes back
// to the screen, not only when it is opened: a phone can keep it open for days.
registerSW({
  immediate: true,
  onRegisteredSW(_url, reg) {
    if (!reg) return;
    const check = () => navigator.onLine && reg.update().catch(() => {});
    setInterval(check, 30 * 60e3);
    document.addEventListener("visibilitychange", () => document.visibilityState == "visible" && check());
  },
});

// The date reader came from the jsdelivr CDN until December 2026 and is now
// served from our own site (vite.config.js, ocrFiles). Its old copy (~7 MB) sat
// in this cache, which nothing uses any more: free the phone's space.
globalThis.caches?.delete("rapidewms-ocr").catch(() => {});

// After an update, the files an older open copy would load on demand (PDF,
// Excel, ZIP, camera...) are no longer on the server. Load the new version
// instead of failing; at most once a minute, so a real outage can't loop.
// (STALE, the error an older copy gets, is in lib/errors.js.)
function reloadForUpdate() {
  try {
    if (Date.now() - (+sessionStorage.rpUpdateReload || 0) < 60e3) return false;
    sessionStorage.rpUpdateReload = Date.now();
  } catch {}
  toast(t("msg.newVersion"));
  setTimeout(() => location.reload(), 800);
  return true;
}
addEventListener("vite:preloadError", (ev) => reloadForUpdate() && ev.preventDefault());

const VIEWS = { dash, pos, inv, exp, ord, scan, rep, auto, settings, sys, admin, work };
// [view key, icon]; the label and subtitle come from nav.<key> / nav.<key>.sub
const N = [
  ["work", "jobs"], // worker mode only
  ["dash", "home"],
  ["pos", "cart"],
  ["inv", "box"],
  ["scan", "scan"],
  ["exp", "clock"],
  ["ord", "truck"],
  ["rep", "chart"],
  ["auto", "auto"],
  ["settings", "sliders"],
  ["sys", "cloud"],
  ["admin", "shield"], // Rapide admins only
];
// The menu's groups, each under its heading (the first has none).
const NAV_GROUPS = [
  ["", ["work", "dash", "pos"]],
  ["nav.grp.stock", ["inv", "scan", "exp", "ord"]],
  ["nav.grp.insights", ["rep", "auto"]],
  ["nav.grp.shop", ["settings", "sys", "admin"]],
];

// ---------- cashier mode (021) ----------
// On the cashier site, or for a cashier account: the till, products and stock
// to look at, the scanner to look up, and an Account screen. The database
// refuses a cashier's stock changes anyway; this keeps the screens to what
// works. Every button and field outside these lists is refused.
const CASHIER_VIEWS = ["pos", "inv", "scan", "sys"];
const CASHIER_ACTS = new Set([
  ...["posAdd", "posInc", "posDec", "posDel", "posCut", "posClear", "posMethod", "posQrBig", "posQuick"],
  ...["posCharge", "posReceipt", "posPrint", "rcptPaper", "posCam", "closeDlg"],
  ...["invBatches", "invMore", "quickScan", "scanView", "camOn", "camOff", "syncNow", "retryFailed"],
  // scanning goods onto the list to be checked (036), when the shop does that
  "readDate",
  ...["switchShop", "registerTill", "signOut", "lang", "theme", "install"],
]);
const CASHIER_INPUTS = new Set(["search", "pos", "lang", "invFilter", "invSort", "scanMode", "manualScan", "scanUnit", "scanExpiry", "scanBatch", "scanParty"]);
const allowed = (set, k) => !cashierUi() || set.has(k);
// ---------- worker mode ----------
// A device switched to the warehouse jobs (state.js workerUi): the jobs, products
// and the scanner to look things up, and Account. A worker signs in as a manager,
// so every button on these screens is one a manager may use anyway.
const WORK_VIEWS = ["work", "inv", "scan", "sys"];
// The screens this device may show: all, or the cashier's or the worker's.
const VIEWS_OK = () => (cashierUi() ? CASHIER_VIEWS : workerUi() ? WORK_VIEWS : null);
const home = () => (cashierUi() ? "pos" : workerUi() ? "work" : "dash");
// The settings screen is the cashier's and the worker's "Account".
const navKey = (k) => (k == "sys" && (cashierUi() || workerUi()) ? "acct" : k);
let view = VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : "dash";

// ---------- expiry notification ----------
// Once a day, a phone or PC notification about batches expiring within a week
// (or already expired), if the owner allowed it. Shown while the app is open:
// a reminder with the app closed needs a server job (not built yet).
function expiryNote(force) {
  if (!("Notification" in window) || Notification.permission != "granted") return;
  const day = new Date().toDateString(),
    key = "rapidewms.expNote." + state.shop.id;
  let seen = null;
  try {
    seen = localStorage[key];
  } catch {}
  if (seen == day && !force) return;
  const week = state.lots.filter((l) => daysLeft(l.expiry) <= 7);
  try {
    localStorage[key] = day;
  } catch {}
  if (!week.length) return;
  const body = tn("note.expBody", week.length),
    title = t("note.expTitle", { shop: state.shop.name });
  // An installed app on Android only shows notifications through its service worker.
  if (navigator.serviceWorker?.controller)
    navigator.serviceWorker.ready.then((r) =>
      r.showNotification(title, { body, tag: "expiry", icon: import.meta.env.BASE_URL + "icon.svg" }),
    );
  else new Notification(title, { body, tag: "expiry" });
}

// ---------- paying for a plan ----------
// Rapide's bank QR with the amount and the payment's reference filled in (the
// reference goes into the transfer's note, as at the till), so the admin can
// match the money in the bank app to this shop.
function showPay(p) {
  if (!p) return;
  const qr = state.billing?.qr,
    q = qr ? tillQr(qr, p.amount_kip, true, p.reference) : null,
    dlg = $("#dlg");
  dlg.innerHTML = `<div class="qrdlg"><h3>${t("bill.payTitle", { plan: planName(p.plan), n: p.months })}</h3>${
    q ? `<div class="payqr big">${qrSvg(q.text)}</div>` : `<p class="warn">${t("bill.noQr")}</p>`
  }<b class="n big">${fmt(p.amount_kip)}</b><p class="mt">${t("bill.ref", { ref: E(p.reference) })}</p><ol class="mut mt steps-sm"><li>${t(
    q?.hasAmount ? "bill.step1Amount" : "bill.step1Type",
    { amount: fmt(p.amount_kip) },
  )}</li><li>${t(q?.ref ? "bill.step2Ref" : "bill.step2Type", { ref: E(p.reference) })}</li><li>${t("bill.step3")}</li></ol><div class="row mt">${
    p.proof_path ? "" : `<button class="b" data-act="payClaim" data-id="${E(p.id)}">${t("bill.iPaid")}</button>`
  }<button class="g" data-act="closeDlg">${t("btn.close")}</button></div></div>`;
  dlg.showModal();
}

// ---------- render ----------

// force: rebuild the till too (a language switch); otherwise it only refreshes.
// The view whose screen is in #main now (null before the first draw).
let drawn = null;
function render(force) {
  if (!state.shop) return;
  // A cashier on the manager site is sent to the cashier site.
  if (isCashier() && !CASHIER_SITE) return showCashierSite(CASHIER_URL);
  if (VIEWS_OK() && !VIEWS_OK().includes(view)) view = home();
  if (view == "work" && !workerUi()) view = "dash";
  setSoonDays(state.settings.expiry_days);
  expiryNote();
  $("#auth").hidden = true;
  $("#app").hidden = false;
  const expired = state.lots.filter((l) => status(l.expiry) == "expired").length,
    // the Expiry & waiting number: batches expired or soon, and deliveries waiting (036)
    alerts = expired + state.lots.filter((l) => status(l.expiry) == "soon").length + state.waiting.filter((w) => w.status == "waiting").length;
  const lo = state.items.filter((i) => +i.qty < +i.min_qty).length,
    po = state.orders.filter((o) => o.status == "pending").length,
    days = Math.ceil((new Date(state.shop.plan_until) - Date.now()) / 864e5);

  // The whole-shop export is not for cashier mode.
  $("#hdrzip").hidden = cashierUi() || workerUi();
  for (const e of document.querySelectorAll(".shopn"))
    e.textContent = state.shop.name + (cashierUi() ? " · " + t("cs.badge") : workerUi() ? " · " + t("wk.badge") : "");
  $("#hdtitle").textContent = t(view == "exp" ? "nav.expMenu" : "nav." + navKey(view));
  const shown = (k) => (k != "admin" || state.billing?.admin) && (k != "work" || workerUi()) && (!VIEWS_OK() || VIEWS_OK().includes(k));
  $("#nav").innerHTML = `${NAV_GROUPS.map(([g, keys]) => {
    const links = N.filter(([k]) => keys.includes(k) && shown(k))
      .map(
        ([k, i]) =>
          // The label is its own span so a long one ends in "…" rather than
          // pushing the number out of the box; Expiry has a shorter menu name.
          `<a class="${k == view ? "on" : ""}" href="#${k}">${ic(i)}<span>${t(k == "exp" ? "nav.expMenu" : "nav." + navKey(k))}</span>${
            k == "inv"
              ? `<em>${state.items.length}</em>`
              : k == "ord"
                ? `<em>${po}</em>`
                : k == "exp" && alerts
                  ? `<em class="warn">${alerts}</em>`
                  : ""
          }</a>`,
      )
      .join("");
    return links ? `${g ? `<h6>${t(g)}</h6>` : ""}${links}` : "";
  }).join("")}${
    // On a phone the header keeps only the shop, language and theme (#15): the
    // whole-shop export moves here, into the "More" list.
    VIEWS_OK() ? "" : `<button type="button" class="btn navzip" data-act="zip">${t("hdr.zip")}</button>`
  }`;
  // Phone: a bar along the bottom with the everyday screens, the scanner in
  // the middle as a round button; "More" opens the full list.
  const tabs = cashierUi()
    ? [["pos", "cart", "nav.tab.sell"], ["inv", "box", "nav.tab.products"], ["scan", "scan", "nav.tab.scan"], ["sys", "user", "nav.acct"]]
    : workerUi()
      ? [["work", "jobs", "nav.tab.jobs"], ["inv", "box", "nav.tab.products"], ["scan", "scan", "nav.tab.scan"], ["sys", "user", "nav.acct"]]
      : [["dash", "home", "nav.tab.home"], ["pos", "cart", "nav.tab.sell"], ["scan", "scan", "nav.tab.scan"], ["inv", "box", "nav.tab.products"]];
  $("#tabs").innerHTML =
    tabs
      .map(([k, i, l]) => `<a class="${k == view ? "on" : ""}${k == "scan" ? " tscan" : ""}" href="#${k}"><i>${ic(i, k == "scan" ? 24 : 22)}</i>${t(l)}</a>`)
      .join("") +
    (VIEWS_OK()
      ? ""
      : `<button type="button" class="${tabs.some(([k]) => k == view) ? "" : "on"}" data-act="more"><i>${ic("more", 22)}</i>${t("nav.tab.more")}</button>`);
  // The plan at the foot of the menu: days left as a bar (of a 30-day month), and Renew.
  const renew = store.configured && isOwner() && view != "sys" ? `<a href="#sys">${t("bill.renew")} →</a>` : "";
  $("#eng").innerHTML = `<div class="planbox${days <= 0 ? " expired" : ""}"><p><b>${t(state.shop.plan == "paid" ? "plan.paid" : "plan.trial")}</b><span>${
    days <= 0 ? t("plan.expiredShort") : tn("plan.daysLeft", days)
  }</span></p><i class="bar"><i style="width:${Math.max(0, Math.min(100, (days / 30) * 100))}%"></i></i>${renew}</div><p class="netline">${t(
    state.online ? "eng.online" : "eng.offline",
  )}</p>`;

  // Offline, or work not yet on the server: say so, and how old the data is.
  const sy = $("#sync"),
    failed = state.failed.length;
  sy.hidden = state.online && !state.pending && !failed;
  sy.className = "btn sync" + (state.online ? "" : " off") + (failed ? " bad" : "");
  sy.textContent = [
    state.online ? "" : t("sync.offline", { time: !state.savedAt ? "–" : new Date(state.savedAt).toDateString() == new Date().toDateString() ? fTime(state.savedAt, false) : fDateTime(state.savedAt) }),
    state.pending ? tn("sync.waiting", state.pending) : "",
    failed ? tn("sync.failed", failed) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  // The till draws its own changes, so a sale in progress is never wiped.
  if (view == "pos" && $("#pos") && !force) return till.refresh();
  // Don't wipe the camera view or an input the user is typing in. That only
  // holds while the screen on show is still this view: after a tap on another
  // screen (or a language switch, force) the field belongs to the old screen
  // and must go, or the old screen stays up and the new one's parts are missing.
  const same = drawn == view && !force;
  // The warnings on top (low stock, expired…). When the screen itself is kept
  // (camera on, a box being typed in), they are still brought up to date.
  const bans = banners(expired, lo);
  if (same && view == "scan" && scanner.active()) return setBanners(bans);
  const focused = document.activeElement;
  if (same && focused && $("#main").contains(focused) && focused.matches("input,select")) {
    if (view == "inv" && $("#tb")) $("#tb").innerHTML = invRows(state);
    if (view == "exp" && $("#expl")) $("#expl").innerHTML = expLists(state);
    // Worker mode with the code box in use: the jobs still update, the box keeps its text and focus.
    if (view == "work" && focused.id == "wman" && $("#wk")) {
      const typed = focused.value;
      $("#wk").innerHTML = workBody(state);
      const box = $("#wman");
      box.value = typed;
      box.focus();
    }
    return setBanners(bans);
  }
  // Worker mode: only the part under the camera box redraws, so the camera stays on.
  if (same && view == "work" && $("#wk") && !$("#dlg").open) {
    $("#wk").innerHTML = workBody(state);
    return setBanners(bans);
  }
  if ($("#dlg").open && !force) return;
  // Worker mode redrawn whole (a language switch): its camera box is replaced.
  if (view == "work" && scanner.active()) scanner.cam(false);
  drawn = view;

  // Only Inventory gets the title card with "Add product" and "Quick scan":
  // on every other screen they were noise. A screen opened from the phone's
  // "More" list gets just its name (.ptitle, phone only), since no tab is lit for it.
  $("#main").innerHTML = `${
    view == "inv"
      ? `<div class="card top"><div><h2>${t("nav.inv")}</h2><p>${t(
          cashierUi() ? "cs.inv.sub" : "nav.inv.sub",
        )}</p></div><div class="r">${cashierUi() ? "" : `<button class="b" data-act="addItem">${t("btn.addItem")}</button>`}<button class="g" data-act="quickScan">${t("btn.quickScan")}</button></div></div>`
      : tabs.some(([k]) => k == view)
        ? ""
        : `<h2 class="ptitle">${t("nav." + navKey(view))}</h2>`
  }${bans}${VIEWS[view](state)}`;
  if (view == "rep") conv();
  if (view == "scan") syncScanView();
}
store.onChange(render);

// The warning cards at the top of a screen, each marked data-ban.
function banners(expired, lo) {
  const card = (html) => `<div class="card warn" data-ban>${html}</div>`;
  return [
    !canWrite() &&
      card(
        `${t("plan.expiredCard")}${store.configured && isOwner() && view != "sys" ? ` <a href="#sys">${t("bill.renew")}</a>` : ""}`,
      ),
    // Only on the screens built from orders/movements; products are never capped.
    state.truncated && ["dash", "ord", "rep"].includes(view) && card(t("msg.truncated")),
    expired && !["exp", "pos"].includes(view) && card(`${tn("msg.expired", expired)}${VIEWS_OK() ? "" : ` <a href="#exp">${t("msg.openExp")}</a>`}`),
    state.settings.low_alert && lo && !["auto", "pos"].includes(view) && card(tn("msg.low", lo)),
  ]
    .filter(Boolean)
    .join("") + limitNotes();
}

// Swap the warning cards of the screen on show for new ones, leaving the rest.
function setBanners(html) {
  const m = $("#main");
  m.querySelectorAll(":scope > [data-ban]").forEach((e) => e.remove());
  const after = m.querySelector(":scope > .card.top, :scope > .ptitle");
  if (after) after.insertAdjacentHTML("afterend", html);
  else m.insertAdjacentHTML("afterbegin", html);
}

// 023: products and photos at 80% of the plan or more, for the owner and
// managers on the screens where they add them. Adding stops at the limit;
// selling never does.
function limitNotes() {
  const s = state.shop;
  if (cashierUi() || !s?.max_items || !["dash", "inv", "sys"].includes(view)) return "";
  const up = isOwner() && store.configured && view != "sys" ? ` <a href="#sys">${t("lim.upgrade")}</a>` : "";
  return [
    [state.items.length, s.max_items, "lim.items"],
    [state.items.filter((i) => i.photo).length, s.max_photos, "lim.photos"],
  ]
    .filter(([n, max]) => max && n >= 0.8 * max)
    .map(([n, max, k]) => `<div class="card warn" data-ban>${t(k, { n: num(n), max: num(max) })}${up}</div>`)
    .join("");
}

async function go(v, camOn) {
  await scanner.cam(false);
  if (VIEWS_OK() && !VIEWS_OK().includes(v)) v = home();
  if (v == "work" && !workerUi()) v = "dash";
  view = v;
  if (location.hash.slice(1) != v) history.replaceState(null, "", "#" + v);
  render();
  (innerWidth <= 900 ? $("#main") : document.body).scrollIntoView();
  if (camOn) scanner.cam(true);
}
addEventListener("hashchange", () => VIEWS[location.hash.slice(1)] && go(location.hash.slice(1)));
// A form that saves while open (its check) can't redraw the screen under it.
$("#dlg").addEventListener("close", () => render());
// Picking a screen (even the one on show) closes the phone's "More" list.
addEventListener("click", (e) => {
  if (e.target.closest("#nav a, #tabs a, #eng a")) document.body.classList.remove("more");
  // A row's ⋮ menu (details.menu): closed by a tap anywhere else, or on one of its items.
  for (const d of document.querySelectorAll("details.menu[open]"))
    if (!d.contains(e.target) || e.target.closest(".menu > div > *")) d.open = false;
});
// An opened ⋮ menu sits on the page itself (fixed), under its button or above it
// when there is no room, so a table that scrolls sideways can't cut it off.
// Only one is open at a time.
document.addEventListener(
  "toggle",
  (e) => {
    const d = e.target;
    if (!d.matches?.("details.menu") || !d.open) return;
    for (const o of document.querySelectorAll("details.menu[open]")) if (o != d) o.open = false;
    const r = d.querySelector("summary").getBoundingClientRect(),
      m = d.querySelector(":scope > div"),
      h = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + "px";
    m.style.top = (r.bottom + 4 + h > innerHeight - 8 ? Math.max(8, r.top - 4 - h) : r.bottom + 4) + "px";
  },
  true,
);
// Escape closes an open ⋮ menu and puts the focus back on its button.
addEventListener("keydown", (e) => {
  if (e.key != "Escape") return;
  for (const d of document.querySelectorAll("details.menu[open]")) {
    d.open = false;
    d.querySelector("summary").focus();
  }
});
// A fixed menu would stay put while its row scrolls away: close it instead.
addEventListener(
  "scroll",
  () => {
    for (const d of document.querySelectorAll("details.menu[open]")) d.open = false;
  },
  { capture: true, passive: true },
);

// ---------- actions ----------

// ---- barcode labels ----
// The paper last used: shops keep one kind of sticker paper or printer.
const LAYOUT_KEY = "rapidewms.labelLayout";
/** Ask for the paper (and the other fields), then print the stickers that
 *  build(form values) gives. Too many or none: said in the form. */
async function labelForm(title, fields, build) {
  const last = localStorage[LAYOUT_KEY],
    f = await form(
      title,
      [
        ...fields,
        {
          k: "layout",
          label: t("lbl.layout"),
          type: "select",
          value: LAYOUTS.includes(last) ? last : LAYOUTS[0],
          options: LAYOUTS.map((k) => [k, t("lbl." + k)]),
          hint: t("lbl.layoutHint"),
        },
        { k: "skip", label: t("lbl.skip"), type: "number", value: 0, showIf: ["layout", Object.keys(PER_SHEET).join("|")] },
      ],
      t("lbl.print"),
      E(t("lbl.note")),
      (f) => {
        const n = build(f).length;
        return !n ? t("lbl.none") : n > MAX_LABELS ? t("lbl.tooMany", { n: num(n), max: num(MAX_LABELS) }) : "";
      },
    );
  if (!f) return;
  localStorage[LAYOUT_KEY] = f.layout;
  const L = build(f),
    noBars = L.filter((l) => !bars(l.code)).length;
  await printHtml(labelSheet(L, f.layout, PER_SHEET[f.layout] ? +f.skip : 0));
  if (noBars) toast(tn("lbl.noBars", noBars), true);
}
// A product's sticker: its own barcode if it has one, else its SKU.
const itemLabel = (i, price) => ({ big: i.name, sub: i.sku, price: price && +i.price > 0 ? fmt(i.price) : "", code: i.barcode || i.sku });

// ---- blocked batches (034) ----
const lotById = (id) => state.lots.find((l) => l.id == id) || state.ulots.find((l) => l.id == id);
// "Batch L2311A · exp. 31/12/27 · 24" (or "no date")
const lotLabel = (l) =>
  [l.batch ? `${t("exp.batchShort")} ${l.batch}` : "", l.expiry ? `${t("exp.short")} ${dateText(l.expiry)}` : t("inv.noDate"), num(l.qty)]
    .filter(Boolean)
    .join(" · ");
/** Block the batches ids: one asks only why; several are ticked first (all,
 *  when they were found by their batch number). */
// tick(lot): whether a batch comes ticked when several are offered.
async function blockLots(ids, tick = () => true) {
  if (!needWrite()) return;
  const L = ids.map(lotById).filter(Boolean),
    name = (l) => state.items.find((i) => i.id == l.item_id)?.name || "?";
  if (!L.length) return;
  let done = 0;
  const f = await form(
    L.length == 1 ? t("blk.title", { name: name(L[0]) }) : t("blk.findTitle"),
    [
      ...(L.length > 1 ? L.map((l) => ({ k: "l_" + l.id, label: `${name(l)} · ${lotLabel(l)}`, type: "checkbox", value: tick(l) })) : []),
      { k: "reason", label: t("blk.reason"), type: "select", value: "recalled", options: BLOCK_REASONS.map((r) => [r, t("blk.r." + r)]) },
      { k: "note", label: t("blk.note"), hint: t("blk.noteHint") },
    ],
    t("blk.block"),
    E(L.length == 1 ? `${lotLabel(L[0])}. ${t("blk.what")}` : t("blk.what")),
    async (v) => {
      const pick = L.length == 1 ? L : L.filter((l) => v["l_" + l.id]);
      if (!pick.length) return t("blk.pickOne");
      if (v.reason == "other" && !v.note.trim()) return t("err.needReason");
      for (const l of pick) await store.blockLot(l.id, v.reason, v.note);
      done = pick.length;
      return "";
    },
  );
  if (f) toast(tn("blk.done", done));
}

const needWrite = () => {
  if (canWrite()) return true;
  toast(t("err.readonly"), true);
  return false;
};

// A SKU for a product saved without one: P0001, P0002… (most small shops
// have no product codes; the barcode, when there is one, is what gets scanned).
function newSku() {
  const n = Math.max(0, ...state.items.map((x) => +(/^P(\d+)$/i.exec(x.sku)?.[1] ?? 0)));
  return "P" + String(n + 1).padStart(4, "0");
}

// What stops a product form from saving, as a message, or "" when it can be saved.
function itemProblem(id, before, f) {
  const code = (f.barcode.trim() || f.sku.trim()).toLowerCase();
  // One barcode, one product: a scan can only ever find one of two.
  const other =
    code &&
    (state.items.find((x) => x.id != id && [x.barcode, x.sku].some((c) => String(c || "").toLowerCase() == code)) ||
      // (a product's own box may carry its barcode: many cartons do)
      state.items.find((x) => x.id != id && state.packs.some((p) => p.item_id == x.id && String(p.barcode || "").toLowerCase() == code)));
  if (other) return t("err.dupBarcode", { name: other.name });
  // A date belongs to stock coming in: with none added it would be dropped.
  if (f.expiry && !(+f.qty > +(before.qty || 0))) return t("err.expiryNoQty");
  // A batch number is kept with the date of the stock it came on.
  if (f.batch?.trim() && !(+f.qty > +(before.qty || 0))) return t("err.batchNoQty");
  return "";
}



// start: { expiry (as typed, 31/12/2027), batch } to begin with, from the scanner.
async function itemForm(id, code, start = null) {
  if (!needWrite()) return;
  const i = state.items.find((x) => x.id == id) || {
    // A scanned code is the barcode only; the product code is made (P0001…),
    // so correcting a wrong barcode later leaves nothing of it behind.
    sku: "",
    barcode: code || "",
    name: "",
    category: "",
    // Most of what a mini-mart sells has a date on it; the date box can stay empty.
    kind: "consumable",
    qty: 0,
    min_qty: 0,
    cost: 0,
    price: 0,
    price_wholesale: 0,
    wholesale_min_qty: 0,
  };
  const shown = +i.qty; // the stock the form opened with
  let photoErr = "";
  // Saved with the form still open: a problem shows in it, with what was typed kept.
  const ok = await itemFields(id, { ...i, expiry: start?.expiry || "", batch: start?.batch || "" }, async (typed) => {
    const f = { ...typed },
      pic = f.photo; // undefined = as it was, a File = new, "" = removed
    delete f.photo;
    const why = itemProblem(id, i, f);
    if (why) return why;
    if (!f.sku.trim()) f.sku = newSku();
    // Quantity left as it was shown: keep the stock as it is now. A sale or
    // delivery on another till while the form was open must not be undone.
    if (id && +f.qty == shown) f.qty = state.items.find((x) => x.id == id)?.qty ?? f.qty;
    // Lowered: taken out as Remove stock does, with a reason and the PIN (041).
    const now = id ? +(state.items.find((x) => x.id == id)?.qty ?? 0) : 0,
      down = id && +f.qty < now ? now - Math.max(+f.qty || 0, 0) : 0;
    let out = null;
    if (down) {
      out = reasonOf(f);
      if (out.why) return out.why;
      const no = await pinCheck(f, "out");
      if (no) return no;
    }
    await store.saveItem(id, f);
    if (down) await store.adjust(id, -down, "manual", null, out);
    // The product is saved first, so a photo that can't be sent (no
    // internet, too big) never loses what was typed.
    const saved = id || state.items.find((x) => x.sku.toLowerCase() == f.sku.trim().toLowerCase())?.id;
    if (pic !== undefined && saved)
      try {
        await store.setItemPhoto(saved, pic || null);
      } catch (e) {
        photoErr = errText(e);
      }
    return "";
  });
  if (!ok) return;
  if (photoErr) return toast(t("err.photoSave", { why: photoErr }), true);
  toast(t(id ? "msg.itemSaved" : "msg.itemAdded"));
}

// A sell price under the cost (in kip, whatever the cost was typed in), as a
// warning: selling at a loss can be meant (a loss leader), so it never blocks.
// No sell price (0) is a note, not a block either: a warehouse keeps items it
// never sells, or the price isn't decided yet; the till refuses to sell it.
function belowCost(fm) {
  const el = fm.elements;
  if (!el.cost || !el.price) return "";
  const cost = (+el.cost.value || 0) * kipPer(el.cost_currency?.value || "LAK"),
    out = +el.price.value > 0 ? [] : [t("warn.noPrice")];
  for (const [k, key] of [
    ["price", "warn.belowCost"],
    ["price_wholesale", "warn.wBelowCost"],
  ]) {
    const p = +el[k]?.value || 0;
    if (cost > 0 && p > 0 && p < cost) out.push(t(key, { loss: fmt(Math.round((cost - p) * 100) / 100) }));
  }
  return out.join(" ");
}

function itemFields(id, i, check) {
  const photo = store.photoSrc(state.items.find((x) => x.id == id));
  return form(t(id ? "title.editItem" : "title.addItem"), [
    { k: "sku", label: t("f.sku"), value: i.sku, hint: id ? "" : t("f.skuHint") },
    { k: "name", label: t("f.name"), value: i.name, required: true },
    // Optional: a picture helps staff pick the right product.
    { k: "photo", label: t("f.photo"), type: "photo", value: photo, hint: t("f.photoHint") },
    // Empty here for the default, so it is never saved back in English (catText).
    { k: "category", label: t("f.category"), value: String(i.category ?? "").trim() == "General" ? "" : i.category },
    { k: "unit", label: t("f.unit"), value: i.unit || "", hint: t("f.unitHint") },
    {
      k: "kind",
      label: t("f.kind"),
      type: "select",
      value: i.kind || "durable",
      options: [
        ["consumable", t("kind.consumableLong")],
        ["durable", t("kind.durableLong")],
      ],
    },
    { k: "barcode", label: t("f.barcode"), value: i.barcode ?? "" },
    { k: "qty", label: t("f.qty"), type: "number", value: +i.qty },
    // Lowering the quantity takes stock out: why, and the PIN (025, 039, 041).
    ...(id ? [{ ...reasonFields("remove")[0], label: t("f.reasonLower") }, reasonFields("remove")[1], ...pinField("out")] : []),
    {
      k: "expiry",
      label: t(id ? "f.expiryAdded" : "f.expiry"),
      type: "expiry",
      value: i.expiry || "",
      tools: [{ act: "readDate", label: t("btn.readDate") }],
      hint: t("f.expiryHint"),
    },
    // Every product may have a date and batch no. (batteries, paint, cosmetics);
    // only for consumables does the app ask for one and warn when it is missing.
    { ...batchField(id ? "f.batchAdded" : "f.batch"), value: i.batch || "" },
    { k: "min_qty", label: t("f.min"), type: "number", value: +i.min_qty },
    {
      k: "cost_currency",
      label: t("f.costCur"),
      type: "select",
      value: i.cost_currency || "LAK",
      options: CUR.map((c) => [c, c == "LAK" ? "₭ LAK" : `${SIGN[c]} ${c}`]),
      hint: ratesLine(),
    },
    { k: "cost", label: t("f.costIn"), type: "number", value: i.cost_currency && i.cost_currency != "LAK" ? +i.cost_orig : +i.cost },
    { k: "price", label: t("f.price"), type: "number", value: +i.price || 0 },
    { k: "price_wholesale", label: t("f.wprice"), type: "number", value: +i.price_wholesale || 0 },
    { k: "wholesale_min_qty", label: t("f.wmin"), type: "number", value: +i.wholesale_min_qty || 0 },
    // Staff add products with prices, but only the owner changes them later.
  ].filter((x) => !id || isOwner() || !PRICE_KEYS.includes(x.k)),
    t("btn.save"),
    "",
    check,
    id ? (fm) => (lowerFields(fm, +i.qty), belowCost(fm)) : belowCost,
  );
}

// The reason and PIN boxes show only while the quantity typed is below the stock.
function lowerFields(fm, shown) {
  const low = +fm.elements.qty?.value < shown,
    box = (k) => fm.querySelector(`[data-field="${k}"]`);
  for (const k of ["reason", "pin"]) if (box(k)) box(k).hidden = !low;
  if (box("reason_text")) box("reason_text").hidden = !low || fm.elements.reason?.value != "other";
}

// A bigger unit of a product: "Carton" = 24 cans, with its own barcode and price.
// Anyone can add one and leave the count for later (010_receive_packs.sql);
// only the owner prices it, and a priced pack is the owner's to change.
// itemId null: pick the product first (a box scanned with an unknown code).
// Returns the saved pack's item id, or null when nothing was saved.
async function packForm(itemId, packId, code = "") {
  if (!needWrite()) return null;
  const owner = isOwner(),
    // A new box has no count yet (null), so the count may be left empty.
    p = state.packs.find((x) => x.id == packId) || { name: t("f.boxDefault"), size: null, barcode: code, price: "" };
  if (packId && +p.price && !owner) return toast(t("err.noPerm"), true), null;
  let it = state.items.find((x) => x.id == (itemId || p.item_id));
  const label = (i) => `${i.name} · ${i.sku}`,
    // The product typed into the box form (by its label, code or name).
    typedItem = (f) => {
      const typed = String(f.item || "").trim().toLowerCase();
      return (
        state.items.find((i) => label(i).toLowerCase() == typed) ||
        state.items.find((i) => i.sku.toLowerCase() == typed || i.barcode?.toLowerCase() == typed) ||
        state.items.find((i) => i.name.toLowerCase() == typed)
      );
    },
    // Checked with the form still open, so a mistake keeps what was typed.
    check = (f) => {
      if (f.remove == "yes") {
        const n = waitingBoxes(state.packReceipts, packId);
        return n ? t("err.packWaiting", { n }) : "";
      }
      packRow(f); // a bad name or count throws, and shows in the form
      const clash = packClash((it || typedItem(f))?.id, packId, f.barcode);
      return clash ? t("err.dupBarcode", { name: clash.name }) : "";
    },
    unit = it?.unit || t("f.unitWord"),
    f = await form(
      it ? t(packId ? "title.editPack" : "title.addPack", { name: it.name }) : t("title.linkBox"),
      [
        ...(it
          ? []
          : [
              {
                k: "item",
                label: t("f.boxItem"),
                required: true,
                list: [...state.items].sort((a, b) => a.name.localeCompare(b.name)).map(label),
                hint: t("f.boxItemHint"),
              },
            ]),
        { k: "name", label: t("f.packName"), value: p.name, required: true, hint: t("f.packNameHint") },
        {
          k: "size",
          label: t("f.packSize", { unit }),
          type: "number",
          value: p.size ?? "",
          // Once counted it stays counted; before that it may stay empty.
          required: p.size != null,
          hint: p.size == null ? t("f.packSizeLater") : "",
        },
        { k: "barcode", label: t("f.barcode"), value: p.barcode || "" },
        ...(owner ? [{ k: "price", label: t("f.packPrice"), type: "number", value: p.price, hint: t("f.packPriceHint") }] : []),
        ...(packId && owner
          ? [{ k: "remove", label: t("f.packRemove"), type: "select", value: "no", options: [["no", t("f.no")], ["yes", t("f.packRemoveYes")]] }]
          : []),
      ],
      t("btn.save"),
      "",
      check,
    );
  if (!f) return null;
  if (!it) {
    it = typedItem(f);
    // Not a product here yet (a carton of something new): add it now, so the
    // box always belongs to a product and no second product is made later.
    if (!it) it = await newItemForBox(f);
    if (!it) return null;
  }
  if (f.remove == "yes") {
    const n = waitingBoxes(state.packReceipts, packId);
    if (n) return toast(t("err.packWaiting", { n }), true), null;
    await store.deletePack(packId);
    toast(t("msg.deleted"));
    return null;
  }
  // A changed count: offer to correct the boxes already received at the old one.
  const size = String(f.size ?? "").trim() == "" ? null : +f.size;
  if (packId && p.size != null && size != null && size != +p.size) {
    const since = p.sized_at || p.created_at || "",
      got = state.packReceipts
        // Counted at the old count since it was set: boxes that waited count
        // from when they were counted, not when they arrived.
        .filter((r) => r.pack_id == packId && r.size != null && +r.size == +p.size && (r.counted_at || r.created_at) >= since)
        .reduce((a, r) => a + +r.boxes, 0),
      fix = await form(
        t("title.fixBoxes"),
        [{ k: "fix", label: t("f.fixBoxes", { old: num(p.size) }), type: "number", value: got, hint: t("f.fixHint", { old: num(p.size), size: num(size) }) }],
        t("btn.save"),
      );
    if (!fix) return null;
    f.fix = Math.max(0, +fix.fix || 0);
  }
  // Checked again: a product just added for the box wasn't known before.
  const clash = packClash(it.id, packId, f.barcode);
  if (clash) return toast(t("err.dupBarcode", { name: clash.name }), true), null;
  const waiting = packId ? waitingBoxes(state.packReceipts, packId) : 0;
  await store.savePack(packId || null, it.id, f);
  toast(waiting && size != null && p.size == null ? t("msg.boxCounted", { n: num(waiting * size), unit }) : t("msg.saved"));
  return it.id;
}

// One barcode, one product: a box's barcode may not be another product's own
// barcode or code, or any other box's. Returns the product it clashes with.
function packClash(itemId, packId, barcode) {
  const bc = String(barcode || "").trim().toLowerCase(),
    same = (c) => String(c || "").trim().toLowerCase() == bc;
  if (!bc) return null;
  return (
    state.items.find((x) => x.id != itemId && (same(x.barcode) || same(x.sku))) ||
    state.items.find((x) => state.packs.some((q) => q.id != packId && q.item_id == x.id && same(q.barcode))) ||
    null
  );
}

// The product inside a box, added from the box form when it isn't in the shop
// yet. The box's own fields are checked first, so a mistake there doesn't
// leave a new product with no box. Returns the new product, or null.
async function newItemForBox(box) {
  packRow(box);
  const bc = String(box.barcode || "").trim();
  if (bc && state.packs.some((p) => p.barcode == bc)) fail("err.packBarcode");
  const typed = String(box.item || "").trim(),
    f = await form(
      t("title.newItemInBox"),
      [
        { k: "sku", label: t("f.sku"), required: true },
        { k: "name", label: t("f.name"), value: typed, required: true },
        { k: "unit", label: t("f.unit"), hint: t("f.unitHint") },
        {
          k: "kind",
          label: t("f.kind"),
          type: "select",
          value: "durable",
          options: [
            ["consumable", t("kind.consumableLong")],
            ["durable", t("kind.durableLong")],
          ],
        },
        { k: "barcode", label: t("f.barcode"), hint: t("f.singleBarcodeHint") },
        { k: "price", label: t("f.price"), type: "number" },
      ],
      t("btn.next"),
      E(t("f.newItemNote", { name: typed })),
      async (f) => {
        const why = itemProblem(null, {}, { ...f, expiry: "", batch: "" });
        if (why) return why;
        await store.saveItem(null, {
          ...f,
          category: "",
          qty: 0,
          expiry: "",
          min_qty: 0,
          cost_currency: "LAK",
          cost: 0,
          price_wholesale: 0,
          wholesale_min_qty: 0,
        });
        return "";
      },
    );
  if (!f) return null;
  return state.items.find((i) => i.sku.toLowerCase() == f.sku.trim().toLowerCase()) || null;
}

// Boxes waiting to be counted: open one, count, enter it.
async function countPack(packId) {
  if (!needWrite()) return;
  const p = state.packs.find((x) => x.id == packId),
    it = p && state.items.find((i) => i.id == p.item_id);
  if (!it) return;
  if (+p.price && !isOwner()) return toast(t("err.noPerm"), true);
  const n = waitingBoxes(state.packReceipts, packId),
    unit = it.unit || t("f.unitWord"),
    f = await form(
      t("title.countPack", { pack: p.name, name: it.name }),
      [{ k: "size", label: t("f.packSize", { unit }), type: "number", required: true, hint: t("f.countHint", { n: num(n) }) }],
      t("btn.save"),
      "",
      async (f) => (await store.setPackSize(packId, +f.size, 0), ""),
    );
  if (!f) return;
  toast(t("msg.boxCounted", { n: num(n * +f.size), unit }));
}

// Stock coming in: what one unit of this delivery cost (#6, 026). The owner
// only (costs are the owner's); filled in with today's cost, so leaving it
// changes nothing. A different cost makes the product's cost the average.
// In baht, dollars or yuan too (027): the currency the product's cost is kept
// in comes first, at the shop's rate, which can be changed for
// this delivery.
const itCur = (it) => (["THB", "USD", "CNY"].includes(it.cost_currency) ? it.cost_currency : "LAK");
const costIn = (it, cur) => (cur == itCur(it) && cur != "LAK" ? +it.cost_orig : Math.round((+it.cost / kipPer(cur)) * 100) / 100) || "";
const costField = (it) =>
  isOwner()
    ? [
        {
          k: "cost_cur",
          label: t("f.recvCur"),
          type: "select",
          value: itCur(it),
          options: CUR.map((c) => [c, c == "LAK" ? "₭ LAK" : `${SIGN[c]} ${c}`]),
        },
        { k: "cost", label: t("f.recvCost"), type: "number", value: itCur(it) == "LAK" ? +it.cost || "" : costIn(it, itCur(it)), hint: t("f.recvCostHint") },
        { k: "cost_rate", label: t("f.recvRate"), type: "number", value: kipPer(itCur(it)), hint: rateHint(itCur(it)) || " " },
      ]
    : [];
/** "฿1 = ₭678.40 · $1 = ₭22,690 · ¥1 = ₭3,414 (exchange rate of 27/11/2026)". */
function ratesLine() {
  const at = rateInfo("THB").source == "bcel" ? rateInfo("THB").at : null;
  return (
    ["THB", "USD", "CNY"].map((c) => `${SIGN[c]}1 = ₭${num(rateInfo(c).rate)}`).join(" · ") +
    " (" +
    (rateInfo("THB").source == "bcel" ? t("f.rateBcel", { d: at ? dateText(at) : "—" }) : t("f.rateNet")) +
    ")"
  );
}
/** "exchange rate of 27/11/2026", or "today's internet rate". */
function rateHint(cur) {
  if (cur == "LAK") return "";
  const r = rateInfo(cur);
  return r.source == "bcel" ? t("f.rateBcel", { d: r.at ? dateText(r.at) : "—" }) : t("f.rateNet");
}
/** The delivery's cost from the form: { currency, amount, rate }. */
const costOf = (f) => (f.cost_cur && f.cost_cur != "LAK" ? { currency: f.cost_cur, amount: f.cost, rate: f.cost_rate } : f.cost);
/** While typing: the currency picked fills in its rate and the product's cost
 * in it; "฿4 × 678.40 = ₭2,714. The product's cost will become ₭2,357." */
function newCost(it, qty, fm) {
  const el = fm.elements,
    cur = el.cost_cur?.value || "LAK",
    rl = fm.querySelector("[data-field=cost_rate]");
  if (!el.cost) return "";
  if (fm.dataset.cur != cur) {
    if (fm.dataset.cur) {
      el.cost_rate.value = cur == "LAK" ? 1 : kipPer(cur);
      el.cost.value = costIn(it, cur);
      const hint = rl?.querySelector("small");
      if (hint) hint.textContent = rateHint(cur);
    }
    fm.dataset.cur = cur;
  }
  if (rl) rl.hidden = cur == "LAK";
  const now = state.items.find((x) => x.id == it.id) || it,
    a = el.cost.value,
    rate = cur == "LAK" ? 1 : +el.cost_rate.value;
  if (String(a).trim() == "" || !(+a >= 0) || !(rate > 0) || !(+qty > 0)) return "";
  const kip = Math.round(+a * rate * 100) / 100,
    each = cur == "LAK" ? "" : t("f.inKip", { a: `${SIGN[cur]}${num(+a)}`, r: num(rate), k: fmt(kip) }) + " ";
  if (kip == +now.cost && cur == itCur(now)) return each;
  return each + t("f.newCost", { c: fmt(avgCost(now.qty, now.cost, +qty, kip)) });
}

/** The receive dialog's cost, filled in with the cost agreed when ordering
 * (029) when there is one, else with today's cost as for any delivery. */
function lineCostField(it, l) {
  const f = costField(it);
  if (!f.length || l.unit_cost == null) return f;
  const cur = l.cost_currency || "LAK",
    set = (k, v) => Object.assign(f.find((x) => x.k == k), v);
  set("cost_cur", { value: cur });
  set("cost", { value: cur == "LAK" ? +l.unit_cost : +l.cost_orig, hint: t("ord.costFromOrder") });
  set("cost_rate", { value: cur == "LAK" ? 1 : +l.cost_rate, hint: " " });
  return f;
}

/** A product for the order being made (029): scanned (its barcode, or a box's,
 * which counts as that many units), picked from the list or typed by name. */
function addOrderLine(code, qty) {
  code = String(code || "").trim();
  if (!code) return toast(t("msg.pickProduct"), true);
  const lc = code.toLowerCase(),
    found = lookupCode(state.items, code, state.packs),
    named = state.items.filter((i) => [i.sku, i.name, i.barcode].join(" ").toLowerCase().includes(lc)),
    it = found.item || state.items.find((i) => `${i.sku} – ${i.name}` == code) || (named.length == 1 ? named[0] : null);
  if (!it) return toast(t("pos.notFound", { code }), true);
  const n = (+qty > 0 ? +qty : 1) * (found.item && found.pack?.size ? +found.pack.size : 1),
    l = ordUi.lines.find((x) => x.item_id == it.id);
  if (l) l.qty = +l.qty + n;
  else ordUi.lines.push({ item_id: it.id, qty: n, cost: costIn(it, ordUi.cur) });
  // Forced: the scan box still has the focus, which would keep the screen as it was.
  render(true);
  // Ready for the next scan.
  $("#oq")?.focus();
}

/** The scanner's rate box: only for a cost in another currency. */
function scanCur() {
  const c = $("#scur")?.value || "LAK",
    l = $("#sratel");
  if (l) l.hidden = c == "LAK" || $("#mode")?.value != "in";
}

// Import wizard: the file -> what it holds -> which column is which -> check -> import.
async function importFile(file) {
  let tb;
  try {
    tb = await readTable(file);
  } catch {
    return toast(t("imp.unreadable"), true);
  }
  if (!tb.rows.length) return toast(t("msg.importEmpty"), true);
  const kinds = ["products", ...(isOwner() ? ["sales"] : [])],
    guessed = guessKind(tb.head),
    one = await form(
      t("imp.title", { file: file.name }),
      [
        {
          k: "kind",
          label: t("imp.what"),
          type: "select",
          value: kinds.includes(guessed) ? guessed : "products",
          options: kinds.map((k) => [k, t("imp.kind." + k)]),
        },
      ],
      t("btn.next"),
      E(t("imp.rows", { n: num(tb.rows.length) })),
    );
  if (!one) return;
  const kind = one.kind,
    guess = guessColumns(tb.head, kind),
    sample = (i) =>
      tb.rows
        .slice(0, 3)
        .map((r) => String(r[i] ?? "").trim())
        .filter(Boolean)
        .join(" · ")
        .slice(0, 60),
    cols = [["-1", t("imp.none")], ...tb.head.map((h, i) => [String(i), `${h || t("imp.col", { n: i + 1 })}${sample(i) ? "  (" + sample(i) + ")" : ""}`])],
    two = await form(
      t("imp.match"),
      KINDS[kind].map((f) => ({
        k: f.k,
        label: t("imp.f." + kind + "." + f.k) + (f.req ? " *" : ""),
        type: "select",
        value: String(guess[f.k]),
        options: cols,
      })),
      t("btn.next"),
      t(kind == "sales" ? "imp.matchSales" : "imp.matchNote"),
    );
  if (!two) return;
  const map = Object.fromEntries(KINDS[kind].map((f) => [f.k, +two[f.k]])),
    missing = KINDS[kind].filter((f) => f.req && map[f.k] < 0);
  if (missing.length) return toast(t("imp.need", { f: missing.map((f) => t("imp.f." + kind + "." + f.k)).join(", ") }), true);
  const { records, dropped, src, rejected } = build(kind, tb.rows, map);
  if (!records.length) return toast(t("msg.importEmpty"), true);
  // Products already in the shop are marked in the preview and not counted (#14).
  const plan = kind == "products" ? importPlan(records, state.items, state.packs) : null,
    why = new Map((plan?.skip || []).map((s) => [s.x, s.why])),
    fresh = plan ? plan.add.length : records.length;
  const head = {
      products: ["imp.h.sku", "imp.h.name", "imp.h.qty", "imp.h.price", "imp.h.status"],
      sales: ["imp.h.receipt", "imp.h.date", "imp.h.lines", "imp.h.total"],
    }[kind],
    cells = (x) =>
      kind == "products"
        ? [x.sku, x.name, num(x.qty), fmt(x.price), why.has(x) ? t("imp.skip." + why.get(x)) : t("imp.new")]
        : [x.ref, dt(x.at), num(x.lines.length), fmt(x.lines.reduce((a, l) => a + l.qty * l.price, 0) - x.discount)],
    preview = `<table class="rt mt"><thead><tr>${head.map((k) => `<th>${t(k)}</th>`).join("")}</tr></thead><tbody>${records
      .slice(0, 10)
      .map((x) => `<tr${why.has(x) ? ' class="mut"' : ""}>${cells(x).map((v) => `<td>${E(v ?? "")}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`,
    note = `${t("imp.preview", { n: num(Math.min(10, records.length)), total: num(records.length) })}${
      dropped ? " " + t("imp.dropped", { n: num(dropped) }) : ""
    }${why.size ? " " + t("imp.willSkip", { n: num(why.size) }) : ""}${kind == "sales" ? " " + t("imp.salesNote") : ""}${preview}`;
  if (!fresh) return importResult(0, plan, records, src, rejected, tb.head);
  const three = await form(t("imp.confirm"), [], t("imp.go", { n: num(fresh) }), note);
  if (!three) return;
  toast(t("imp.working"));
  if (kind == "products") return importResult(await store.importItems(records), plan, records, src, rejected, tb.head);
  const { added, skipped } = await store.importSales(records);
  toast(t("imp.done", { added: num(added), skipped: num(skipped) }));
}

// What a product import did: "2 added, 1 skipped (already here: P0001), 1 row
// left out (no SKU or name)", and the skipped and left-out rows to download,
// each with the reason, to fix and import again (#14).
async function importResult(added, plan, records, src, rejected, head) {
  const skip = plan.skip,
    some = (list) => list.slice(0, 5).join(", ") + (list.length > 5 ? "…" : ""),
    parts = [t("imp.sumAdded", { n: num(added) })];
  if (skip.length) parts.push(t("imp.sumSkipped", { n: num(skip.length), list: some(skip.map((s) => s.x.sku)) }));
  if (rejected.length) parts.push(t("imp.sumLeftOut", { n: num(rejected.length) }));
  const text = parts.join(", ") + ".";
  if (!skip.length && !rejected.length) return toast(text);
  const shown = form(t("imp.result"), [], t("imp.dlProblems"), E(text) + " " + E(t("imp.dlNote")));
  const close = $("#dlg button[value=cancel]");
  if (close) close.textContent = t("btn.close");
  if (!(await shown)) return;
  const rows = [
    ...skip.map((s) => [...(src[records.indexOf(s.x)] || [s.x.sku, s.x.name]), t("imp.skip." + s.why)]),
    ...rejected.map((r) => [...r, t("imp.leftOut")]),
  ];
  const n = Math.max(head.length, ...rows.map((r) => r.length - 1));
  const pad = (r) => [...r.slice(0, -1), ...Array(n - (r.length - 1)).fill(""), r.at(-1)];
  download(
    new Blob(["\ufeff" + toCsv([pad([...head, t("imp.problem")]), ...rows.map(pad)])], { type: "text/csv;charset=utf-8" }),
    "import-problems.csv",
  );
}

const A = {
  addPack: (el) => packForm(el.dataset.id),
  editPack: (el) => packForm(el.dataset.item, el.dataset.id),
  countPack: (el) => countPack(el.dataset.id),
  // From the scanner: a box with a code nobody knows yet (or a product with no
  // box). Once linked, the code is scanned again so the box is received now.
  async linkBox(el) {
    const scanned = el.dataset.scan || "";
    if (!(await packForm(el.dataset.item || null, null, el.dataset.code || ""))) return;
    if (scanned && view == "scan" && $("#mode")?.value != "look") await scanner.onScan(scanned);
  },
  async lotPrice(el) {
    if (!needWrite()) return;
    const it = state.items.find((x) => x.id == el.dataset.item),
      lot = state.lots.find((l) => l.item_id == it.id && l.expiry == el.dataset.exp),
      f = await form(
        t("title.lotPrice", { name: it.name, d: dateText(lot.expiry) }),
        [{ k: "price", label: t("f.lotPrice", { p: fmt(it.price) }), type: "number", value: lot.price ?? "", hint: t("f.lotPriceHint") }],
        t("btn.save"),
        "",
        async (f) => (await store.setLotPrice(it.id, lot.expiry, f.price === "" ? null : Math.max(0, +f.price)), ""),
      );
    if (!f) return;
    toast(t("msg.saved"));
  },
  async allowNotes() {
    if ((await Notification.requestPermission()) == "granted") expiryNote(true);
    render();
  },
  // From the scanner while receiving, the new product starts with the date
  // and batch no. in the scanner's boxes (or the date printed in the code).
  addItem: (el) => itemForm(null, el.dataset.code, view == "scan" ? scanner.receiveStart(el.dataset.exp) : null),
  editItem: (el) => itemForm(el.dataset.id),
  async delItem(el) {
    const it = state.items.find((x) => x.id == el.dataset.id);
    if (!needWrite() || !confirm(t("ask.delItem", { sku: it.sku, name: it.name }))) return;
    await store.deleteItem(it.id);
    toast(t("msg.deleted"));
  },
  async adj(el) {
    if (!needWrite()) return;
    const it = state.items.find((x) => x.id == el.dataset.id),
      dir = +el.dataset.dir,
      dated = dir > 0,
      f = await form(
        t(dir > 0 ? "title.addStock" : "title.removeStock", { sku: it.sku }),
        [
        { k: "q", label: t("f.howMany", { qty: +it.qty }), type: "number", value: 1, required: true },
        ...(dated
          ? [
              {
                k: "expiry",
                label: t("f.expiry"),
                type: "expiry",
                tools: [{ act: "readDate", label: t("btn.readDate") }],
                hint: t("f.expiryHint"),
              },
              batchField(),
              ...costField(it),
            ]
          : // Taking stock out by hand says why (025): the owner's check on shrinkage.
            [...reasonFields("remove"), ...pinField("out")]),
        ],
        t("btn.save"),
        "",
        // Checked and saved with the form open: "only 22 in stock" shows in it.
        async (f) => {
          const q = +f.q;
          if (!(q > 0)) return t("err.qtyAboveZero");
          const now = +(state.items.find((x) => x.id == it.id)?.qty ?? 0);
          if (dir < 0 && q > now) return t("err.removeTooMany", { n: num(now) });
          const why = dir < 0 ? reasonOf(f) : null;
          if (why?.why) return why.why;
          const no = dir < 0 && (await pinCheck(f, "out"));
          if (no) return no;
          await store.adjust(it.id, dir * q, "manual", (dated && f.expiry) || null, why, dated ? costOf(f) : null);
          const batch = (dated && f.batch?.trim()) || "";
          if (batch) await store.setLotBatch(it.id, f.expiry || null, batch);
          return "";
        },
        dated ? (fm) => newCost(it, fm.elements.q?.value, fm) : null,
      );
    if (!f) return;
    toast(t("msg.adjusted", { sku: it.sku, sign: dir > 0 ? "+" : "−", q: +f.q }));
  },
  // ---- orders (029): several products, received in parts ----
  ordAddLine: () => addOrderLine($("#oq")?.value, $("#o_q")?.value),
  ordDropLine(el) {
    ordUi.lines.splice(+el.dataset.i, 1);
    render(true);
  },
  ordOpen(el) {
    ordUi.open = ordUi.open == el.dataset.id ? null : el.dataset.id;
    render();
  },
  async createOrder() {
    if (!needWrite()) return;
    const u = ordUi;
    if (!u.lines.length) return toast(t("err.orderEmpty"), true);
    // Costs only on inbound orders, and only the owner's; an empty box is none.
    const cost = (c) =>
      u.type != "in" || !isOwner() || String(c ?? "").trim() == "" ? null : u.cur == "LAK" ? c : { currency: u.cur, amount: c, rate: u.rate };
    await store.createOrder(
      u.type,
      u.party.trim(),
      u.lines.map((l) => ({ item_id: l.item_id, qty: l.qty, cost: cost(l.cost) })),
    );
    Object.assign(ordUi, { party: "", lines: [] });
    toast(navigator.onLine ? t("msg.orderCreated") : t("ord.savedHere"));
    render(true);
  },
  // Goods arriving can carry their expiry date and batch no., so they show on
  // the Expiry screen like stock received any other way. The cost agreed when
  // ordering is filled in; the bill on arrival is what counts.
  async recvLine(el) {
    if (!needWrite()) return;
    const l = state.orderLines.find((x) => x.id == el.dataset.id),
      o = l && state.orders.find((x) => x.id == l.order_id),
      it = l && state.items.find((i) => i.id == l.item_id);
    if (!o || !it) return toast(t("err.orderNotFound"), true);
    const inb = o.type == "in",
      qty = {
        k: "q",
        label: t(inb ? "f.qtyIn" : "f.qtyOut"),
        type: "number",
        value: toCome(l) || "",
        hint: t(inb ? "ord.lineHintIn" : "ord.lineHintOut", { o: num(l.qty), r: num(l.received) }),
      },
      // Into a place, or out of one first (033), once the shop has places.
      place = scanner.usesPlaces()
        ? [{ k: "place", label: t(inb ? "loc.placeIn" : "loc.placeOut"), type: "select", value: "", options: [["", t("loc.unplaced")], ...scanner.placeOptions()] }]
        : [];
    const f = await form(
      t(inb ? "title.receiveLine" : "title.shipLine", { name: it.name }),
      inb
        ? [
            qty,
            { k: "expiry", label: t("f.expiry"), type: "expiry", tools: [{ act: "readDate", label: t("btn.readDate") }], hint: t("f.expiryHint") },
            batchField(),
            ...place,
            ...lineCostField(it, l),
          ]
        : [qty, ...place],
      t(inb ? "ord.receive" : "ord.ship"),
      "",
      async (f) => (await store.receiveLine(l.id, f.q, f.expiry || null, f.batch?.trim() || "", inb ? costOf(f) : null, f.place || null), ""),
      inb ? (fm) => newCost(it, fm.elements.q?.value, fm) : null,
    );
    if (f) toast(navigator.onLine ? t(inb ? "msg.lineReceived" : "msg.lineSent") : t("ord.savedHere"));
  },
  async closeOrder(el) {
    if (!needWrite() || !confirm(t("ask.closeOrder"))) return;
    await store.closeOrder(el.dataset.id);
    toast(navigator.onLine ? t("msg.orderClosed") : t("ord.savedHere"));
  },
  async delOrder(el) {
    if (!needWrite() || !confirm(t("ask.delOrder"))) return;
    await store.deleteOrder(el.dataset.id);
  },
  ordDoc(el) {
    const o = state.orders.find((x) => x.id == el.dataset.id);
    if (o) return exportOrder(state, o, el.dataset.fmt);
  },
  // ---- expiry ----
  async readDate(el) {
    const box = el.form?.elements[el.dataset.for] || $("#" + el.dataset.for);
    const photo = await pickPhoto();
    if (!photo) return;
    const label = el.textContent;
    try {
      const { readExpiry } = await import("./lib/ocr.js");
      const r = await readExpiry(photo, (stage) => (el.textContent = t("ocr." + stage)));
      if (!r.expiry) return toast(t("ocr.none"), true);
      box.value = scanner.typedDate(r.expiry);
      checkExpiry(box);
      if (box.id == "sexp") scanner.dateTyped();
      toast(t("ocr.found", { d: dateText(r.expiry) }));
    } finally {
      el.textContent = label;
    }
  },
  // A batch's date was typed wrong: move the whole batch to the right date.
  async lotDate(el) {
    if (!needWrite()) return;
    // a no-date batch (019) can be given its date here too
    const lot = [...state.lots, ...state.ulots].find((l) => l.id == el.dataset.id),
      it = lot && state.items.find((i) => i.id == lot.item_id);
    if (!it) return;
    let merge = false;
    const f = await form(
      t(lot.expiry ? "title.lotDate" : "title.addDate", { name: it.name, n: num(lot.qty) }),
      [
        {
          k: "expiry",
          label: t("f.newExpiry"),
          type: "expiry",
          value: scanner.typedDate(lot.expiry),
          required: true,
          tools: [{ act: "readDate", label: t("btn.readDate") }],
          hint: lot.expiry ? t("f.newExpiryHint", { d: dateText(lot.expiry) }) : t("f.addExpiryHint"),
        },
      ],
      t("btn.save"),
      "",
      async (f) => {
        if (!f.expiry) return t("err.needDate");
        if (f.expiry == lot.expiry) return "";
        merge = state.lots.some((l) => l.item_id == lot.item_id && l.expiry == f.expiry && l.id != lot.id);
        await store.changeLotExpiry(lot.id, f.expiry);
        return "";
      },
    );
    if (!f || f.expiry == lot.expiry) return;
    toast(t(merge ? "msg.lotMerged" : "msg.lotDateChanged", { d: dateText(f.expiry) }));
  },
  // Type or correct the batch / production number(s) of one batch.
  async lotBatch(el) {
    if (!needWrite()) return;
    // A batch by id (dated or no-date), or from the scanner's log, where a
    // batch received offline has no lasting id: by product and date, the
    // product's newest no-date batch (data-latest), or its latest no-date
    // delivery that has no number yet (data-new).
    const d = el.dataset,
      lot = d.id
        ? [...state.lots, ...state.ulots].find((l) => l.id == d.id)
        : d.exp
          ? state.lots.find((l) => l.item_id == d.item && l.expiry == d.exp)
          : d.latest
            ? state.ulots.filter((l) => l.item_id == d.item).at(-1)
            : d.new
              ? { item_id: d.item, expiry: null, batch: "", fresh: true }
              : null,
      it = lot && state.items.find((i) => i.id == lot.item_id);
    if (!it) return toast(t("err.lotNotFound"), true);
    const f = await form(
      t(lot.expiry ? "title.lotBatch" : "title.undatedBatch", { name: it.name, d: dateText(lot.expiry) }),
      [{ k: "batch", label: t("f.batch"), value: lot.batch || "", hint: t(lot.expiry ? "f.batchEditHint" : "f.batchUndatedHint") }],
      t("btn.save"),
      "",
      async (f) => {
        if (f.batch.trim() == (lot.batch || "")) return "";
        if (lot.fresh) await store.setLotBatch(it.id, null, f.batch, true);
        else if (!lot.expiry) await store.setUndatedBatch(lot.id, f.batch);
        else await store.setLotBatch(it.id, lot.expiry, f.batch, false);
        return "";
      },
    );
    if (!f || f.batch.trim() == (lot.batch || "")) return;
    if (!d.id && el.isConnected) {
      el.textContent = scanner.batchLabel(f.batch.trim());
      if (lot.fresh && f.batch.trim()) {
        delete el.dataset.new;
        el.dataset.latest = "1";
      }
    }
    toast(t("msg.saved"));
  },
  async writeOff(el) {
    if (!needWrite()) return;
    const lot = state.lots.find((l) => l.id == el.dataset.id) || state.ulots.find((l) => l.id == el.dataset.id),
      it = lot && state.items.find((i) => i.id == lot.item_id);
    if (!it) return;
    const n = +lot.qty; // read first: the lot is emptied by the write-off
    // Asked in the app's own window, with why (025): "Expired" unless changed;
    // a blocked batch (034) starts from why it was blocked.
    const f = await form(
      t("exp.writeOff") + " – " + it.name,
      [...reasonFields("remove", lot.blocked_at ? { damaged: "damaged", recalled: "returned" }[lot.block_reason] || "other" : "expired"), ...pinField("out")],
      t("exp.writeOff"),
      E(
        lot.expiry
          ? t("ask.writeOff", { n, name: it.name, d: dateText(lot.expiry) })
          : t("ask.writeOffBatch", { n, name: it.name, b: lot.batch || "" }),
      ),
      async (v) => {
        const why = reasonOf(v);
        if (why.why) return why.why;
        const no = await pinCheck(v, "out");
        if (no) return no;
        await store.writeOffLot(lot.id, "expired", why);
        return "";
      },
    );
    if (f) toast(t("msg.writtenOff", { n, sku: it.sku }));
  },
  // ---- blocked batches (034) ----
  lotBlock: (el) => blockLots([el.dataset.id]),
  async lotUnblock(el) {
    if (!needWrite()) return;
    const lot = lotById(el.dataset.id),
      it = lot && state.items.find((i) => i.id == lot.item_id);
    if (!it || !confirm(t("blk.askUnblock", { name: it.name, b: lotLabel(lot) }))) return;
    await store.unblockLot(lot.id);
    toast(t("blk.unblocked", { name: it.name }));
  },
  // A recall notice names a batch number: find every batch with it (any
  // product), or a product's batches, then tick the ones to block.
  async blockFind() {
    if (!needWrite()) return;
    const f = await form(t("blk.findTitle"), [{ k: "q", label: t("blk.findLabel"), hint: t("blk.findHint"), required: true }], t("blk.findGo"));
    if (!f) return;
    const q = f.q.trim().toLowerCase(),
      live = [...state.lots, ...state.ulots].filter((l) => !l.blocked_at && +l.qty > 0),
      byBatch = live.filter((l) => String(l.batch || "").toLowerCase().includes(q)),
      byItem = live.filter((l) => {
        const it = state.items.find((i) => i.id == l.item_id);
        return it && [it.sku, it.name, it.barcode].join(" ").toLowerCase().includes(q);
      }),
      L = byBatch.length ? byBatch : byItem;
    if (!L.length) return toast(t("blk.none", { q: f.q.trim() }), true);
    // A recall names exact batch numbers: only those come ticked. A batch whose
    // number merely contains what was typed (A10 for A1) is offered, unticked.
    const exact = (l) => String(l.batch || "").toLowerCase().split(",").some((b) => b.trim() == q);
    await blockLots(
      L.map((l) => l.id),
      byBatch.length ? exact : () => false,
    );
  },
  // ---- offline work ----
  async syncNow() {
    if (!state.online) return toast(t("sync.stillOffline"), true);
    const out = await store.sync();
    toast(out.stopped ? t("sync.stillOffline") : tn("sync.sent", out.sent.length), out.stopped);
  },
  async retryFailed(el) {
    await store.retryFailed(el.dataset.id);
  },
  async discardFailed(el) {
    if (!confirm(t("sync.askDiscard"))) return;
    await store.discardFailed(el.dataset.id);
  },
  // ---- the till ----
  posAdd: (el) => till.add(el.dataset.id),
  posInc: (el) => till.inc(el.dataset.id, 1),
  posDec: (el) => till.inc(el.dataset.id, -1),
  posDel: (el) => till.remove(el.dataset.id),
  posCut: (el) => till.toggleCut(el.dataset.id),
  posClear: () => till.clear(),
  posMethod: (el) => till.setMethod(el.dataset.m),
  posQrBig: () => till.showQr(),
  // ---- bank QR (owner, on Settings) ----
  // A photo or screenshot of the shop's QR sticker. On a phone this opens the
  // camera; on a PC, the file picker (a screenshot from the bank app works).
  async payQrSet(el) {
    if (!needWrite()) return;
    const photo = await pickPhoto();
    if (!photo) return;
    const label = el.textContent;
    el.textContent = t("sys.payQrReading");
    try {
      const { detectImage, isQr } = await import("./lib/camera.js");
      const code = (await detectImage(photo)).find((c) => isQr(c.format) && c.rawValue)?.rawValue;
      if (!code) return toast(t("sys.payQrNone"), true);
      if (code.length > 512) return toast(t("sys.payQrLong"), true);
      await store.setSetting("pay_qr", code);
      toast(t("sys.payQrDone"));
    } finally {
      el.textContent = label;
    }
  },
  async payQrDel() {
    if (!needWrite() || !confirm(t("ask.payQrDel"))) return;
    await store.setSetting("pay_qr", null);
  },
  // ---- subscription (owner, in Shop & backup) ----
  // Paying is allowed on an expired shop: that is when it's needed most.
  async payStart(el) {
    const months = +($("#paymonths")?.value || 1);
    const p = await store.requestPayment(el.dataset.plan, months);
    showPay(p);
  },
  payShow: (el) => showPay(state.billing?.payments.find((p) => p.id == el.dataset.id)),
  // The screenshot of the successful transfer is required: it's what the
  // admin checks against Rapide's bank account. From the gallery, not the camera.
  async payClaim(el) {
    const shot = await pickPhoto({ camera: false });
    if (!shot) return toast(t("bill.needShot"), true);
    // Closed before sending: the screen doesn't redraw while a dialog is open.
    if ($("#dlg").open) $("#dlg").close();
    toast(t("bill.sending"));
    await store.claimPayment(el.dataset.id, shot);
    toast(t("bill.thanks"));
  },
  async payCancel(el) {
    if (!confirm(t("bill.askCancel"))) return;
    await store.cancelPayment(el.dataset.id);
  },
  // ---- Rapide admin ----
  // Another shop this account belongs to: open it, and remember it for next
  // time (reload() keeps it as this account's last shop). Work queued on this
  // device stays with its own shop (queue.js) and is sent on coming back.
  async switchShop(el) {
    const m = state.shopList?.find((x) => x.shops.id == el.dataset.id);
    if (!m || m.shops.id == state.shop?.id) return;
    // The other shop has to be fetched; offline there is only this one's copy.
    if (store.configured && !navigator.onLine) return toast(t("err.offline"), true);
    if (state.pending && !confirm(t("ask.switchPending"))) return;
    await openOther(m);
  },
  // A second shop for this account (another branch): its own stock, staff,
  // tills and 14-day trial, made as at sign-up (create_shop), then opened.
  async newShop() {
    if (store.configured && !navigator.onLine) return toast(t("err.offline"), true);
    const name = (prompt(t("sys.newShopName"), "") ?? "").trim().slice(0, 80);
    if (!name) return;
    if (state.pending && !confirm(t("ask.switchPending"))) return;
    const id = await store.createShop(name);
    state.shopList = await store.myShops();
    const m = state.shopList.find((x) => x.shops.id == id);
    if (m) await openOther(m);
  },
  adminLoad: () => loadAdmin(),
  adminHistory: () => toggleHistory(),
  async adminProof(el) {
    const url = await store.proofUrl(el.dataset.path),
      dlg = $("#dlg");
    dlg.innerHTML = `<div class="qrdlg"><h3>${t("adm.proofTitle", { ref: E(el.dataset.ref) })}</h3><img class="proof" src="${E(
      url,
    )}" alt=""><div class="row mt"><a class="g" href="${E(url)}" target="_blank" rel="noopener">${t("adm.proofOpen")}</a><button class="b" data-act="closeDlg">${t(
      "btn.close",
    )}</button></div></div>`;
    dlg.showModal();
  },
  async adminApprove(el) {
    const { id, ref, amount, shop } = el.dataset;
    if (!confirm(t("adm.askApprove", { amount: fmt(amount), ref, shop }))) return;
    const note = prompt(t("adm.notePrompt"), "") ?? "";
    await store.approvePayment(id, note.trim());
    toast(t("adm.approved", { shop }));
    await loadAdmin();
  },
  async adminReject(el) {
    const note = prompt(t("adm.rejectPrompt"), "");
    if (note == null) return;
    await store.rejectPayment(el.dataset.id, note.trim());
    toast(t("adm.rejected"));
    await loadAdmin();
  },
  // A photo or screenshot of Rapide's own bank QR, as for the shop's till QR.
  async billingQrSet(el) {
    const photo = await pickPhoto();
    if (!photo) return;
    const label = el.textContent;
    el.textContent = t("sys.payQrReading");
    try {
      const { detectImage, isQr } = await import("./lib/camera.js");
      const code = (await detectImage(photo)).find((c) => isQr(c.format) && c.rawValue)?.rawValue;
      if (!code) return toast(t("sys.payQrNone"), true);
      if (code.length > 512) return toast(t("sys.payQrLong"), true);
      await store.setBillingQr(code);
      toast(t("sys.payQrDone"));
    } finally {
      el.textContent = label;
    }
  },
  posQuick: (el) => till.quick(el.dataset.v),
  async posCharge() {
    try {
      await till.charge();
    } finally {
      setTimeout(till.refresh); // after run() re-enables the button, set it right
    }
  },
  posReceipt: (el) => till.showReceipt(el.dataset.id),
  posPrint: (el) => till.printSale(el.dataset.id),
  rcptPaper: (el) => {
    setPaper(el.dataset.p);
    till.showReceipt(el.dataset.id);
  },
  posVoid: (el) => till.voidIt(el.dataset.id),
  // customer returns (035): owners and managers
  posReturnFind: () => till.returnFind(),
  posReturn: (el) => till.returnIt(el.dataset.id),
  // deliveries waiting to be checked (036): owners and managers
  deliveryApprove: (el) => scanner.approveIt(el.dataset.id),
  // The till reads one aimed code at a time, so a barcode in the background
  // is never rung up by mistake.
  posCam: () => (scanner.active() ? scanner.cam(false) : scanner.cam(true, till.addCode, { single: true })),
  closeDlg: () => $("#dlg").close(),
  // ---- the manager PIN (039) ----
  // Set or change my own PIN: twice, and the account password (not in the
  // demo, which has none), so whoever holds a signed-in phone can't.
  async setMyPin() {
    if (cashierUi()) return;
    const f = await form(
      t(store.myPin() ? "pin.change" : "pin.set"),
      [
        { k: "pin", label: t("pin.new"), type: "pin", hint: t("pin.newHint") },
        { k: "again", label: t("pin.again"), type: "pin" },
        ...(store.configured ? [{ k: "password", label: t("pin.password"), type: "password", hint: t("pin.passwordHint") }] : []),
      ],
      t("btn.save"),
      E(t("pin.setNote")),
      async (v) => {
        if (!validPin(v.pin)) return t("pin.type");
        if (v.pin != v.again) return t("pin.noMatch");
        if (store.configured && !v.password) return t("pin.passwordNeeded");
        await store.setMyPin(await makePin(v.pin), v.password);
        // a new PIN starts fresh on this device: no wrong tries, nothing remembered
        const box = pinBox();
        box.set("tries", 0);
        box.set("lockedUntil", 0);
        box.set("okUntil", 0);
        return "";
      },
    );
    if (f) {
      toast(t("pin.saved"));
      render(true);
    }
  },
  // Owner: clear a manager's PIN (they set a new one, with their password).
  async resetPin(el) {
    if (!isOwner() || !confirm(t("pin.askReset", { email: el.dataset.email || "" }))) return;
    await store.resetPin(el.dataset.id);
    toast(t("pin.resetDone"));
  },
  // Roll a product's batch list down or up, without redrawing the table, so
  // the rows below slide instead of jumping.
  invBatches(el) {
    const id = el.dataset.id,
      open = !el.classList.contains("on");
    if (open) invUi.open.add(id);
    else invUi.open.delete(id);
    el.classList.toggle("on", open);
    el.setAttribute("aria-expanded", open);
    document.querySelector(`tr.bd[data-for="${CSS.escape(id)}"]`)?.classList.toggle("open", open);
  },
  // Inventory: that product's batches on the Expiry screen.
  expFor(el) {
    expUi.tab = "exp";
    expUi.q = el.dataset.sku || "";
    expUi.view = "date";
    expUi.more = {};
    go("exp");
  },
  // Long lists: the next rows (lib/more.js); only the list is redrawn, so the page stays where it is.
  invMore() {
    invUi.n += STEP;
    $("#tb").innerHTML = invRows(state);
  },
  expMore(el) {
    const k = el.dataset.k;
    expUi.more[k] = (expUi.more[k] || STEP) + STEP;
    $("#expl").innerHTML = expLists(state);
  },
  // Expiry & waiting: the two tabs, and the links to the waiting list (036)
  expTab(el) {
    expUi.tab = el.dataset.v == "wait" ? "wait" : "exp";
    render(true);
  },
  openWaiting() {
    expUi.tab = "wait";
    go("exp");
  },
  quickScan: () => go("scan", true),
  scanView: () => go("scan"),
  // ---------- stock count ----------
  countDel(el) {
    const shop = scanner.countKey();
    count.save(shop, count.remove(count.load(shop), el.dataset.id));
    drawCount();
  },
  countReview: () => drawCount(true),
  countBack: () => drawCount(false),
  countClear() {
    if (!confirm(t("cnt.clearAsk"))) return;
    count.save(scanner.countKey(), []);
    drawCount(false);
  },
  // The count on show becomes stock changes (scanner.applyCount).
  async countApply() {
    if (!needWrite()) return;
    const done = await scanner.applyCount();
    toast(done ? tn("cnt.done", done) : t("cnt.same"));
    drawCount(false);
  },
  // The dashboard's "Count" for stock below zero: count that product now.
  async countItem(el) {
    // The whole shop's count, not a shelf's.
    scanner.scanUi.place = "";
    const shop = scanner.countKey();
    count.save(shop, count.add(count.load(shop), el.dataset.id, 0));
    Object.assign(scanner.scanUi, { mode: "count", review: false });
    await go("scan");
  },
  camOn: () => scanner.cam(true),
  camOff: () => scanner.cam(false),
  // Dates older than this device keeps are downloaded for the export (the
  // internet is needed); at most MAX_DAYS at once.
  async export(el) {
    const k = el.dataset.set,
      r = ordered(repRange());
    let s = state;
    if (DATED.includes(k) && spanDays(r) > MAX_DAYS) fail("err.rangeLong", { n: MAX_DAYS });
    if (DATED.includes(k) && needsHistory(r)) {
      toast(t("rep.downloading"));
      const { a, b } = bounds(r);
      s = { ...state, ...(await store.history(a, Math.min(b, Date.now() + 864e5))) };
    }
    return exportSet(s, k, el.dataset.fmt);
  },
  zip: () => exportZip(state),
  rates: () => refreshRates(),
  async saveRates() {
    if (!needWrite()) return;
    const bcel = { at: $("#rate_at")?.value || null };
    for (const c of ["THB", "USD", "CNY"]) {
      const v = $("#rate_" + c)?.value.trim();
      if (!v) continue;
      if (!(+v > 0 && +v < 1e9)) return toast(t("err.rateBad"), true);
      bcel[c] = +v;
    }
    await store.setSetting("rates", { ...(state.settings.rates || {}), bcel });
    toast(t("msg.saved"));
  },
  async erase() {
    if (
      !needWrite() ||
      !confirm(t("ask.erase", { shop: state.shop.name })) ||
      prompt(t("ask.eraseType")) !== "ERASE"
    )
      return;
    await store.eraseAll();
    toast(t("msg.erased"));
  },
  // ---- places (032) ----
  // A site (el.dataset.kind "site") or a shelf spot in the site el.dataset.parent.
  async locAdd(el) {
    if (!needWrite()) return;
    const kind = el.dataset.kind,
      site = state.locations.find((l) => l.id == el.dataset.parent);
    await form(
      kind == "bin" ? t("loc.newBin", { site: site?.code || "" }) : t("loc.newSite"),
      [
        { k: "code", label: t("loc.code"), hint: t(kind == "bin" ? "loc.codeBinPh" : "loc.codeSitePh"), required: true },
        { k: "name", label: t("loc.name") },
      ],
      t("btn.save"),
      "",
      (f) => store.saveLocation({ kind, parent: site?.id || null, code: f.code, name: f.name }),
    );
  },
  async locEdit(el) {
    if (!needWrite()) return;
    const l = state.locations.find((x) => x.id == el.dataset.id);
    if (!l) return;
    const sites = state.locations.filter((x) => x.kind == "site" && !x.retired_at);
    await form(
      t("loc.edit", { code: l.code }),
      [
        { k: "code", label: t("loc.code"), value: l.code, required: true },
        { k: "name", label: t("loc.name"), value: l.name || "" },
        ...(l.kind == "bin"
          ? [{ k: "parent", label: t("loc.site"), type: "select", value: l.parent_id, options: sites.map((x) => [x.id, x.code + (x.name ? " · " + x.name : "")]) }]
          : []),
      ],
      t("btn.save"),
      "",
      (f) => store.saveLocation({ id: l.id, kind: l.kind, parent: f.parent || null, code: f.code, name: f.name }),
    );
  },
  // Some of a product from one place to another (033); the total stays.
  async placeMove(el) {
    if (!needWrite()) return;
    const it = state.items.find((i) => i.id == el.dataset.id);
    if (!it) return;
    const code = (id) => state.locations.find((l) => l.id == id)?.code || "?",
      rest = unplaced(state.places, it),
      from = [
        ...(rest > 0 ? [["", `${t("loc.unplaced")}: ${num(rest)}`]] : []),
        ...state.places
          .filter((p) => p.item_id == it.id)
          .map((p) => [p.location_id, `${code(p.location_id)}: ${num(p.qty)}`])
          .sort((a, b) => a[1].localeCompare(b[1])),
      ],
      to = [["", t("loc.unplaced")], ...scanner.placeOptions()];
    if (!from.length) return toast(t("loc.nothingToMove"), true);
    const f = await form(
      t("loc.moveTitle", { name: it.name }),
      [
        { k: "from", label: t("loc.from"), type: "select", value: from[0][0], options: from },
        { k: "to", label: t("loc.to"), type: "select", value: to.find(([id]) => id && id != from[0][0])?.[0] ?? "", options: to },
        { k: "q", label: t("loc.qty"), type: "number", required: true },
      ],
      t("loc.move"),
      "",
      async (f) => (await store.moveStock(it.id, f.from || null, f.to || null, f.q), ""),
    );
    if (f) toast(navigator.onLine ? t("msg.moved") : t("ord.savedHere"));
  },
  async locRetire(el) {
    if (!needWrite()) return;
    const l = state.locations.find((x) => x.id == el.dataset.id);
    if (!l || !confirm(t("ask.retirePlace", { code: l.code }))) return;
    await store.retireLocation(l.id);
    if (scanner.scanUi.place == l.id) scanner.scanUi.place = "";
    toast(t("msg.placeRetired", { code: l.code }));
  },
  // Shelf stickers: every place, or one site and the spots in it.
  locLabels() {
    const byCode = (a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }),
      live = state.locations.filter((l) => !l.retired_at),
      sites = live.filter((l) => l.kind == "site").sort(byCode),
      // Each site, then the spots in it.
      ordered = sites.flatMap((x) => [x, ...live.filter((b) => b.parent_id == x.id).sort(byCode)]),
      siteOf = (l) => live.find((x) => x.id == l.parent_id);
    return labelForm(
      t("lbl.titlePlaces"),
      [{ k: "site", label: t("lbl.which"), type: "select", value: "", options: [["", t("lbl.allPlaces")], ...sites.map((x) => [x.id, x.code + (x.name ? " · " + x.name : "")])] }],
      (f) =>
        ordered
          .filter((l) => !f.site || l.id == f.site || l.parent_id == f.site)
          .map((l) => ({ big: l.code, sub: [l.name, siteOf(l)?.code].filter(Boolean).join(" · "), code: l.code, place: true })),
    );
  },
  // Stickers for the products on screen (the search and filter as they are).
  invLabels() {
    const L = invShown(state);
    return labelForm(
      t("lbl.titleItems", { n: num(L.length) }),
      [
        { k: "n", label: t("lbl.copies"), type: "select", value: "1", options: [["1", t("lbl.oneEach")], ["stock", t("lbl.perUnit")]] },
        { k: "price", label: t("lbl.price"), type: "checkbox" },
      ],
      (f) => copies(L.map((i) => [itemLabel(i, f.price), f.n == "stock" ? i.qty : 1])),
    );
  },
  // Stickers for one product, or for one of its boxes that has a barcode.
  itemLabels(el) {
    const it = state.items.find((i) => i.id == el.dataset.id);
    if (!it) return;
    const boxes = state.packs.filter((p) => p.item_id == it.id && p.barcode);
    return labelForm(
      t("lbl.titleItem", { name: it.name }),
      [
        ...(boxes.length
          ? [{ k: "what", label: t("lbl.what"), type: "select", value: "", options: [["", t("lbl.product")], ...boxes.map((p) => [p.id, t("lbl.box", { name: p.name, n: p.size == null ? "?" : num(p.size) })])] }]
          : []),
        { k: "n", label: t("lbl.copies"), type: "number", value: 1, required: true },
        { k: "price", label: t("lbl.price"), type: "checkbox" },
      ],
      (f) => {
        const p = boxes.find((x) => x.id == f.what),
          l = p
            ? { big: `${it.name} · ${p.name}`, sub: it.sku, price: f.price && +p.price > 0 ? fmt(p.price) : "", code: p.barcode }
            : itemLabel(it, f.price);
        return copies([[l, f.n]]);
      },
    );
  },
  async retireTill(el) {
    const code = el.dataset.code;
    if (!confirm(t("ask.retireTill", { code }))) return;
    await store.retireTill(code);
    toast(t("msg.tillRetired", { code }));
  },
  // ---- staff ----
  // el.dataset.role: staff (a manager) or cashier.
  async addStaff(el) {
    const role = el.dataset.role == "cashier" ? "cashier" : "staff";
    // A warehouse worker is a manager whose link opens worker mode.
    showInvite(await store.createInvite(role), role, el.dataset.role == "worker");
  },
  // This device: the warehouse jobs only, or back to the full app.
  workMode(el) {
    setWorkMode(el.dataset.on == "1");
    worker.reset();
    go(home());
  },
  shareInvite: (el) => showInvite(el.dataset.code, el.dataset.role),
  async copyInvite(el) {
    await navigator.clipboard.writeText(el.dataset.link);
    toast(t("invite.copied"));
  },
  async cancelInvite(el) {
    await store.cancelInvite(el.dataset.code);
  },
  async setRole(el) {
    await store.setMemberRole(el.dataset.id, el.dataset.role);
    toast(t("msg.saved"));
  },
  async removeStaff(el) {
    if (!confirm(t("ask.removeStaff", { email: el.dataset.email }))) return;
    await store.removeMember(el.dataset.id);
    toast(t("msg.staffRemoved", { email: el.dataset.email }));
  },
  async registerTill() {
    await store.registerTill();
    if (store.myTill()) toast(t("sys.till", { code: store.myTill().code }));
  },
  // Queued work stays on this device and is sent after the next sign-in,
  // but nobody should leave a till believing it is already on the server.
  signOut: () => (!state.pending || confirm(tn("sync.askSignOut", state.pending))) && store.signOut(),
  lang: () => switchLang(other()),
  theme: () => {
    switchTheme();
    if (view == "settings") render(true); // its Light / Dark buttons
  },
  // Settings → This device: light / dark, and the receipt paper
  themeSet: (el) => {
    setTheme(el.dataset.v);
    render(true);
  },
  paperSet: (el) => {
    setPaper(el.dataset.p);
    render(true);
  },
  install: () => installApp(),
  more: () => document.body.classList.toggle("more"),
};

// ---------- install as an app ----------
// Chrome offers an install button in the address bar, which most shop owners
// never notice, so put one in the header. The browser only lets us ask once it
// has decided the app qualifies, hence the saved event.
let installPrompt = null;
const installBtn = () => $("#install");

addEventListener("beforeinstallprompt", (ev) => {
  ev.preventDefault(); // keep the browser's own mini-bar from appearing
  installPrompt = ev;
  installBtn().hidden = false;
});
addEventListener("appinstalled", () => {
  installPrompt = null;
  installBtn().hidden = true;
});

async function installApp() {
  if (!installPrompt) return;
  const p = installPrompt;
  installPrompt = null; // the event can only be used once
  installBtn().hidden = true;
  await p.prompt();
  await p.userChoice;
  // Whether they accepted or not, this event is spent. The button stays hidden
  // until the browser offers another one, which it does on a later visit;
  // showing it again now would leave a button that does nothing.
}

// Language is only ever a redraw: every view reads t() at render time.
function switchLang(l) {
  setLang(l);
  applyStatic();
  showTheme();
  tick();
  if (state.shop) render(true);
}


// The scanner's expiry box only matters when receiving.
function syncScanView() {
  const m = $("#mode").value;
  for (const l of [$("#sexpl"), $("#sbatchl"), $("#scostl")]) if (l) l.hidden = m != "in";
  // Supplier when receiving, customer when shipping out (031).
  if ($("#spartyl")) $("#spartyl").hidden = m == "look" || m == "count";
  // The place, when receiving or shipping out (032).
  // The place goes with receiving, shipping and counting one shelf (033).
  if ($("#splacel")) $("#splacel").hidden = m == "look";
  if ($("#spartyt")) $("#spartyt").textContent = t(m == "out" ? "scan.customer" : "scan.supplier");
  // The stock count's list, only while counting.
  if ($("#cnt")) $("#cnt").hidden = m != "count";
  scanCur();
}

// Redraw the stock count's list (or its review), without the rest of the screen.
function drawCount(review = scanner.scanUi.review) {
  scanner.scanUi.review = review;
  if ($("#cnt")) $("#cnt").innerHTML = countPanel();
}
scanner.scanUi.counted = () => drawCount();

const INPUT = {
  search(el) {
    invUi.q = el.value;
    invUi.n = STEP;
    $("#tb").innerHTML = invRows(state);
  },
  expSearch(el) {
    expUi.q = el.value;
    expUi.more = {};
    $("#expl").innerHTML = expLists(state);
  },
  expView(el) {
    expUi.view = el.value;
    expUi.more = {};
    $("#expl").innerHTML = expLists(state);
  },
  conv,
  // The Export page's From / To (kept on this device), then the page again
  repRange(el) {
    setRepRange({ ...repRange(), [el.dataset.k]: el.value });
    render(true);
  },
  // Checkboxes and number boxes (data-num).
  async setting(el) {
    const k = el.dataset.key;
    // data-empty="null": an empty box means "none" (the PIN amount: only shortages)
    const v =
      el.type == "checkbox" ? el.checked : el.dataset.num ? (el.dataset.empty == "null" && !el.value.trim() ? null : +el.value) : el.value;
    if (k == "pin_over" && v != null && !(v >= 0)) {
      el.value = state.settings.pin_over ?? "";
      return toast(t("err.qtyPositive"), true);
    }
    // an empty box is not 0% VAT: it was cleared to type a new rate
    if (k == "vat_rate" && (!el.value.trim() || !(v >= 0 && v <= 100))) {
      el.value = state.settings.vat_rate ?? 10; // back to the rate that is kept
      return toast(t("err.vatRate"), true);
    }
    try {
      await store.setSetting(k, v);
    } catch (e) {
      // not saved (no internet, say): show what is really kept, not the box as clicked
      render(true);
      throw e;
    }
    toast(t("msg.saved"));
    // the PIN card shows its amount box and "my PIN" note only while it is on
    if (k == "pin_on") render(true);
  },
  async importFile(el) {
    const f = el.files[0];
    el.value = "";
    if (f && needWrite()) await importFile(f);
  },
  lang: (el) => switchLang(el.value),
  invFilter(el) {
    invUi.f = el.value;
    invUi.n = STEP;
    $("#tb").innerHTML = invRows(state);
  },
  dashCur(el) {
    dashUi.cur = el.value;
    try {
      localStorage.dashCur = el.value;
    } catch {}
    render();
  },
  invSort(el) {
    invUi.s = el.value;
    invUi.n = STEP;
    $("#tb").innerHTML = invRows(state);
  },
  pos: (el) => till.typed(el),
  // The order being made (029): kept as typed, so a redraw loses nothing.
  ordType(el) {
    ordUi.type = el.value;
    render(true);
  },
  ordParty: (el) => (ordUi.party = el.value),
  ordCur(el) {
    ordUi.cur = el.value;
    ordUi.rate = el.value == "LAK" ? "" : kipPer(el.value);
    for (const l of ordUi.lines) {
      const it = state.items.find((i) => i.id == l.item_id);
      if (it) l.cost = costIn(it, el.value);
    }
    render(true);
  },
  ordRate: (el) => (ordUi.rate = el.value),
  ordLine(el) {
    const l = ordUi.lines[+el.dataset.i];
    if (l) l[el.dataset.k] = el.value;
  },
  // A new mode is a new delivery: ask "single or box?" again.
  scanMode: () => {
    scanner.scanUi.mode = $("#mode").value;
    drawCount(false);
    // A supplier is not a customer: the name starts empty in the other mode.
    scanner.scanUi.party = "";
    if ($("#sparty")) $("#sparty").value = "";
    syncScanView();
    scanner.unitModeChanged();
  },
  scanUnit: () => scanner.unitModeChanged(),
  scanExpiry(el) {
    checkExpiry(el);
    scanner.dateTyped();
  },
  // Typed by hand: like the date, it is for the next product scanned.
  scanBatch: () => scanner.dateTyped(),
  scanParty: (el) => (scanner.scanUi.party = el.value),
  // A place's code, typed or picked (032). An unknown one is said, and cleared.
  scanPlace(el) {
    const p = scanner.placeByCode(el.value);
    scanner.scanUi.place = p?.id || "";
    if (el.value.trim() && !p) {
      toast(t("err.placeUnknown"), true);
      el.value = "";
    } else if (p) el.value = p.code;
    // Counting: each place has its own list.
    if ($("#mode")?.value == "count") drawCount(false);
  },
  // Stock count: a number typed over what was scanned.
  countSet(el) {
    const shop = scanner.countKey(),
      v = el.value.trim();
    if (v === "" || !(+v >= 0)) return (el.value = count.load(shop).find((l) => l.id == el.dataset.id)?.n ?? 0);
    count.save(shop, count.set(count.load(shop), el.dataset.id, +v));
  },
  scanCur: () => {
    const c = $("#scur")?.value || "LAK";
    if ($("#srate")) $("#srate").value = c == "LAK" ? "" : kipPer(c);
    scanCur();
  },
};

Object.assign(A, worker.acts);
// Worker mode redraws only its own screen.
worker.setRedraw(() => (view == "work" && $("#wk") ? ($("#wk").innerHTML = workBody(state)) : render()));

// One delegated handler for every button; errors become a toast.
const run = async (fn, el) => {
  if (el.tagName == "BUTTON") el.disabled = true;
  try {
    await fn(el);
  } catch (e) {
    if (!(STALE.test(errText(e)) && reloadForUpdate())) toast(errText(e), true);
    if (isBug(e)) reportBug(e); // a mistake in the code, not a refusal: tell Rapide too
  } finally {
    if (el.tagName == "BUTTON") el.disabled = false;
  }
};
document.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el || !A[el.dataset.act]) return;
  if (!allowed(CASHIER_ACTS, el.dataset.act)) return toast(t("err.noPerm"), true);
  run(A[el.dataset.act], el);
});
document.addEventListener("input", (ev) => {
  const k = ev.target.dataset?.input;
  if (k?.startsWith("work") && k != "workPlace") return worker.input(ev.target);
  if (!allowed(CASHIER_INPUTS, k)) return;
  if (k == "scanExpiry") slashDate(ev.target, ev);
  if (["search", "expSearch", "conv", "pos", "scanExpiry", "scanBatch", "scanParty", "ordParty", "ordRate", "ordLine"].includes(k)) INPUT[k](ev.target);
});
document.addEventListener("change", (ev) => {
  const k = ev.target.dataset?.input;
  if (k == "workPlace") return worker.input(ev.target);
  if (k && !allowed(CASHIER_INPUTS, k)) return;
  if (
    ["setting", "importFile", "lang", "invFilter", "invSort", "expView", "scanMode", "scanUnit", "scanCur", "scanPlace", "countSet", "dashCur", "ordType", "ordCur", "repRange"].includes(k) ||
    (k == "conv" && ev.target.tagName == "SELECT")
  )
    run(INPUT[k], ev.target);
});
document.addEventListener("keydown", (ev) => {
  // Worker mode: a handheld scanner's code goes to the job, wherever the focus is.
  if (view == "work" && workerUi() && !$("#dlg").open && worker.wedge(ev)) return;
  if (ev.key != "Enter") return;
  const el = ev.target;
  // Worker mode's box for a code that won't scan; it keeps the focus for the next one.
  if (el.id == "wman") {
    ev.preventDefault();
    if (el.value.trim()) worker.scan(el.value);
    $("#wman")?.focus();
    return;
  }
  if (el.dataset?.input == "manualScan") {
    scanner.onScan(el.value);
    el.value = "";
  }
  // The till: a USB scanner types the code and presses Enter.
  if (el.id == "pq") {
    ev.preventDefault();
    till.addCode(el.value);
  }
  // A new order: a USB scanner types the code and presses Enter (029).
  if (el.id == "oq") {
    ev.preventDefault();
    addOrderLine(el.value, $("#o_q")?.value);
  }
  if (el.id == "ppaid" || el.id == "pdisc") {
    ev.preventDefault();
    run(A.posCharge, $("#pcharge"));
  }
  if (el.dataset?.qty) el.blur();
});

// ---------- start ----------

function storedSession() {
  try {
    const k = Object.keys(localStorage).find((x) => /^sb-.+-auth-token$/.test(x)),
      s = k && JSON.parse(localStorage[k]);
    return s?.user ? s : null;
  } catch {
    return null;
  }
}

// An invite code with its link, to send: copy it, or share on WhatsApp.
function showInvite(code, role, worker = false) {
  const link = inviteLink(code, role, worker),
    who = t(role == "cashier" ? "role.cashier" : worker ? "role.worker" : "role.staff"),
    msg = t("invite.msg", { shop: state.shop.name, role: who, url: link }),
    dlg = $("#dlg");
  dlg.innerHTML = `<div class="qrdlg"><h3>${t(role == "cashier" ? "sys.addCashier" : worker ? "sys.addWorker" : "sys.addManager")}</h3><p class="mut">${t("invite.note", {
    shop: E(state.shop.name),
    role: E(who),
  })}</p><p class="mt"><b class="code big">${E(code.slice(0, 4) + "-" + code.slice(4))}</b></p><input class="mt" readonly value="${E(link)}"><div class="row mt"><button class="b" data-act="copyInvite" data-link="${E(link)}">${t(
    "invite.copy",
  )}</button><a class="g" href="https://wa.me/?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">${t("invite.whatsapp")}</a><button class="g" data-act="closeDlg">${t(
    "btn.close",
  )}</button></div></div>`;
  dlg.showModal();
  dlg.querySelector("input").addEventListener("focus", (e) => e.target.select());
}

// Open another of this account's shops (Switch shop, Create another shop).
async function openOther(m) {
  const was = state.shopList?.find((x) => x.shops.id == state.shop?.id);
  toast(t("msg.opening", { name: m.shops.name }));
  // A sale in progress belongs to this shop: its lines are this shop's products.
  till.reset();
  // So is an order being made.
  Object.assign(ordUi, { party: "", lines: [], open: null });
  // And a warehouse job (worker mode).
  worker.reset();
  // A count in progress stays saved with its own shop; only its review closes.
  Object.assign(scanner.scanUi, { party: "", review: false });
  try {
    await store.openShop(m);
  } catch (e) {
    // Half-opened (the connection dropped): go back, so the name on screen
    // and the data under it are the same shop.
    if (was) await store.openShop(was).catch(() => {});
    throw e;
  }
  go("dash");
}

async function enter() {
  let shops;
  try {
    shops = await store.myShops();
  } catch (e) {
    // No connection: open the copy of the shop kept on this device.
    if (await store.openCached()) return;
    throw e;
  }
  // Opened from an invite link: join that shop now, and open it. Someone
  // already in a shop is asked first: a link from a stranger must not move a
  // cashier into a look-alike shop with someone else's bank QR.
  const code = store.configured && pendingJoin();
  if (code) clearJoin();
  if (code && (!shops.length || confirm(t("ask.join", { code: code.slice(0, 4) + "-" + code.slice(4) })))) {
    try {
      const id = await store.joinShop(code);
      localStorage["rapidewms.lastShop." + state.user?.id] = id;
      shops = await store.myShops();
      toast(t("msg.joined", { shop: shops.find((x) => x.shops.id == id)?.shops.name || "" }));
    } catch (e) {
      toast(errText(e), true);
    }
  }
  if (!shops.length) return showCreateShop(enter);
  state.shopList = shops; // for "Switch shop" in Shop & backup
  // This account's last shop on this device (two people can share a till).
  const last = localStorage["rapidewms.lastShop." + state.user?.id],
    m = shops.find((x) => x.shops.id == last) || shops[0];
  localStorage.removeItem("lastShop"); // the old device-wide key, no longer read
  await store.openShop(m);
  if (view == "rep") refreshRates();
}

const tick = () => {
  const d = new Date();
  for (const e of document.querySelectorAll(".clkt")) e.textContent = fDateTime(d);
};
applyStatic();
showTheme();
tick();
setInterval(tick, 1000);

if (!store.configured) {
  // No Supabase keys in .env: run the in-browser demo backend.
  state.user = { id: "local", email: t("auth.localUser") };
  enter().catch((e) => toast(errText(e), true));
} else {
  // A password-reset link arrives as #type=recovery and carries a real session,
  // so without this guard the app would walk straight past the new-password
  // screen. Read the hash now: supabase-js clears it once it has parsed it.
  let recovering = /type=recovery/.test(location.hash),
    asked = false;
  store.sb.auth.onAuthStateChange((ev, session) => {
    if (ev == "PASSWORD_RECOVERY") recovering = true;
    if (!session) recovering = false; // expired or already-used link
    if (recovering) {
      if (asked) return; // the form is already on screen; don't wipe it
      asked = true;
      return showNewPassword(async () => {
        recovering = false;
        state.user = session.user;
        try {
          await enter();
        } catch (e) {
          toast(errText(e), true);
        }
      });
    }
    // Supabase advises not awaiting its calls inside this callback.
    setTimeout(async () => {
      // Offline with a login that needs renewing: supabase-js can't renew it
      // without the network and reports no session, but it is still stored.
      // Work from it; it is renewed when the network returns.
      if (!session && !navigator.onLine && ev != "SIGNED_OUT") session = storedSession();
      if (!session) {
        // The next person to sign in on this till starts with an empty sale
        // (also the one kept for a reload: cleared while the shop is known).
        till.clear();
        Object.assign(state, { user: null, shop: null, items: [], orders: [], orderLines: [], movements: [] });
        Object.assign(ordUi, { party: "", lines: [], open: null });
        Object.assign(scanner.scanUi, { party: "", review: false });
        worker.reset();
        await scanner.cam(false);
        return showAuth("in", takeLinkError() ? t("auth.linkExpired") : "");
      }
      if (state.user?.id == session.user.id && state.shop) return;
      state.user = session.user;
      try {
        await enter();
      } catch (e) {
        toast(errText(e), true);
      }
    });
  });
}
