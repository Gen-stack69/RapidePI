// Settings: how the shop works, in one place (7 Dec). Selling, stock, alerts,
// exchange rates, and what this device does (language, light / dark, receipt
// paper, notifications). The owner changes them; a manager sees them greyed
// out. Cashiers have no Settings page (their language is on Account).
// Every switch is a data-input="setting" box, saved by main.js setting().
import { E } from "../lib/util.js";
import { t, lang, LANGS } from "../i18n/index.js";
import { isOwner } from "../data/store.js";
import { describe, tillQr, qrSvg } from "../lib/payqr.js";
import { SIGN, shopRates, internetKipPer } from "../lib/rates.js";
import { SOON_DAYS } from "../lib/expiry.js";
import { paper } from "../lib/receipt.js";
import { themeNow } from "../lib/theme.js";
import * as store from "../data/store.js";

const own = () => (isOwner() ? "" : " disabled");
// A tick box and the line under it saying what it does.
const tick = (s, key, label, note) =>
  `<label class="chk mt"><input type="checkbox" data-input="setting" data-key="${key}"${s.settings[key] ? " checked" : ""}${own()}> ${t(label)}</label>${
    note ? `<p class="mut">${t(note)}</p>` : ""
  }`;
const card = (title, sub, body) => `<div class="card"><h3>${t(title)}${sub ? `<small>${t(sub)}</small>` : ""}</h3>${body}</div>`;

// 1. Selling: VAT, expired stock at the till, the bank QR for transfers.
function selling(s) {
  return card(
    "set.selling",
    "",
    `<label class="mt">${t("sys.vatRate")}<input type="number" min="0" max="100" step="any" data-input="setting" data-key="vat_rate" data-num="1" value="${E(
      s.settings.vat_rate ?? 10,
    )}"${own()}></label><p class="mut">${t("sys.vatNote")}</p>${tick(s, "sell_expired", "sys.sellExpired", "sys.sellExpiredNote")}${payQr(s)}`,
  );
}

// The shop's bank QR, which the till shows for transfer payments. Owner only:
// a manager never sees it, so payments can't be pointed at another account
// (the database refuses that too).
function payQr(s) {
  if (!isOwner()) return "";
  const qr = s.settings.pay_qr;
  if (!qr)
    return `<h4 class="mt">${t("sys.payQr")}</h4><p class="mut">${t("sys.payQrNote")}</p><div class="row mt"><button class="g" data-act="payQrSet">${t(
      "sys.payQrAdd",
    )}</button></div>`;
  const d = describe(qr),
    on = s.settings.pay_qr_amount !== false,
    sample = tillQr(qr, 1000, on);
  return `<h4 class="mt">${t("sys.payQr")}</h4><div class="payqr-set"><div class="payqr sm">${qrSvg(sample.text)}</div><div><p>${
    d.merchant ? `<b>${E(d.merchant)}</b>` : t("sys.payQrSaved")
  }</p><p class="mut">${t(d.amountable ? "sys.payQrAmountable" : "sys.payQrStatic")}</p>${
    d.amountable
      ? `<label class="chk mt"><input type="checkbox" data-input="setting" data-key="pay_qr_amount"${on ? " checked" : ""}> ${t("sys.payQrPutAmount")}</label>`
      : ""
  }</div></div><p class="mut mt">${t("sys.payQrTest")}</p><div class="row mt"><button class="g" data-act="payQrSet">${t(
    "sys.payQrChange",
  )}</button><button class="g" data-act="payQrDel">${t("sys.payQrDel")}</button></div>`;
}

// 2. Stock: deliveries checked first (036), and when a date counts as soon.
function stock(s) {
  return card(
    "set.stock",
    "",
    `${tick(s, "check_deliveries", "dlv.setting", "dlv.settingNote")}<label class="mt">${t("exp.warnMe")}<select data-input="setting" data-key="expiry_days" data-num="1"${own()}>${[7, 30, 60]
      .map((n) => `<option value="${n}"${n == SOON_DAYS ? " selected" : ""}>${t("exp.before." + n)}</option>`)
      .join("")}</select></label><p class="mut">${t("set.expiryNote")}</p>`,
  );
}

// 2b. The manager PIN (039): asked before stock is written off or taken out
// by hand, and before a delivery is approved short or above the amount. The
// owner switches it on; owners and managers each set their own PIN here.
function pin(s) {
  const on = !!s.settings.pin_on,
    mine = store.myPin();
  return card(
    "pin.title",
    "",
    `${tick(s, "pin_on", "pin.setting", "pin.settingNote")}${
      on
        ? `<label class="mt">${t("pin.over")}<input type="number" min="0" step="any" inputmode="numeric" data-input="setting" data-key="pin_over" data-num="1" data-empty="null" value="${E(
            s.settings.pin_over ?? "",
          )}" placeholder="${E(t("pin.overPh"))}"${own()}></label><p class="mut">${t("pin.overNote")}</p>`
        : ""
    }<h4 class="mt">${t("pin.mine")}</h4><p class="${mine ? "mut" : on ? "warn" : "mut"}">${t(mine ? "pin.mineSet" : on ? "pin.mineNeeded" : "pin.mineNone")}</p><div class="row mt"><button class="g" data-act="setMyPin">${t(
      mine ? "pin.change" : "pin.set",
    )}</button></div>`,
  );
}

// 3. Alerts and automation.
const alerts = (s) => card("set.alerts", "", `${tick(s, "low_alert", "auto.low_alert", "")}${tick(s, "auto_reorder", "auto.auto_reorder", "set.reorderNote")}`);

// 4. Exchange rates: kip per 1 baht / dollar / yuan, which costs in another
// currency, deliveries and the dashboard use. Empty: today's internet rate
// (shown as the placeholder).
function rates() {
  const r = shopRates(),
    old = r.at && (Date.now() - new Date(r.at + "T00:00:00")) / 864e5 > 7;
  return card(
    "sys.rates",
    "",
    `<p class="mut">${t("sys.ratesNote")}</p><div class="row mt">${["THB", "USD", "CNY"]
      .map(
        (c) =>
          `<label style="flex:1 1 140px">${SIGN[c]} 1 ${c} = ₭<input type="number" min="0" step="any" inputmode="decimal" id="rate_${c}" value="${E(
            r[c] || "",
          )}" placeholder="${E(String(internetKipPer(c)))}"${own()}></label>`,
      )
      .join("")}</div><label class="mt">${t("sys.ratesAt")}<input type="date" id="rate_at" value="${E(r.at || "")}"${own()}></label>${
      old ? `<p class="warn">${t("sys.ratesOld")}</p>` : ""
    }<p class="mut">${t("sys.ratesEmpty")}</p>${isOwner() ? `<div class="row mt"><button class="b" data-act="saveRates">${t("btn.save")}</button></div>` : ""}`,
  );
}

// 5. This device: kept on this phone or computer only, so anyone may change it.
function device() {
  const seg = (act, key, now, opts) =>
    `<div class="row seg mt" role="group">${opts
      .map(([v, label]) => `<button type="button" class="g${v == now ? " on" : ""}" data-act="${act}" data-${key}="${v}" aria-pressed="${v == now}">${label}</button>`)
      .join("")}</div>`;
  return card(
    "set.device",
    "set.deviceSub",
    `<label class="mt">${t("sys.lang")}<select data-input="lang">${LANGS.map(
      ([c, n]) => `<option value="${c}" ${c == lang() ? "selected" : ""}>${n}</option>`,
    ).join("")}</select></label><p class="mt">${t("set.theme")}</p>${seg("themeSet", "v", themeNow(), [
      ["light", "☀ " + t("set.light")],
      ["dark", "☾ " + t("set.dark")],
    ])}<p class="mt">${t("rc.paper")}</p>${seg("paperSet", "p", paper(), [
      ["58", t("rc.mm", { n: 58 })],
      ["80", t("rc.mm", { n: 80 })],
    ])}${
      "Notification" in window
        ? Notification.permission == "granted"
          ? `<p class="mut mt">${t("set.notesOn")}</p>`
          : `<div class="row mt"><button class="g" data-act="allowNotes">${t("exp.allowNotes")}</button></div>`
        : ""
    }`,
  );
}

export default function settings(s) {
  return `${isOwner() ? "" : `<div class="card"><p class="mut">${t("set.ownerOnly")}</p></div>`}${selling(s)}${stock(s)}${pin(s)}${alerts(s)}${rates()}${device()}`;
}
