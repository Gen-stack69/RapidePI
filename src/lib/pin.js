// The manager PIN (039): with the shop's setting on, the signed-in owner or
// manager types their own PIN before stock is written off, taken out by hand,
// or a delivery is approved short or above the shop's amount. It proves the
// person at the screen is the account holder (a shared till phone).
//
// The PIN is never kept: only a salted PBKDF2-SHA-256 hash (user_pins), which
// this device also keeps, so the check works offline. For deliveries a right
// PIN is remembered on this device for REMEMBER ms (write-offs ask every time);
// TRIES wrong ones lock it for LOCK ms.
// Pure apart from crypto and the small per-user store passed in (localStorage
// in the app, a Map in the unit tests).

export const REMEMBER = 5 * 60e3,
  TRIES = 5,
  LOCK = 5 * 60e3,
  ITERATIONS = 200000;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));

async function derive(pin, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(pin)), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unhex(salt), iterations }, key, 256));
}

/** 4 to 6 digits. */
export const validPin = (pin) => /^\d{4,6}$/.test(String(pin ?? ""));

/** What is kept for a new PIN: { salt, hash, iterations }. */
export async function makePin(pin, iterations = ITERATIONS) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await derive(pin, salt, iterations), iterations };
}

/** Whether pin matches what was kept (rec from makePin). */
export async function checkPin(pin, rec) {
  if (!rec?.salt || !rec.hash || !validPin(pin)) return false;
  const got = await derive(pin, rec.salt, rec.iterations);
  // compare every character, so the time taken says nothing
  let diff = got.length ^ rec.hash.length;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ (rec.hash.charCodeAt(i) || 0);
  return diff == 0;
}

/** Does this action need the PIN? kind: "out" (write-off, taking stock out)
 * or "approve" (a delivery: short = fewer good than delivered, value = what
 * the good ones cost, in kip). settings: the shop's (pin_on, pin_over). */
export function needsPin(settings, kind, { short = false, value = 0 } = {}) {
  if (!settings?.pin_on) return false;
  if (kind != "approve") return true;
  const over = settings.pin_over;
  return short || (over != null && over !== "" && +value >= +over);
}

/** Is the PIN checked this time? When the action needs it, and also whenever
 * one was typed: a wrong PIN is never let through, even where none is needed
 * (a complete, cheap delivery), or typing any number would look like it worked. */
export const pinChecked = (settings, kind, ctx, typed) => needsPin(settings, kind, ctx) || String(typed ?? "").trim() != "";

// ---------- this device: remembered, wrong tries ----------
// box: { get(k), set(k, v) } for one user (see deviceBox in main.js).

/** Remembered: a right PIN within REMEMBER, for delivery approvals only. A
 * write-off or taking stock out asks every time: stock leaves with no money
 * in, the usual way loss is hidden, and a delivery approved a minute ago must
 * not let whoever picks the phone up next write stock off. */
export const remembered = (box, kind, now = Date.now()) => kind == "approve" && +(box.get("okUntil") || 0) > now;
/** Minutes still locked after too many wrong tries, or 0. */
export const lockedFor = (box, now = Date.now()) => Math.max(0, Math.ceil((+(box.get("lockedUntil") || 0) - now) / 60e3));

/** Check a typed PIN on this device: "ok", "wrong" (box.get("tries") left),
 * "locked", or "none" (no PIN set yet). */
export async function tryPin(box, rec, pin, now = Date.now()) {
  if (!rec) return "none";
  if (lockedFor(box, now)) return "locked";
  if (await checkPin(pin, rec)) {
    box.set("tries", 0);
    box.set("okUntil", now + REMEMBER);
    return "ok";
  }
  const tries = +(box.get("tries") || 0) + 1;
  if (tries >= TRIES) {
    box.set("tries", 0);
    box.set("lockedUntil", now + LOCK);
    return "locked";
  }
  box.set("tries", tries);
  return "wrong";
}
/** Wrong tries left before the lock. */
export const triesLeft = (box) => TRIES - +(box.get("tries") || 0);
/** Forget a remembered PIN (signing out, a new PIN). */
export const forget = (box) => box.set("okUntil", 0);
