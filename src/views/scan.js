import { E } from "../lib/util.js";
import { t } from "../i18n/index.js";
import { scanUi } from "../scanner.js";
import { cashierUi, isOwner } from "../data/store.js";
import { CUR, SIGN } from "../lib/rates.js";

export default function scan() {
  // Cashier mode: look up only; receiving and shipping need a manager.
  const ro = cashierUi();
  return `<div class="card"><div class="row"><select id="mode" data-input="scanMode">${ro ? "" : `<option value="in">${t(
    "scan.in",
  )}</option><option value="out">${t("scan.out")}</option>`}<option value="look">${t(
    "scan.look",
  )}</option></select><input id="sq"${ro ? " hidden" : ""} type="number" min="1" value="1" placeholder="${E(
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
  )}" data-input="manualScan"><div id="res" class="mt"></div></div>`;
}
