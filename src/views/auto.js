import { E, num } from "../lib/util.js";
import { t } from "../i18n/index.js";

export default function auto(s) {
  const lo = s.items.filter((i) => +i.qty < +i.min_qty);
  // The rules themselves (low-stock alert, auto-reorder) are on Settings.
  return `<div class="card"><p>${t(s.settings.auto_reorder ? "auto.isOn" : "auto.isOff")}</p><p class="mut mt"><a href="#settings">${t("auto.change")} →</a></p></div><div class="card ts"><h3>${t("auto.belowMin", { n: lo.length })}</h3><table>${
    lo
      .map(
        (i) =>
          `<tr><td><b>${E(i.sku)}</b></td><td>${E(i.name)}</td><td class="warn">${num(i.qty)} / ${num(
            i.min_qty,
          )}</td></tr>`,
      )
      .join("") || `<tr><td class="mut">${t("auto.nothingLow")}</td></tr>`
  }</table></div>`;
}
