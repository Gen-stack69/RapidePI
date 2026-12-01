// Exchange rates. Two sources:
//   - the shop's own rates: BCEL's sell rate, typed by the owner in Shop &
//     backup (settings.rates.bcel = { THB, USD, CNY, at }), shared by every
//     device. Lao accountants convert supplier costs at the bank's sell rate.
//   - today's internet rates (per 1 USD), kept on the device so they work
//     offline: the fallback for a currency the owner hasn't set.
// Rates saved before 39c4e41 (settings.rates.THB…) are not read: stale.
import { state } from "../data/state.js";

export const CUR = ["LAK", "THB", "USD", "CNY"];
export const SIGN = { LAK: "₭", THB: "฿", USD: "$", CNY: "¥" };
export const R = { USD: 1, LAK: 21700, THB: 35, CNY: 7.1 };
try {
  Object.assign(R, JSON.parse(localStorage.rates));
} catch {}

/** The shop's BCEL sell rates: { THB, USD, CNY, at }. */
export const shopRates = () => state.settings?.rates?.bcel || {};
/** Today's internet rate, rounded the way a bank writes it. */
export const internetKipPer = (cur) => (cur == "LAK" ? 1 : Math.round((R.LAK / R[cur]) * 100) / 100);
/** Kip per 1 unit of `cur`: the shop's BCEL sell rate, else today's internet rate. */
export function kipPer(cur) {
  if (cur == "LAK") return 1;
  const own = +shopRates()[cur];
  return own > 0 ? own : internetKipPer(cur);
}
/** Which rate kipPer() uses: { rate, source: "bcel" | "internet", at }. */
export function rateInfo(cur) {
  const own = +shopRates()[cur];
  return own > 0 ? { rate: own, source: "bcel", at: shopRates().at || null } : { rate: internetKipPer(cur), source: "internet", at: null };
}

/** Fetch today's internet rates. Returns false with no connection. */
export async function fetchRates() {
  try {
    const j = await (await fetch("https://open.er-api.com/v6/latest/USD")).json();
    ["LAK", "THB", "CNY"].forEach((c) => (R[c] = j.rates[c]));
    localStorage.rates = JSON.stringify(R);
    return true;
  } catch {
    return false;
  }
}
