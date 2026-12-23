// Tells Rapide when the app breaks on a shop's device (042_client_errors.sql):
// crashes nobody caught, and bugs inside a button's action (main.js `run`
// shows those as a toast, so they never reach the browser's error event).
// Only the error text, the screen (#pos…), the app version and the browser
// are sent: no products, customers or money. Rapide admins see them on Admin.

// After an update, an older open copy can't load the files it asks for; main.js
// reloads into the new version. Not a bug.
export const STALE = /dynamically imported module|Importing a module script failed|Failed to fetch dynamically/i;

// Noise that isn't the app's: browser extensions, a harmless browser warning,
// a network that dropped, the stale update above.
const NOISE = /ResizeObserver loop|^Script error\.?$|Failed to fetch|NetworkError|Load failed|network request failed/i;
export const isNoise = (msg, source = "") =>
  !msg || NOISE.test(msg) || STALE.test(msg) || /^(chrome|moz|safari(-web)?)-extension:/.test(source);

/** A mistake in the code (not a refusal from the server, which carries an i18n code). */
export const isBug = (e) =>
  !!e && !e.code && [TypeError, ReferenceError, RangeError, SyntaxError].some((T) => e instanceof T) && !isNoise(e.message);

/** send(report) → Promise. Same message once per session, at most `max`; offline, up to `held` wait for the network. */
export function makeReporter(send, { max = 20, held = 10, online = () => true } = {}) {
  const seen = new Set(),
    waiting = [];
  let sent = 0;
  const go = (r) => {
    sent++;
    Promise.resolve(send(r)).catch(() => {}); // a failing report must not cause another
  };
  return {
    report(r) {
      if (isNoise(r.message, r.source) || seen.has(r.message) || seen.size >= max) return false;
      seen.add(r.message);
      if (online()) go(r);
      else if (waiting.length < held) waiting.push(r);
      return true;
    },
    /** The network is back: send what waited. */
    flush() {
      waiting.splice(0).forEach(go);
    },
    get sent() {
      return sent;
    },
  };
}

// The main file's name carries a hash of the build (index-D_8LH-RQ.js): that is the version.
const version = () => (import.meta.url.match(/index-([\w-]+)\.js/) || [])[1] || "dev";

/** Catches errors on this page and sends them with send(fields). Returns report(error) for caught ones. */
export function startReporting(send, shopId) {
  const rep = makeReporter(send, { online: () => navigator.onLine });
  const report = (e, source = "") => {
    const message = String((e && e.message) || e || "").slice(0, 300);
    rep.report({
      message,
      source,
      shop: shopId(),
      version: version(),
      screen: location.hash.split("?")[0].slice(0, 40),
      stack: String(e?.stack || "").slice(0, 2000),
      browser: navigator.userAgent.slice(0, 200),
    });
  };
  addEventListener("error", (ev) => report(ev.error || ev.message, ev.filename || ""));
  addEventListener("unhandledrejection", (ev) => report(ev.reason));
  addEventListener("online", () => rep.flush());
  return report;
}
