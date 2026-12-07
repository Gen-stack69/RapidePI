import { E, dateText } from "../lib/util.js";
import { t, locale, fDateTime } from "../i18n/index.js";
import { SETS } from "../lib/export.js";
import { DATED, repRange } from "../lib/range.js";
import { usesPlaces } from "../scanner.js";

import { CUR, kipPer, fetchRates, rateInfo } from "../lib/rates.js";

const opts = (sel) => CUR.map((c) => `<option ${c == sel ? "selected" : ""}>${c}</option>`).join("");

export function conv() {
  const a = +document.querySelector("#c_a").value || 0,
    f = document.querySelector("#c_f").value,
    tc = document.querySelector("#c_t").value,
    v = (a * kipPer(f)) / kipPer(tc);
  // One kip is a few hundred-thousandths of a dollar, so two decimal places
  // would print the default view of this converter as "1 LAK = 0 USD" and look
  // broken. Below one unit, show significant digits instead.
  const digits = v && Math.abs(v) < 1 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 2 };
  document.querySelector("#c_r").textContent =
    `${a.toLocaleString(locale())} ${f} = ${v.toLocaleString(locale(), digits)} ${tc}`;
}

export async function refreshRates() {
  const m = (s) => {
    const e = document.querySelector("#c_m");
    if (e) e.textContent = s;
  };
  if (await fetchRates()) {
    m(t("rep.updated", { t: fDateTime(new Date()) }));
    if (document.querySelector("#c_r")) conv();
  } else m(t("rep.offlineRates"));
}

export default function rep(s) {
  // The set keys stay English: they index sets() in lib/export.js.
  const val = s.items.reduce((a, i) => a + i.qty * i.cost, 0);
  // Stock by place (033): once the shop has places besides its first site.
  // From / To for sales, movements and orders, within the 30 days this device keeps.
  const r = repRange(),
    day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
    today = day(new Date()),
    first = day(new Date(Date.now() - 30 * 864e5)),
    box = (k, v) =>
      `<label>${t("rep." + k)}<input type="date" data-input="repRange" data-k="${k}" value="${E(v)}" min="${first}" max="${today}"></label>`;
  return `<div class="card"><h3>${t("rep.export")}</h3><div class="row mt">${box("from", r.from)}${box("to", r.to)}</div><p class="mut">${t(
    "rep.rangeNote",
    { sets: DATED.map((k) => t("rep.set." + k)).join(", ") },
  )}</p>${SETS.filter((k) => k != "Places" || usesPlaces())
    .map(
      (k) =>
        `<div class="row mt"><b style="flex:1 1 120px">${t("rep.set." + k)}${DATED.includes(k) && (r.from || r.to) ? ` <small class="mut">📅</small>` : ""}</b>${["pdf", "print", "xlsx", "csv"]
          .map(
            (f) =>
              `<button class="g" data-act="export" data-set="${k}" data-fmt="${f}">${{ pdf: "PDF", print: t("rep.print"), xlsx: "Excel", csv: "CSV" }[f]}</button>`,
          )
          .join("")}</div>`,
    )
    .join("")}<p class="mut mt">${t("rep.note")}</p></div>
<div class="card"><h3>${t(
    "rep.conv",
  )}</h3><div class="row mt"><input id="c_a" type="number" value="1" data-input="conv"><select id="c_f" data-input="conv">${opts(
    "LAK",
  )}</select><select id="c_t" data-input="conv">${opts(
    "USD",
  )}</select></div><h2 id="c_r" class="mt"></h2><p class="mut mt">${t("rep.stockValue", {
    v: E(CUR.map((c) => c + " " + Math.round(val / kipPer(c)).toLocaleString(locale())).join(" · ")),
  })}</p><button class="g mt" data-act="rates">${t(
    "rep.refresh",
  )}</button> <span class="mut" id="c_m"></span><p class="mut mt">${
    rateInfo("THB").source == "bcel" ? t("rep.ratesBcel", { d: rateInfo("THB").at ? dateText(rateInfo("THB").at) : "—" }) : t("rep.ratesNet")
  }</p></div>`;
}
