import { E, num } from "../lib/util.js";
import { t, tn } from "../i18n/index.js";
import * as count from "../lib/count.js";
import { scanUi, usesPlaces, countKey, countSys, countPlace, checkOn } from "../scanner.js";
import { cashierUi, isOwner, state } from "../data/store.js";
import { dt, dateText } from "../lib/util.js";
import { whoShort } from "../lib/report.js";
import { CUR, SIGN } from "../lib/rates.js";

// Names typed before on orders and scans, newest first, for the supplier /
// customer box (031).
function partyNames() {
  const seen = new Set();
  return [...state.movements, ...state.orders.filter((o) => !o.auto)]
    .filter((x) => x.party?.trim())
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map((x) => x.party.trim())
    .filter((p) => !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase()))
    .slice(0, 50);
}

export default function scan() {
  // Cashier mode: look up only; receiving and shipping need a manager. When
  // the shop checks deliveries (036), a cashier may scan goods onto the list.
  const cash = cashierUi(),
    ro = cash && !checkOn();
  if (cash && !ro && scanUi.mode != "in" && scanUi.mode != "look") scanUi.mode = "in";
  // The mode chosen stays through a redraw (after Apply, a sale on another till…).
  const opt = (k, label) => `<option value="${k}"${k == scanUi.mode ? " selected" : ""}>${t(label)}</option>`;
  return `<div class="card"><div class="row"><select id="mode" data-input="scanMode">${
    ro ? "" : opt("in", checkOn() ? "dlv.scanIn" : "scan.in") + (cash ? "" : opt("out", "scan.out") + opt("count", "scan.count"))
  }${opt("look", "scan.look")}</select><input id="sq"${ro ? " hidden" : ""} type="number" min="1" value="1" placeholder="${E(
    t("scan.qtyPer"),
  )}"><select id="su"${ro ? " hidden" : ""} data-input="scanUnit" aria-label="${E(t("scan.countAs"))}">${["auto", "unit", "box"]
    .map((k) => `<option value="${k}"${k == scanUi.unit ? " selected" : ""}>${t("scan.u." + k)}</option>`)
    .join("")}</select></div><label class="mt" id="sexpl">${t("scan.expBox")}<span class="tools"><input id="sexp" data-input="scanExpiry" autocomplete="off" inputmode="numeric" placeholder="${E(
    t("f.expiryPh"),
  )}"><button type="button" class="g" data-act="readDate" data-for="sexp">${t(
    "btn.readDate",
  )}</button></span><small class="said"></small></label><label class="mt" id="sbatchl">${t("f.batch")}<input id="sbatch" data-input="scanBatch" autocomplete="off" placeholder="${E(
    t("scan.batchPh"),
  )}"></label>${
    // Who the goods came from (in) or go to (out), kept for the next scans (031).
    ro
      ? ""
      : `<label class="mt" id="spartyl"><span id="spartyt">${t("scan.supplier")}</span><input id="sparty" data-input="scanParty" list="parties" maxlength="200" autocomplete="off" value="${E(
          scanUi.party,
        )}" placeholder="${E(t("scan.partyPh"))}"></label><datalist id="parties">${partyNames()
          .map((p) => `<option value="${E(p)}"></option>`)
          .join("")}</datalist>${cash ? "" : placeBox()}`
  }${
    // What one unit of this delivery cost (026): the owner's, kept for the
    // next scans of the same product like the batch no.
    isOwner()
      ? `<label class="mt" id="scostl">${t("scan.cost")}<span class="tools"><select id="scur" data-input="scanCur" aria-label="${E(t("f.recvCur"))}">${CUR.map(
          (c) => `<option value="${c}">${c == "LAK" ? "₭" : SIGN[c]} ${c}</option>`,
        ).join("")}</select><input id="scost" type="number" min="0" step="any" inputmode="decimal" autocomplete="off" placeholder="${E(
          t("scan.costPh"),
        )}"></span></label><label class="mt" id="sratel" hidden>${t("f.recvRate")}<input id="srate" type="number" min="0" step="any" inputmode="decimal" autocomplete="off"></label>`
      : ""
  }<div class="row mt"><button class="b" data-act="camOn">${t(
    "scan.camOn",
  )}</button><button class="g" data-act="camOff">${t(
    "scan.camOff",
  )}</button></div><p class="mut mt">${t("scan.anyAngle")}</p><div id="rd"></div><input id="man" class="mt" placeholder="${E(
    t("scan.manual"),
  )}" data-input="manualScan">${cash ? "" : `<div id="cnt" class="mt">${countPanel()}</div>`}<div id="res" class="mt"></div></div>${waitingCard()}`;
}

// Deliveries waiting to be checked (036), oldest first: what, how many, from
// whom, who scanned it. Owners and managers approve them.
function waitingCard() {
  const W = state.waiting.filter((w) => w.status == "waiting").sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  if (!W.length) return "";
  return `<div class="card ts" id="waitlist"><h3>${t("dlv.title")}<small>${t("dlv.sub")}</small></h3><table class="rt">${W.map((w) => {
    const it = state.items.find((i) => i.id == w.item_id),
      who = whoShort(state, w.created_by);
    return `<tr><td class="nm" data-l="${E(t("cnt.product"))}"><span class="v"><b>${E(it?.sku || "?")}</b> ${E(it?.name || "")}${
      w.pending ? ` <span class="tag wait">${t("sync.tag")}</span>` : ""
    }</span></td><td data-l="${E(t("th.qty"))}" class="warn"><b>+${num(w.qty)}</b></td><td data-l="${E(t("dlv.details"))}"><small>${[
      w.expiry ? E(dateText(w.expiry)) : "",
      w.batch ? E(w.batch) : "",
      w.party ? E(w.party) : "",
      dt(w.created_at) + (who ? " · " + E(who) : ""),
    ]
      .filter(Boolean)
      .join(" · ")}</small></td><td class="act">${
      cashierUi() ? "" : `<button class="b" data-act="deliveryApprove" data-id="${E(w.client_id)}">${t("dlv.check")}</button>`
    }</td></tr>`;
  }).join("")}</table></div>`;
}

// Where the stock goes into or comes from (032): typed, picked, or a shelf
// spot's code scanned. Only once the shop has places besides its first site.
function placeBox() {
  if (!usesPlaces()) return "";
  const live = state.locations.filter((l) => !l.retired_at),
    now = live.find((l) => l.id == scanUi.place);
  return `<label class="mt" id="splacel">${t("scan.place")}<input id="splace" data-input="scanPlace" list="placeList" maxlength="40" autocomplete="off" value="${E(
    now?.code || "",
  )}" placeholder="${E(t("scan.placePh"))}"></label><datalist id="placeList">${live
    .map((l) => `<option value="${E(l.code)}">${E(l.name || "")}</option>`)
    .join("")}</datalist>`;
}

/** Stock count: the list being counted, or its review before applying. */
export function countPanel() {
  const rows = state.shop ? count.diffs(count.load(countKey()), state.items, countSys()) : [],
    name = (it) => `<b>${E(it.sku)}</b> ${E(it.name)}`,
    // Counting one shelf (033): said on top, and how it is applied.
    pl = countPlace(),
    where = pl ? `<p class="mt"><span class="tag">📍 ${t("cnt.atPlace", { code: E(pl.code) })}</span></p>` : "";
  if (scanUi.review && rows.length) {
    const fix = rows.filter((r) => r.diff).length;
    return `<h3>${t("cnt.reviewTitle")}</h3>${where}<div class="ts"><table class="rt"><thead><tr><th>${t("cnt.product")}</th><th>${t(
      "cnt.sys",
    )}</th><th>${t("cnt.counted")}</th><th>${t("cnt.diff")}</th></tr></thead><tbody>${rows
      .map(
        (r) =>
          `<tr><td class="nm" data-l="${E(t("cnt.product"))}"><span class="v">${name(r.item)}</span></td><td data-l="${E(t("cnt.sys"))}">${num(
            r.sys,
          )}</td><td data-l="${E(t("cnt.counted"))}">${num(r.counted)}</td><td data-l="${E(t("cnt.diff"))}" class="${
            r.diff < 0 ? "out" : r.diff > 0 ? "in" : "mut"
          }"><b>${r.diff < 0 ? "−" + num(-r.diff) : r.diff > 0 ? "+" + num(r.diff) : "✓"}</b></td></tr>`,
      )
      .join("")}</tbody></table></div><p class="mt">${fix ? tn("cnt.toFix", fix) : t("cnt.same")}</p><p class="mut">${t(
      "cnt.limit",
    )}</p>${pl ? `<p class="mut">${t("cnt.placeLimit")}</p>` : ""}<div class="row mt"><button class="b" data-act="countApply">${t("cnt.apply")}</button><button class="g" data-act="countBack">${t(
      "cnt.back",
    )}</button></div>`;
  }
  return `${where}<p class="mut">${t("cnt.help")}</p>${
    rows.length
      ? `<div class="ts"><table class="rt"><thead><tr><th>${t("cnt.product")}</th><th>${t("cnt.counted")}</th></tr></thead><tbody>${rows
          .map(
            (r) =>
              `<tr><td class="nm" data-l="${E(t("cnt.product"))}"><span class="v">${name(r.item)}</span></td><td data-l="${E(
                t("cnt.counted"),
              )}"><span class="cntq"><input type="number" min="0" step="any" inputmode="decimal" data-input="countSet" data-id="${E(
                r.item.id,
              )}" value="${r.counted}" aria-label="${E(t("cnt.counted"))}"><button class="g" data-act="countDel" data-id="${E(
                r.item.id,
              )}" aria-label="${E(t("cnt.del"))}" title="${E(t("cnt.del"))}">✕</button></span></td></tr>`,
          )
          .join("")}</tbody></table></div><div class="row mt"><button class="b" data-act="countReview">${tn(
          "cnt.review",
          rows.length,
        )}</button><button class="g" data-act="countClear">${t("cnt.clear")}</button></div>`
      : `<p class="mt">${t("cnt.empty")}</p>`
  }`;
}
