// Asking for the manager PIN (039) inside a form: a PIN field when the action
// may need it, and the check, run in the form's own check before anything is
// saved. What needs it and how the PIN is checked is in lib/pin.js.
import { state } from "./data/state.js";
import * as store from "./data/store.js";
import { t } from "./i18n/index.js";
import { fmt } from "./lib/util.js";
import { pinChecked, validPin, tryPin, remembered, lockedFor, triesLeft } from "./lib/pin.js";

// What this device remembers for the signed-in person (right PIN, wrong tries).
export function pinBox() {
  const k = "rapidewms.pinState." + state.user?.id;
  const read = () => {
    try {
      return JSON.parse(localStorage[k] || "{}");
    } catch {
      return {};
    }
  };
  return {
    get: (n) => read()[n],
    set: (n, v) => {
      try {
        localStorage[k] = JSON.stringify({ ...read(), [n]: v });
      } catch {}
    },
  };
}

/** The PIN field, or none: the setting is off, the PIN was typed in the last
 * minutes, or (a write-off, taking stock out) it isn't needed. kind: "out" | "approve". */
export function pinField(kind) {
  const s = state.settings;
  if (!s?.pin_on || remembered(pinBox())) return [];
  const hint =
    kind == "approve"
      ? s.pin_over != null && s.pin_over !== ""
        ? t("pin.hintApproveOver", { amount: fmt(s.pin_over) })
        : t("pin.hintApprove")
      : t("pin.hintOut");
  return [{ k: "pin", label: t("pin.label"), type: "pin", hint }];
}

/** "" when the action may go ahead, else what to say (the form stays open).
 * v: the form's values; ctx: { short, value } for a delivery. */
export async function pinCheck(v, kind, ctx = {}) {
  // a PIN typed is always checked, even where none is needed
  if (!pinChecked(state.settings, kind, ctx, v.pin)) return "";
  const box = pinBox();
  if (remembered(box)) return "";
  const rec = store.myPin();
  if (!rec) return t("pin.setFirst");
  const locked = lockedFor(box);
  if (locked) return t("pin.locked", { n: locked });
  const pin = String(v.pin ?? "").trim();
  if (!validPin(pin)) return t(kind == "approve" ? "pin.neededApprove" : "pin.type");
  const r = await tryPin(box, rec, pin);
  if (r == "ok") return "";
  if (r == "locked") return t("pin.locked", { n: lockedFor(box) });
  return t("pin.wrong", { n: triesLeft(box) });
}
