// Shared in-memory state for the current shop, used by both backends.
export const state = {
  user: null, // { id, email }
  shop: null, // { id, name, plan, plan_until }
  role: null, // 'owner' | 'staff' (shown as Manager) | 'cashier'
  settings: { low_alert: true, auto_reorder: false, vat_rate: 10, expiry_days: 30, rates: {} },
  items: [],
  packs: [], // bigger units of a product: { id, item_id, name, size (null: not counted yet), barcode, price, sized_at }
  packReceipts: [], // boxes received: { pack_id, item_id, boxes, size (null: waiting to be counted), expiry, created_at }
  customers: [], // { id, name, phone, note, created_at }
  orders: [], // headers: { id, type, party, status (pending | done | closed), auto, created_at, completed_at }
  orderLines: [], // { id, order_id, item_id, qty, received, unit_cost, cost_currency, cost_orig, cost_rate } (029)
  movements: [], // last 30 days
  lots: [], // units per expiry date, all of them
  ulots: [], // no-date batches: a delivery with a batch no. but no date (019)
  sales: [], // last 30 days
  saleLines: [], // lines of those sales
  waiting: [], // deliveries waiting to be checked (036): all still waiting, and 30 days of checked ones: { client_id, item_id, qty, expiry, batch, party, status (waiting | done), good, reason, created_by, created_at }
  returns: [], // customer returns (035), last 30 days: one row per product and batch back: { client_id (the return), sale_id, item_id, qty, refund, restock, method, reason, created_by, created_at }
  locations: [], // places (032): { id, kind: site | bin, parent_id (a bin's site), code, name, retired_at }
  places: [], // stock in a place (032): { item_id, location_id, qty }; the rest of a product is Not placed
  transfers: [], // moves between places (033), last 30 days: { item_id, from_location_id, to_location_id (null: Not placed), qty, created_by, created_at }
  truncated: false, // true when the server held back older orders/movements
  online: navigator.onLine,
  savedAt: null, // when this copy came from the server (shown while offline)
  pending: 0, // work done on this device the server doesn't have yet
  failed: [], // queued work the server refused, for the owner to decide
  tills: [], // the shop's devices that sell (A, B, C...), retired ones too
  names: null, // owner and managers (037): everyone who is or was in the shop, [{ user_id, email, role, left_at }]
  people: null, // owner only: { members: [{ user_id, email, role }], invites: [{ code, expires_at }] }
  tillFull: false, // this device could not become a till: the plan's tills are all in use
  // Server only (011_billing.sql): { plans: [{ code, price_kip, max_tills }], qr: Rapide's
  // bank QR text, admin: is this user a Rapide admin, payments: this shop's, owner only }
  billing: null,
};

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
export const emit = () => listeners.forEach((fn) => fn());

export const canWrite = () => !!state.shop && new Date(state.shop.plan_until) > new Date();
export const isOwner = () => state.role == "owner";
// A cashier (021): sells, looks up products and stock, changes nothing else.
// The database enforces it; the app only shows what the cashier may use.
export const isCashier = () => state.role == "cashier";
// The cashier site (cashier.rapideims.com, or a build with
// VITE_APP_MODE=cashier) shows cashier mode to everyone who signs in there.
export const CASHIER_SITE =
  import.meta.env?.VITE_APP_MODE == "cashier" ||
  (typeof location != "undefined" && location.hostname.startsWith("cashier."));
export const cashierUi = () => CASHIER_SITE || isCashier();

// Worker mode: a device switched to the warehouse jobs (Receive, Put away,
// Pick, Count), remembered on this device. A worker signs in as a manager, so
// the database allows the same as in the full app; this only keeps the
// screens to the jobs. Turned on from Shop & backup, or by a link with
// ?mode=work (a worker's invite). Never for a cashier.
let WORK = false;
try {
  WORK = localStorage.getItem("rapide.work") == "1";
} catch {}
export const workerUi = () => WORK && !cashierUi();
// The screen with "Use this device as a till": Account on the cashier site and
// in worker mode, Shop & backup in the full app (an i18n key, for till notes).
export const tillPage = () => (cashierUi() || workerUi() ? "nav.acct" : "nav.sys");
export function setWorkMode(on) {
  WORK = !!on;
  try {
    if (on) localStorage.setItem("rapide.work", "1");
    else localStorage.removeItem("rapide.work");
  } catch {
    // Private window: worker mode lasts until the tab is closed.
  }
}
if (typeof location != "undefined" && new URLSearchParams(location.search).get("mode") == "work") {
  setWorkMode(true);
  const u = new URL(location.href);
  u.searchParams.delete("mode");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
}
/** Where cashiers sign in. */
export const CASHIER_URL = "https://cashier.rapideims.com/";
/** Where owners and managers sign in. */
export const MANAGER_URL = "https://app.rapideims.com/";
