// Supabase backend. The database (see supabase/migrations) enforces shop
// isolation and stock rules; this module just calls it and keeps a local copy
// of the current shop's data for rendering.
import { createClient } from "@supabase/supabase-js";
import { state, emit, canWrite, tillPage } from "./state.js";
import { t, err } from "../i18n/index.js";
import { pageAll } from "./page.js";
import * as apply from "./apply.js";
import * as Q from "./queue.js";
import * as C from "./cache.js";
import { mergeChanges, sortCopy, allParts, partDiff, fromParts } from "./delta.js";
import { costFields, packRow, amount, keepOwnerPrices, checkReason, importable, deliveryCost } from "./fields.js";
import { toJpeg, productJpeg } from "../lib/photo.js";

const url = import.meta.env.VITE_SUPABASE_URL,
  key = import.meta.env.VITE_SUPABASE_ANON_KEY;
export const configured = !!(url && key);
export const sb = configured ? createClient(url, key) : null;

export const signOut = () => sb.auth.signOut();

// Turn Postgres / network errors into a translatable error a shop owner can act on.
// The SQL keeps raising English (001_schema.sql), so the sku and qty are parsed back out.
function friendly(e) {
  const m = (e && (e.message || e.error_description)) || String(e),
    stock = /not enough stock:\s*(.+?) has (\S+)/i.exec(m);
  if (stock) return err("err.stock", { sku: stock[1], qty: stock[2] });
  if (/not enough stock/i.test(m)) return err("err.stock", { sku: "", qty: "" });
  if (/packs_shop_barcode_uidx/i.test(m)) return err("err.packBarcode");
  // 025
  const taken = /barcode taken: (.+)$/im.exec(m);
  if (taken) return err("err.dupBarcode", { name: taken[1] });
  // 034
  const held = /blocked stock: (.+?) has (\S+) that can be sold/i.exec(m);
  if (held) return err("err.blocked", { name: state.items.find((i) => i.sku == held[1])?.name || held[1], n: held[2] });
  if (/can block stock/i.test(m)) return err("err.noPerm");
  const old = /expired stock: (.+?) has (\S+) in date/i.exec(m);
  if (old) return err("err.expiredSale", { name: state.items.find((i) => i.sku == old[1])?.name || old[1], n: old[2] });
  if (/a reason is needed|unknown reason/i.test(m)) return err("err.needReason");
  // 041
  const unknownPrice = /offline price not known: (.+)$/im.exec(m);
  if (unknownPrice) return err("err.offlinePrice", { name: state.items.find((i) => i.sku == unknownPrice[1])?.name || unknownPrice[1] });
  if (/packs_count_before_price/i.test(m)) return err("err.packCountFirst");
  if (/a pack holds more than 1/i.test(m)) return err("err.packSize");
  // 032: places
  const ptaken = /place code taken: (.+)$/im.exec(m);
  if (ptaken) return err("err.placeTaken", { code: ptaken[1] });
  if (/a place needs a code/i.test(m)) return err("err.placeCode");
  if (/a shelf spot needs a site/i.test(m)) return err("err.placeSite");
  if (/unknown place/i.test(m)) return err("err.placeUnknown");
  if (/place still holds stock/i.test(m)) return err("err.placeHolds");
  if (/site still has shelf spots/i.test(m)) return err("err.placeHasSpots");
  if (/can change places|can move stock/i.test(m)) return err("err.noPerm");
  // 033
  const short = /not enough in that place: (\S+)/i.exec(m);
  if (short) return err("err.placeShort", { n: +short[1] });
  if (/same place/i.test(m)) return err("err.placeSame");
  // 035: customer returns
  const more = /return more than sold: (.+?) has (\S+)/i.exec(m);
  if (more) return err("err.returnTooMany", { name: state.items.find((i) => i.sku == more[1])?.name || more[1], n: +more[2] });
  if (/too late to return/i.test(m)) return err("err.returnLate", { n: apply.RETURN_DAYS });
  if (/sale has returns/i.test(m)) return err("err.saleReturned");
  if (/sale is voided/i.test(m)) return err("err.saleVoided");
  if (/not on this sale/i.test(m)) return err("err.returnNotOnSale");
  if (/nothing to return/i.test(m)) return err("err.returnNothing");
  if (/can take a return/i.test(m)) return err("err.noPerm");
  // 036
  if (/can approve a delivery/i.test(m)) return err("err.noPerm");
  if (/delivery not found/i.test(m)) return err("err.deliveryNotFound");
  const goodN = /good must be between 0 and (\S+)/i.exec(m);
  if (goodN) return err("err.deliveryGood", { n: +goodN[1] });
  const imp = /import: (.+)$/im.exec(m);
  if (imp) return err("err.importSales", { why: imp[1] });
  if (/items_shop_sku_uidx|duplicate key/i.test(m)) return err("err.dupSku");
  if (/read-only|row-level security|permission denied/i.test(m))
    return err(canWrite() ? "err.noPerm" : "err.readonly");
  if (/already completed/i.test(m)) return err("err.orderDone");
  if (/order is closed/i.test(m)) return err("err.orderClosed");
  if (/order already received/i.test(m)) return err("err.orderReceived");
  if (/needs at least one product/i.test(m)) return err("err.orderEmpty");
  if (/quantity must be more than zero/i.test(m)) return err("err.qtyPositive");
  const price = /no sell price:\s*(.+)$/i.exec(m);
  if (price) return err("err.noPrice", { sku: price[1] });
  if (/cash paid is less/i.test(m)) return err("err.cashShort");
  if (/discount must be/i.test(m)) return err("err.discount");
  if (/has no products/i.test(m)) return err("err.emptySale");
  if (/already voided/i.test(m)) return err("err.saleVoided");
  if (/only the owner/i.test(m)) return err("err.noPerm");
  if (/cost must be zero or more/i.test(m)) return err("err.costBad");
  if (/exchange rate must be more than zero/i.test(m)) return err("err.rateBad");
  if (/lot not found/i.test(m)) return err("err.lotNotFound");
  // Chrome, Safari and Firefox word a lost connection differently.
  if (/failed to fetch|load failed|network/i.test(m)) return err("err.offline");
  // The server busy for a moment (deadlock, a 502/503 page): not a
  // "no", so queued work stays queued and is sent again (isNet). A statement
  // timeout is not: the same work would time out again and hold up the queue.
  if (/^(40001|40P01|08|53|57P)/.test(e?.code || "") || /bad gateway|service unavailable|gateway time-?out|upstream|<html/i.test(m))
    return err("err.busy");
  if (/unknown till/i.test(m)) return err("err.till");
  const full = /till limit reached: (\d+) of (\d+)/i.exec(m);
  if (full) return err("err.tillFull", { max: full[2] });
  // 023: what the plan includes
  const lim = /plan limit: (products|staff|photos) (\d+)/i.exec(m);
  if (lim) return err({ products: "err.limItems", staff: "err.limStaff", photos: "err.limPhotos" }[lim[1]], { max: lim[2] });
  if (/not a till/i.test(m)) return err("err.noTill", { page: t(tillPage()) });
  if (/till retired/i.test(m)) return err("err.tillRetired", { page: t(tillPage()) });
  if (/invite code not valid/i.test(m)) return err("err.badInvite");
  if (/pack not found/i.test(m)) return err("err.packNotFound");
  if (/already a member/i.test(m)) return err("err.alreadyMember");
  if (/too many open invites/i.test(m)) return err("err.manyInvites");
  if (/payment already decided/i.test(m)) return err("err.payDecided");
  if (/payment not found|unknown plan|months must be/i.test(m)) return err("err.payBad");
  if (/only a rapide admin|only the owner can pay|only the owner can reset a pin|only the owner can see pins|not a member of this shop/i.test(m)) return err("err.noPerm");
  return new Error(m);
}
const fail = (code, params) => {
  throw err(code, params);
};
const must = async (p) => {
  const { data, error } = await p;
  if (error) throw friendly(error);
  return data;
};

// ---------- session & shop ----------

export async function myShops() {
  return must(sb.from("members").select("role, shops(id, name, plan, plan_until, max_tills)").eq("user_id", state.user.id));
}

export const createShop = (name) => must(sb.rpc("create_shop", { p_name: name }));
/** A cashier joins a shop with the owner's one-time code. */
export const joinShop = (code) => must(sb.rpc("join_shop", { p_code: code }));

export async function openShop(m) {
  state.shop = m.shops;
  state.role = m.role;
  // another shop's staff list never stands in for this one's
  state.people = state.names = null;
  server = null;
  // This device's copy, if recent: the shop opens from it at once, and only
  // what changed since is downloaded (022). Otherwise the whole shop.
  const snap = await loadCopy(state.shop.id);
  try {
    if (snap?.cursor && snap.role == m.role && Date.now() - new Date(snap.savedAt) < 7 * 864e5) {
      server = snap;
      sentSince = [];
      state.savedAt = snap.savedAt;
      localStorage["rapidewms.lastShop." + state.user.id] = state.shop.id;
      await rebuild();
      await Promise.all([loadPeople(), loadBilling()]);
      await refresh().catch(() => reload());
      await ensureTill();
      signPhotos();
    } else await reload();
  } finally {
    // Even when the network dropped halfway: live updates catch the shop up
    // (the first SUBSCRIBED refreshes), and queued work is sent.
    watch();
    if (state.pending) sync().catch(() => {});
  }
}

// What the copy on the device is made of; a copy from an older app version
// is downloaded again rather than trusted. 6: saved row by row (cache.js).
// 7: read through the *_read views (044), so a cashier's copy loses the costs
// an older copy kept.
const SNAP_V = 7;

// The tables whose rows carry cost prices are read through their views (044),
// which blank the costs for a cashier.
const READ = { items: "items_read", movements: "movements_read", order_lines: "order_lines_read", deliveries_waiting: "deliveries_waiting_read" };
const shopRows = (table, id) => sb.from(READ[table] || table).select("*", { count: "exact" }).eq("shop_id", id);

// The copy on the device: a small head in "snap" (cursor, settings…) and the
// rows in parts of a few hundred. After a change only the parts it touched are
// saved (partDiff), not the whole shop again: at 50,000 products that was about
// 30 MB after every sale on any till, enough to make a phone's screen stutter.
let saved = null; // the copy whose rows are on the device now (null: save it whole next time)
const headOf = (c) => ({
  shop: c.shop,
  settings: c.settings,
  truncated: c.truncated,
  cursor: c.cursor,
  role: state.role,
  savedAt: state.savedAt,
  v: SNAP_V,
});
async function saveCopy(id) {
  const next = server,
    diff = saved?.shop.id == id ? partDiff(saved, next) : { put: allParts(next), all: true };
  try {
    await C.saveParts(id, diff, headOf(next));
    saved = next;
  } catch {
    saved = null; // not sure what is on the device now: the next save writes it whole
  }
}
/** This shop's copy from the device, or null when there is none (or an older app's). */
async function loadCopy(id) {
  const head = await C.get("snap", id).catch(() => null);
  if (head?.v != SNAP_V) return null;
  const parts = await C.loadParts(id).catch(() => null);
  if (!parts) return null;
  return (saved = { ...head, ...fromParts(parts) });
}

// Realtime: a change by another device in this shop is a cue to fetch what
// changed (refresh), never the whole shop. After the connection drops and
// comes back, the same call catches up on everything missed meanwhile.
// Realtime sends each changed row whole, so a cashier doesn't ask for the
// tables with costs (READ): the database's cost-free cue on the private topic
// "cue:<shop>" (044) stands in for them.
let channel = null,
  reloadTimer = null;
function watch() {
  if (channel) sb.removeChannel(channel);
  const filter = `shop_id=eq.${state.shop.id}`,
    cashier = state.role == "cashier",
    soon = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => navigator.onLine && refresh().catch(() => {}), 300);
    };
  let down = true; // so the first SUBSCRIBED catches up on changes made while connecting
  channel = cashier ? sb.channel("cue:" + state.shop.id, { config: { private: true } }) : sb.channel("shop-" + state.shop.id);
  if (cashier) channel.on("broadcast", { event: "cue" }, soon);
  for (const table of ["items", "orders", "order_lines", "movements", "settings", "lots", "sales", "sale_lines", "tills", "members", "packs", "pack_receipts", "customers", "locations", "item_places", "transfers", "returns", "deliveries_waiting"])
    if (!(cashier && READ[table]))
      channel.on("postgres_changes", { event: "*", schema: "public", table, filter }, () =>
        table == "members" ? loadPeople().then(emit, () => {}) : soon(),
      );
  channel.subscribe((status) => {
    if (status == "SUBSCRIBED" && down) refresh().catch(() => {});
    down = status != "SUBSCRIBED";
  });
}

// ---------- only what changed (022) ----------
// The rows changed since this copy's cursor (the server's clock when it was
// taken), merged in. Falls back to the whole shop when the copy has no
// cursor, or too much changed at once.
let refreshing = null,
  again = false;
export function refresh() {
  if (!server || server.shop.id != state.shop?.id || !server.cursor) return reload();
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    const id = state.shop.id,
      had = sentSince.length;
    const { data: ch, error } = await sb.rpc("sync_changes", { p_shop: id, p_since: server.cursor });
    if (error) throw friendly(error);
    if (state.shop?.id != id) return;
    if (!ch || ch.too_many) return reload();
    server = { ...mergeChanges(server, ch), cursor: ch.now };
    // What this device sent before asking is in the answer now.
    sentSince = sentSince.slice(had);
    state.savedAt = new Date().toISOString();
    await saveCopy(id);
    await rebuild();
    // Only when the tills changed: a device that can't have one (the plan's
    // tills are in use) would otherwise ask again on every refresh.
    if (ch.tills?.length) await ensureTill();
    if (ch.items?.some((i) => i.photo)) signPhotos();
  })().finally(() => {
    refreshing = null;
    if (again) {
      again = false;
      refresh().catch(() => {});
    }
  });
  return refreshing;
}

// Read a whole table, not just the first page the server feels like giving us.
const all = (make, cap) => pageAll(make, cap, friendly);

// Products are never capped: a missing product is missing stock, and the
// inventory list, search and export all read from this copy. Orders and
// movements keep a ceiling so one long-running shop can't stall every reload;
// when it bites, state.truncated tells the UI to say so instead of quietly
// showing a partial history.
const CAP = { orders: 5000, orderLines: 20000, movements: 10000, sales: 5000, saleLines: 20000 };

export async function reload() {
  const id = state.shop.id,
    since = new Date(Date.now() - 30 * 864e5).toISOString(),
    sel = (table) => shopRows(table, id);
  // The server's clock before reading: later changes are fetched from here
  // (refresh).
  const clock = await rpc("sync_changes", { p_shop: id, p_since: null });
  const [items, orders, orderLines, movements, settings, shop, lots, sales, saleLines, tills, packs, customers, packReceipts, locations, places, transfers, returns, waiting] =
    await Promise.all([
    all(() => sel("items").order("sku")),
    // created_at alone is not unique, so id breaks ties and keeps paging stable.
    all(() => sel("orders").order("created_at", { ascending: false }).order("id"), CAP.orders),
    all(() => sel("order_lines").order("created_at").order("id"), CAP.orderLines),
    all(
      () => sel("movements").gte("created_at", since).order("created_at", { ascending: false }).order("id"),
      CAP.movements,
    ),
    must(sb.from("settings").select("*").eq("shop_id", id).maybeSingle()),
    must(sb.from("shops").select("id, name, plan, plan_until, max_tills, max_items, max_staff, max_photos").eq("id", id).single()),
    // Lots are never capped: like products, a missing one is a missing expiry warning.
    all(() => sel("lots").order("expiry").order("id")),
    all(() => sel("sales").gte("created_at", since).order("created_at", { ascending: false }).order("id"), CAP.sales),
    all(() => sel("sale_lines").gte("created_at", since).order("created_at", { ascending: false }).order("id"), CAP.saleLines),
    all(() => sel("tills").order("created_at").order("id")),
    all(() => sel("packs").order("created_at").order("id")),
    all(() => sel("customers").order("name").order("id")),
    // Every box still waiting to be counted, and the last 30 days' deliveries.
    all(() => sel("pack_receipts").or(`size.is.null,created_at.gte."${since}"`).order("created_at").order("id")),
    // Places and what they hold (032): never capped, like products.
    all(() => sel("locations").order("code").order("id")),
    all(() => sel("item_places").order("id")),
    // Moves between places (033): the last 30 days, like movements.
    all(() => sel("transfers").gte("created_at", since).order("created_at", { ascending: false }).order("id"), CAP.movements),
    // Customer returns (035): the last 30 days, like sales.
    all(() => sel("returns").gte("created_at", since).order("created_at", { ascending: false }).order("id"), CAP.saleLines),
    // Deliveries waiting to be checked (036): all still waiting, and those scanned or checked in the last 30 days.
    all(() =>
      sel("deliveries_waiting").or(`status.eq.waiting,created_at.gte."${since}",checked_at.gte."${since}"`).order("created_at", { ascending: false }).order("id"),
    ),
  ]);
  server = {
    items: items.rows,
    orders: orders.rows,
    orderLines: orderLines.rows,
    movements: movements.rows,
    shop,
    // dated batches, and the no-date ones (019) apart, so "lots" stays dated
    lots: lots.rows.filter((l) => l.expiry),
    ulots: lots.rows.filter((l) => !l.expiry).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
    sales: sales.rows,
    saleLines: saleLines.rows,
    tills: tills.rows,
    packs: packs.rows,
    packReceipts: packReceipts.rows,
    customers: customers.rows,
    locations: locations.rows,
    places: places.rows,
    transfers: transfers.rows,
    returns: returns.rows,
    waiting: waiting.rows,
    settings: settings || state.settings,
    truncated: [items, orders, orderLines, movements, sales, saleLines, transfers, returns].some((r) => r.rows.length < r.total),
    cursor: clock?.now || null,
  };
  // in the order every later change keeps them (delta.js)
  sortCopy(server);
  sentSince = [];
  state.savedAt = new Date().toISOString();
  // Kept on the device, so the shop opens with no internet, and next time
  // opens from it and downloads only what changed.
  saved = null;
  await saveCopy(id);
  localStorage["rapidewms.lastShop." + state.user.id] = id;
  await loadPeople();
  await loadBilling();
  await rebuild();
  await ensureTill();
  signPhotos();
}

// ---------- subscription (011_billing.sql) ----------

// The plans and prices, Rapide's bank QR, whether this user is a Rapide admin,
// and (for the owner) this shop's recent payments. Kept as it was if the
// server can't be reached.
async function loadBilling() {
  const id = state.shop.id;
  try {
    const [plans, billing, admin, payments] = await Promise.all([
      must(sb.from("plans").select("code, price_kip, max_tills, max_items, max_staff, sort").eq("active", true).order("sort")),
      must(sb.from("billing").select("pay_qr").maybeSingle()),
      rpc("is_platform_admin"),
      state.role == "owner"
        ? must(sb.from("payments").select("*").eq("shop_id", id).order("created_at", { ascending: false }).limit(20))
        : [],
    ]);
    state.billing = { plans, qr: billing?.pay_qr || null, admin: !!admin, payments };
  } catch {
    state.billing ||= null;
  }
}
const afterPay = async (row) => {
  await loadBilling();
  emit();
  return row;
};
export const requestPayment = async (plan, months) =>
  afterPay(await rpc("request_payment", { p_shop: state.shop.id, p_plan: plan, p_months: +months }));
// "I've paid", with the screenshot of the successful transfer (012). The
// picture is shrunk to a JPEG of at most 1600 px first, so it sends quickly on
// a phone connection, and stored privately: only the shop and Rapide see it.
export async function claimPayment(id, photo) {
  let path = null;
  if (photo) {
    path = `${state.shop.id}/${id}.jpg`;
    const { error } = await sb.storage
      .from("payment-proofs")
      .upload(path, await toJpeg(photo), { upsert: true, contentType: "image/jpeg" });
    if (error) throw friendly(error);
  }
  return afterPay(await rpc("claim_payment", { p_id: id, p_proof: path }));
}
// A link to a payment's screenshot that works for 10 minutes, for whoever may see it.
export async function proofUrl(path) {
  const { data, error } = await sb.storage.from("payment-proofs").createSignedUrl(path, 600);
  if (error) throw friendly(error);
  return data.signedUrl;
}
export const cancelPayment = async (id) => afterPay(await rpc("cancel_payment", { p_id: id }));

// Rapide admins only; the server refuses everyone else.
export const adminPayments = () => rpc("admin_payments", { p_limit: 200 });
export const adminErrors = () => rpc("admin_errors", { p_limit: 200 });

// An error on this device (src/lib/errors.js, 042). Only when signed in: the
// server takes reports from signed-in users only.
export const reportError = (r) =>
  state.user
    ? rpc("report_error", {
        p_shop: r.shop || null,
        p_version: r.version,
        p_screen: r.screen,
        p_message: r.message,
        p_stack: r.stack,
        p_browser: r.browser,
      })
    : Promise.resolve();
export const approvePayment = (id, note) => rpc("approve_payment", { p_id: id, p_note: note || null });
export const rejectPayment = (id, note) => rpc("reject_payment", { p_id: id, p_note: note || null });
export async function setBillingQr(qr) {
  await rpc("set_billing_qr", { p_qr: qr || "" });
  await loadBilling();
  emit();
}

// Who is in the shop and the unused invite codes: the owner's Staff card.
// Everyone who is or was in the shop, by name (037): the owner's and the
// managers' reports.
async function loadPeople() {
  const p_shop = state.shop.id;
  [state.people, state.names] = await Promise.all([
    state.role == "owner" ? rpc("shop_people", { p_shop }).catch(() => state.people) : null,
    ["owner", "staff"].includes(state.role) ? rpc("staff_names", { p_shop }).catch(() => state.names) : null,
    loadMyPin().catch(() => {}),
    // the owner sees when each member's PIN was set (039)
    state.role == "owner" ? rpc("shop_pins", { p_shop }).then((r) => (state.pins = r || []), () => {}) : (state.pins = null),
  ]);
}

// ---------- the manager PIN (039) ----------
// Each person's PIN hash (lib/pin.js), kept on this device too, so it is
// checked with no internet.
const pinKey = () => "rapidewms.pin." + state.user?.id;
export function myPin() {
  try {
    return JSON.parse(localStorage[pinKey()] || "null");
  } catch {
    return null;
  }
}
export async function loadMyPin() {
  if (!state.user) return;
  const { data, error } = await sb.from("user_pins").select("salt, hash, iterations").eq("user_id", state.user.id).maybeSingle();
  if (error) return; // offline: keep what this device has
  if (data) localStorage[pinKey()] = JSON.stringify(data);
  else delete localStorage[pinKey()];
}
/** Save my new PIN (rec from lib/pin.js makePin). The database checks the
 * account password (set_my_pin, 039): whoever holds a signed-in phone can't
 * put a PIN of their own on someone else's account. */
export async function setMyPin(rec, password) {
  const r = await rpc("set_my_pin", { p_password: String(password || ""), p_salt: rec.salt, p_hash: rec.hash, p_iterations: rec.iterations });
  if (r == "locked") fail("err.pinPasswordLocked");
  if (r != "ok") fail("err.pinPassword");
  localStorage[pinKey()] = JSON.stringify(rec);
  if (state.role == "owner") state.pins = await rpc("shop_pins", { p_shop: state.shop.id }).catch(() => state.pins);
}
/** Owner: clear a member's PIN; they set a new one. */
export async function resetPin(userId) {
  await rpc("reset_pin", { p_shop: state.shop.id, p_user: userId });
  state.pins = await rpc("shop_pins", { p_shop: state.shop.id }).catch(() => state.pins);
  emit();
}

// ---------- history for an export over older dates ----------
// The device keeps 30 days (reload). A report for older dates downloads just
// those dates, for that export, and keeps nothing. More rows than this: stop
// and say so, rather than export part of the dates.
const HISTORY_CAP = 50000;
/** Sales, their lines, movements, returns, moves and delivery checks from a
 * to b (times); with the sales that refunds in those dates belong to. */
export async function history(a, b) {
  if (!navigator.onLine) fail("err.historyOffline");
  const id = state.shop.id,
    from = new Date(a).toISOString(),
    to = new Date(b).toISOString(),
    sel = (table) => shopRows(table, id),
    span = (table) => sel(table).gte("created_at", from).lt("created_at", to).order("created_at", { ascending: false }).order("id");
  const lists = await Promise.all([
    ...["movements", "sales", "sale_lines", "returns", "transfers"].map((x) => all(() => span(x), HISTORY_CAP)),
    // sales made before the dates but voided in them (who voided what)
    all(() => sel("sales").lt("created_at", from).gte("voided_at", from).lt("voided_at", to).order("id"), HISTORY_CAP),
    all(
      () =>
        sel("deliveries_waiting")
          .or(`and(created_at.gte."${from}",created_at.lt."${to}"),and(checked_at.gte."${from}",checked_at.lt."${to}")`)
          .order("created_at", { ascending: false })
          .order("id"),
      HISTORY_CAP,
    ),
  ]);
  if (lists.some((r) => r.rows.length < r.total)) fail("err.historyBig");
  const [movements, sales, saleLines, returns, transfers, voided, waiting] = lists.map((r) => r.rows);
  const have = new Set([...sales, ...voided].map((x) => x.id)),
    need = [...new Set(returns.map((r) => r.sale_id))].filter((x) => x && !have.has(x)),
    older = [];
  for (let i = 0; i < need.length; i += 200) older.push(...(await all(() => sel("sales").in("id", need.slice(i, i + 200)).order("id"))).rows);
  return { movements, sales, saleLines, returns, transfers, waiting, salesAll: [...sales, ...voided, ...older] };
}

/** Owner: a one-time code someone types to join this shop, as a manager
 * ('staff') or a cashier. */
export async function createInvite(role = "staff") {
  const code = await rpc("create_invite", { p_shop: state.shop.id, p_role: role });
  await loadPeople();
  emit();
  return code;
}
export async function cancelInvite(code) {
  await rpc("cancel_invite", { p_shop: state.shop.id, p_code: code });
  await loadPeople();
  emit();
}
/** Owner: switch a member between manager ('staff') and cashier. */
export async function setMemberRole(userId, role) {
  await rpc("set_member_role", { p_shop: state.shop.id, p_user: userId, p_role: role });
  await loadPeople();
  emit();
}
export async function removeMember(userId) {
  await rpc("remove_member", { p_shop: state.shop.id, p_user: userId });
  await loadPeople();
  emit();
}

/** Open the last shop this user had, from the copy on this device. */
export async function openCached() {
  const id = state.user && localStorage["rapidewms.lastShop." + state.user.id];
  // A copy kept whole by the app before row-by-row saving still opens the
  // shop with no internet, until the next download replaces it.
  let snap = id && (await loadCopy(id));
  if (id && !snap) {
    const old = await C.get("snap", id).catch(() => null);
    if (old?.items) snap = old;
  }
  if (!snap) return false;
  server = snap;
  sentSince = [];
  Object.assign(state, { shop: snap.shop, role: snap.role, savedAt: snap.savedAt });
  await rebuild();
  watch();
  return true;
}

const write = async (p) => {
  const r = await must(p);
  await refresh();
  return r;
};

// ---------- items ----------

export async function saveItem(id, f) {
  const row = {
    sku: f.sku.trim(),
    name: f.name.trim(),
    category: f.category.trim() || "General",
    kind: f.kind == "consumable" ? "consumable" : "durable",
    barcode: f.barcode.trim() || f.sku.trim(),
    min_qty: amount(f.min_qty),
    price: amount(f.price),
    price_wholesale: amount(f.price_wholesale),
    wholesale_min_qty: amount(f.wholesale_min_qty),
    ...costFields(f),
  };
  keepOwnerPrices(row, id, state.role == "owner");
  let itemId = id;
  if (id) await must(sb.from("items").update({ ...row, updated_at: new Date().toISOString() }).eq("id", id));
  else itemId = (await must(sb.from("items").insert({ ...row, shop_id: state.shop.id }).select("id").single())).id;
  const qty = +f.qty || 0,
    cur = state.items.find((i) => i.id == id)?.qty ?? 0;
  // Only up, with the expiry date it may carry. The form takes stock down
  // through adjust() with a reason, as Remove stock does (041).
  if (qty > cur) {
    await must(sb.rpc("adjust_stock", stockParams(itemId, qty - cur, id ? "edit" : "initial", f.expiry)));
    if (f.batch?.trim())
      await must(sb.rpc("set_lot_batch", { p_item: itemId, p_expiry: f.expiry || null, p_batch: f.batch.trim(), p_add: true }));
  }
  await refresh();
}

export async function deleteItem(id) {
  const old = state.items.find((i) => i.id == id)?.photo;
  await write(sb.from("items").delete().eq("id", id));
  if (old) await sb.storage.from("product-photos").remove([old]).catch(() => {});
}

// ---------- product photos (014_item_photos.sql) ----------
//
// Kept in the private bucket product-photos. The screens get short-lived
// signed links, fetched in one go after each reload and kept for 50 minutes.

const signed = new Map(); // path -> { url, until }
const PHOTOS = "product-photos";

/** The link to show a product's photo, or "" when there is none (yet). */
export const photoSrc = (it) => (it?.photo && signed.get(it.photo)?.url) || "";

async function signPhotos() {
  const now = Date.now(),
    want = [...new Set(state.items.map((i) => i.photo).filter((p) => p && !(signed.get(p)?.until > now)))];
  if (!want.length || !navigator.onLine) return;
  try {
    for (let i = 0; i < want.length; i += 200) {
      const { data, error } = await sb.storage.from(PHOTOS).createSignedUrls(want.slice(i, i + 200), 3600);
      if (error) return;
      for (const d of data || []) if (d.signedUrl) signed.set(d.path, { url: d.signedUrl, until: now + 50 * 60e3 });
    }
    emit();
  } catch {}
}

/** Give a product a photo (a picture file), or take it away (null). */
export async function setItemPhoto(itemId, file) {
  const it = state.items.find((i) => i.id == itemId) || fail("err.itemNotFound"),
    old = it.photo;
  let path = null;
  if (file) {
    path = `${state.shop.id}/${itemId}-${Date.now().toString(36)}.jpg`;
    const { error } = await sb.storage.from(PHOTOS).upload(path, await productJpeg(file), { contentType: "image/jpeg" });
    if (error) throw friendly(error);
  }
  try {
    await write(sb.from("items").update({ photo: path }).eq("id", itemId));
  } catch (e) {
    if (path) await sb.storage.from(PHOTOS).remove([path]).catch(() => {});
    throw e;
  }
  if (old) await sb.storage.from(PHOTOS).remove([old]).catch(() => {});
}

// ---------- work that also runs offline ----------
//
// Sales, voids, stock changes and write-offs go through the queue (queue.js):
// stored on this device first, then sent. Offline they stay queued and show
// at once, worked out by apply.js on top of the last copy from the server.

// reason { code, text }: needed to take stock out by hand (025).
// cost: what one unit of stock coming in cost (026), owner only: a kip
// amount, or { currency, amount, rate } (027).
const costArg = (cost) => {
  const c = deliveryCost(cost);
  if (c && state.role != "owner") fail("err.noPerm");
  return c || {};
};
// The server's arguments for a delivery's cost, always all of them (null when
// there is none), so the call always reaches the newest version (027).
const costParams = (a) => ({
  p_unit_cost: a.unit_cost ?? null,
  p_cost_currency: a.cost_currency ?? null,
  p_cost_orig: a.cost_orig ?? null,
  p_cost_rate: a.cost_rate ?? null,
});
// The same for a reason (025): a call without one is refused where one is needed.
const reasonParams = (a) => ({ p_reason: a.reason ?? null, p_reason_text: a.reason_text ?? null });
// Stock added straight away (product saved, products imported): every argument
// of the newest adjust_stock (032), since the older versions are closed (028).
const stockParams = (item, delta, note, expiry) => ({
  p_item: item,
  p_delta: delta,
  p_note: note,
  p_expiry: expiry || null,
  p_client_id: crypto.randomUUID(), // each change its own, so it is never taken for a resend
  p_at: null,
  p_offline: false,
  ...reasonParams({}),
  ...costParams({}),
  p_party: "",
  p_location: null,
});
// An active place of this shop (032), as check_place() asks; null for none.
const placeOf = (id) => (!id ? null : state.locations.some((l) => l.id == id && !l.retired_at) ? id : fail("err.placeUnknown"));
// Who the goods came from or went to (031), as typed on the Scan page.
const partyOf = (party) => String(party || "").trim().slice(0, 200);
/** location: the place (032) the stock goes into or comes from; null for none. */
export function adjust(id, delta, note = "manual", expiry = null, reason = null, cost = null, party = "", location = null) {
  const r = (delta < 0 && note == "manual") || reason ? checkReason("remove", reason) : null;
  return queued("adjust", {
    item_id: id,
    delta,
    note,
    expiry: expiry || null,
    party: partyOf(party),
    location: placeOf(location),
    ...(r ? { reason: r.code, reason_text: r.text } : {}),
    ...(delta > 0 ? costArg(cost) : {}),
  });
}

/** Boxes of a pack arrive: counted ones go into stock, others wait (receive_pack). */
export function receivePack(packId, boxes, expiry = null, cost = null, party = "", location = null) {
  const p = state.packs.find((x) => x.id == packId) || fail("err.packNotFound");
  return queued("box", { pack_id: p.id, item_id: p.item_id, boxes: +boxes, expiry: expiry || null, party: partyOf(party), location: placeOf(location), ...costArg(cost) });
}

/** The batch / production number of the stock of one date (016). add: put
 * it beside the numbers already there (stock received); otherwise replace. */
export const setLotBatch = (itemId, expiry, batch, add = true) =>
  queued("batch", { item_id: itemId, expiry, batch: String(batch ?? "").trim(), add: !!add });

// Keyed by product and date, not lot id: a lot received offline has no
// server id yet.
export async function writeOffLot(id, note = "expired", reason = { code: "expired" }) {
  const r = checkReason("remove", reason),
    lot = state.lots.find((l) => l.id == id),
    nd = !lot && (state.ulots.find((l) => l.id == id) || fail("err.lotNotFound"));
  // a no-date batch (034) by its id
  if (nd) return queued("writeoffBatch", { lot_id: nd.id, item_id: nd.item_id, qty: +nd.qty, note, reason: r.code, reason_text: r.text });
  await queued("writeoff", { item_id: lot.item_id, expiry: lot.expiry, qty: +lot.qty, note, reason: r.code, reason_text: r.text });
}

// ---------- blocked batches (034) ----------
// A dated batch by product and date (a phone that received it offline knows
// no server id), a no-date one by its id. Checked here first, then queued.
const lotArgs = (id) => {
  const l = state.lots.find((x) => x.id == id) || state.ulots.find((x) => x.id == id) || fail("err.lotNotFound");
  return { item_id: l.item_id, expiry: l.expiry || null, lot_id: l.expiry ? null : l.id };
};
const lotCopy = () => ({ items: state.items, lots: state.lots.map((l) => ({ ...l })), ulots: state.ulots.map((l) => ({ ...l })) });
export function blockLot(id, reason, note = "") {
  if (state.role == "cashier") fail("err.noPerm");
  const a = { ...lotArgs(id), reason, note: String(note || "").trim() };
  apply.blockLot(lotCopy(), { shopId: state.shop.id }, a);
  return queued("block", a);
}
export function unblockLot(id) {
  if (state.role == "cashier") fail("err.noPerm");
  return queued("unblock", lotArgs(id));
}

// lines: [{ item_id, qty }]. The till's price goes along: the server uses it
// only for a sale that happened offline, since that is what the customer paid.
export async function createSale({ client_id, lines, discount = 0, method = "cash", paid = 0, customer_id = null }) {
  const known = state.sales.find((x) => x.client_id == client_id && !x.pending);
  if (known) return known;
  const till = myTill(),
    args = {
      client_id,
      lines: lines.map((l) => {
        const it = state.items.find((i) => i.id == l.item_id);
        let price = null;
        try {
          price = it ? apply.priceOf(state, it, l).price : null;
        } catch {}
        return { item_id: l.item_id, qty: l.qty, pack_id: l.pack_id || null, expiry: l.expiry || null, price };
      }),
      discount,
      method,
      paid,
      till: till?.code ?? null,
      till_no: till ? nextTillNo(till) : null,
      customer_id: customer_id || null,
    };
  await queued("sale", args, client_id);
  return state.sales.find((x) => x.client_id == client_id);
}

export async function voidSale(id, reason) {
  const r = checkReason("void", reason),
    s = state.sales.find((x) => x.id == id) || fail("err.saleNotFound");
  if (s.status == "void") fail("err.saleVoided");
  if (state.role != "owner") fail("err.noPerm");
  if (state.returns.some((x) => x.sale_id == s.id)) fail("err.saleReturned");
  await queued("void", { sale_client_id: s.client_id, reason: r.code, reason_text: r.text });
}

// ---------- deliveries waiting to be checked (036) ----------
// Anyone may put goods on the list (a cashier's keep no cost or place).
export function holdDelivery(itemId, qty, expiry = null, batch = "", cost = null, party = "", location = null) {
  const cashier = state.role == "cashier",
    a = {
      client_id: crypto.randomUUID(),
      item_id: itemId,
      qty: +qty,
      expiry: expiry || null,
      batch: String(batch || "").trim(),
      party: partyOf(party),
      location: cashier ? null : placeOf(location),
      ...(cashier ? {} : costArg(cost)),
    };
  if (!(a.qty > 0 && a.qty < 1e12)) fail("err.qtyPositive");
  return queued("hold", a);
}
/** Owners and managers: good of the delivery go into stock, the rest are turned away. */
export function approveDelivery(clientId, good, reason = null) {
  if (state.role == "cashier") fail("err.noPerm");
  const w = state.waiting.find((x) => x.client_id == clientId) || fail("err.deliveryNotFound");
  if (w.status == "done") return;
  if (!(+good >= 0 && +good <= +w.qty)) fail("err.deliveryGood", { n: +w.qty });
  const r = +good < +w.qty ? checkReason("check", reason) : null;
  return queued("approve", { client_id: clientId, item_id: w.item_id, good: +good, ...(r ? { reason: r.code, reason_text: r.text } : {}) });
}

// A customer return (035): owners and managers. lines: [{ item_id, qty, restock }].
// Checked on a copy first, so a refusal shows at once, even offline.
export async function returnSale(id, { lines, method, reason }) {
  if (state.role == "cashier") fail("err.noPerm");
  const r = checkReason("return", reason),
    s = state.sales.find((x) => x.id == id) || fail("err.saleNotFound"),
    a = { client_id: crypto.randomUUID(), sale_client_id: s.client_id, lines, method, reason: r.code, reason_text: r.text },
    copy = structuredClone({ items: state.items, lots: state.lots, ulots: state.ulots, movements: state.movements, sales: state.sales, sale_lines: state.saleLines, returns: state.returns, orders: [], order_lines: [], settings: {} }),
    refund = apply.returnSale(copy, { shopId: state.shop.id, reason: r.code, reasonText: r.text }, a);
  await queued("return", a);
  // Sent: the server's own figure (it rounds exactly); offline: this device's.
  const rows = state.returns.filter((x) => x.client_id == a.client_id);
  return rows.length ? rows.reduce((n, x) => n + +x.refund, 0) : refund;
}

// The server call for one queued record.
const SEND = {
  sale: (r, a) =>
    rpc("create_sale", {
      p_shop: r.shop,
      p_client_id: a.client_id,
      p_lines: a.lines,
      p_discount: a.discount,
      p_method: a.method,
      p_paid: a.paid,
      p_at: r.at,
      p_till: a.till,
      p_till_no: a.till_no,
      p_offline: r.offline,
      p_customer: a.customer_id ?? null,
    }),
  // Every call below sends every argument of the newest version (025-027).
  // The older versions are not callable by the app (028).
  void: (r, a) =>
    rpc("void_sale_by_client", {
      p_shop: r.shop,
      p_sale_client_id: a.sale_client_id,
      p_at: r.at,
      ...reasonParams(a),
    }),
  adjust: (r, a) =>
    rpc("adjust_stock", {
      p_item: a.item_id,
      p_delta: a.delta,
      p_note: a.note,
      p_expiry: a.expiry,
      p_client_id: r.id,
      p_at: r.at,
      p_offline: r.offline,
      ...reasonParams(a),
      ...costParams(a),
      p_party: a.party ?? "",
      p_location: a.location ?? null,
    }),
  box: (r, a) =>
    rpc("receive_pack", {
      p_pack: a.pack_id,
      p_boxes: a.boxes,
      p_expiry: a.expiry,
      p_client_id: r.id,
      p_at: r.at,
      p_offline: r.offline,
      ...costParams(a),
      p_party: a.party ?? "",
      p_location: a.location ?? null,
    }),
  batch: (r, a) => rpc("set_lot_batch", { p_item: a.item_id, p_expiry: a.expiry, p_batch: a.batch, p_add: a.add }),
  order: (r, a) =>
    rpc("create_order", { p_shop: r.shop, p_id: a.id, p_type: a.type, p_party: a.party, p_lines: a.lines, p_at: r.at }),
  recv: (r, a) =>
    rpc("receive_order_line", {
      p_line: a.line_id,
      p_qty: a.qty,
      p_expiry: a.expiry,
      p_batch: a.batch || null,
      ...costParams(a),
      p_client_id: r.id,
      p_at: r.at,
      p_offline: r.offline,
      p_location: a.location ?? null,
    }),
  move: (r, a) =>
    rpc("move_stock", {
      p_item: a.item_id,
      p_from: a.from ?? null,
      p_to: a.to ?? null,
      p_qty: a.qty,
      p_client_id: r.id,
      p_at: r.at,
    }),
  close: (r, a) => rpc("close_order", { p_order: a.order_id }),
  hold: (r, a) =>
    rpc("hold_delivery", {
      p_item: a.item_id,
      p_qty: a.qty,
      p_expiry: a.expiry ?? null,
      p_batch: a.batch || null,
      ...costParams(a),
      p_party: a.party ?? "",
      p_location: a.location ?? null,
      p_client_id: a.client_id,
      p_at: r.at,
    }),
  approve: (r, a) =>
    rpc("approve_delivery", {
      p_shop: r.shop,
      p_client_id: a.client_id,
      p_good: a.good,
      ...reasonParams(a),
    }),
  return: (r, a) =>
    rpc("return_sale", {
      p_shop: r.shop,
      p_sale_client_id: a.sale_client_id,
      p_client_id: a.client_id,
      p_lines: a.lines,
      p_method: a.method,
      p_at: r.at,
      ...reasonParams(a),
    }),
  block: (r, a) =>
    rpc("block_lot", { p_item: a.item_id, p_expiry: a.expiry ?? null, p_lot: a.lot_id ?? null, p_reason: a.reason, p_note: a.note || null }),
  unblock: (r, a) => rpc("unblock_lot", { p_item: a.item_id, p_expiry: a.expiry ?? null, p_lot: a.lot_id ?? null }),
  writeoffBatch: (r, a) =>
    rpc("write_off_batch", {
      p_lot: a.lot_id,
      p_qty: a.qty,
      p_note: a.note,
      p_client_id: r.id,
      p_at: r.at,
      ...reasonParams(a),
    }),
  writeoff: (r, a) =>
    rpc("write_off_expiry", {
      p_item: a.item_id,
      p_expiry: a.expiry,
      p_qty: a.qty,
      p_note: a.note,
      p_client_id: r.id,
      p_at: r.at,
      ...reasonParams(a),
    }),
};
const rpc = (fn, args) => must(sb.rpc(fn, args));

// "Try again later" rather than "the server said no": no connection, or a
// login that expired while offline and is refreshed before the next try.
const isNet = (e) =>
  !navigator.onLine || e?.code == "err.offline" || e?.code == "err.busy" || /jwt|token|401|auth session/i.test(e?.message || "");

// What this device did, shown on top of the server's copy: what is still
// queued, plus what was sent since the copy was taken.
const ctxFor = (r) => ({
  shopId: r.shop,
  userId: state.user?.id ?? null,
  at: r.at,
  short: true,
  reason: r.args?.reason || null,
  reasonText: r.args?.reason_text || null,
  unitCost: r.args?.unit_cost ?? null,
  costCurrency: r.args?.cost_currency || null,
  costOrig: r.args?.cost_orig ?? null,
  costRate: r.args?.cost_rate ?? null,
});
function applyRecord(db, r) {
  const a = r.args,
    ctx = ctxFor(r);
  try {
    if (r.op == "sale") {
      const s = apply.sale(db, ctx, { ...a, id: "q-" + a.client_id });
      if (s.id == "q-" + a.client_id) s.pending = true; // not on the server yet
    }
    if (r.op == "void") {
      const s = db.sales.find((x) => x.client_id == a.sale_client_id);
      if (s) apply.voidSale(db, ctx, s);
    }
    if (r.op == "adjust") apply.stockMove(db, { ...ctx, party: a.party, location: a.location }, a.item_id, a.delta, a.note, a.expiry);
    if (r.op == "writeoff") apply.writeOff(db, ctx, a.item_id, a.expiry, a.qty, a.note);
    if (r.op == "box") apply.receivePack(db, { ...ctx, party: a.party, location: a.location }, a.pack_id, a.boxes, a.expiry);
    if (r.op == "batch") apply.setBatch(db, a.item_id, a.expiry, a.batch, a.add);
    if (r.op == "order" && !db.orders.some((o) => o.id == a.id)) {
      apply.createOrder(db, ctx, a);
      db.orders.find((o) => o.id == a.id).pending = true; // not on the server yet
    }
    if (r.op == "recv") apply.receiveLine(db, { ...ctx, location: a.location }, a);
    if (r.op == "move") apply.moveStock(db, ctx, a);
    if (r.op == "block") apply.blockLot(db, ctx, a);
    if (r.op == "unblock") apply.unblockLot(db, ctx, a);
    if (r.op == "writeoffBatch") apply.writeOffBatch(db, ctx, a);
    if (r.op == "close") apply.closeOrder(db, ctx, a.order_id);
    if (r.op == "return") apply.returnSale(db, ctx, a);
    if (r.op == "hold") {
      const w = apply.holdDelivery(db, ctx, a);
      if (w) w.pending = true; // not on the server yet
    }
    if (r.op == "approve") apply.approveDelivery(db, ctx, a);
  } catch {
    // The product is gone from this copy, say. The server decides when it's sent.
  }
}

let server = null, // the last copy from the server
  sentSince = []; // records the server has that the copy doesn't yet

// The screens get their own copy of the rows, so the queued work applied on
// top (apply.js changes rows in place) never touches the server's copy. A row
// copied last time is used again while nothing was applied on top of it:
// copying every row after every sale on any till took as long as saving the
// whole shop. A changed row is a new object (mergeChanges), so it is copied anew.
let copies = new WeakMap(),
  copiesClean = true;
const copyOf = (v) => {
  if (!Array.isArray(v)) return v && typeof v == "object" ? structuredClone(v) : v;
  // the rows not copied yet, in one go (much faster than one by one)
  const fresh = v.filter((r) => !copies.has(r));
  if (fresh.length) structuredClone(fresh).forEach((c, i) => copies.set(fresh[i], c));
  return v.map((r) => copies.get(r));
};

async function rebuild() {
  if (!server || server.shop.id != state.shop?.id) return emit();
  if (!copiesClean) copies = new WeakMap();
  const s = Object.fromEntries(Object.entries(server).map(([k, v]) => [k, copyOf(v)]));
  Object.assign(state, {
    items: s.items,
    orders: s.orders,
    orderLines: s.orderLines || [],
    movements: s.movements,
    lots: (s.lots || []).filter((l) => l.expiry),
    ulots: [...(s.ulots || []), ...(s.lots || []).filter((l) => !l.expiry)],
    sales: s.sales,
    saleLines: s.saleLines,
    tills: s.tills || [],
    packs: s.packs || [],
    packReceipts: s.packReceipts || [],
    customers: s.customers || [],
    locations: s.locations || [],
    places: s.places || [],
    transfers: s.transfers || [],
    returns: s.returns || [],
    waiting: s.waiting || [],
    shop: s.shop,
    truncated: s.truncated,
  });
  if (s.settings) state.settings = s.settings;
  const queue = await Q.pending(state.shop.id),
    db = {
      items: state.items,
      packs: state.packs,
      pack_receipts: state.packReceipts,
      customers: state.customers,
      lots: state.lots,
      ulots: state.ulots,
      movements: state.movements,
      sales: state.sales,
      sale_lines: state.saleLines,
      returns: state.returns,
      waiting: state.waiting,
      orders: state.orders,
      order_lines: state.orderLines,
      locations: state.locations,
      item_places: state.places,
      transfers: state.transfers,
      settings: { [state.shop.id]: state.settings },
    };
  for (const r of [...sentSince, ...queue]) applyRecord(db, r);
  // rows changed in place above can't be used again next time
  copiesClean = !(sentSince.length + queue.length);
  const newest = (a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);
  state.sales.sort(newest);
  state.orders.sort(newest);
  state.movements.sort(newest);
  state.transfers.sort(newest);
  state.returns.sort(newest);
  state.waiting.sort(newest);
  state.lots.sort((a, b) => (a.expiry < b.expiry ? -1 : 1));
  state.pending = queue.length;
  state.failed = await Q.failed(state.shop.id);
  emit();
}

let timer = null;
/** Send what is queued. Called when the network returns, every 30 s while
 * something waits, and by the "waiting to send" button. */
export async function sync(freshId = null) {
  if (!state.shop) return { sent: [], stopped: true };
  if (!navigator.onLine) {
    await rebuild();
    return { sent: [], stopped: true };
  }
  await sb.auth.getSession().catch(() => {});
  const out = await Q.flush(state.shop.id, (r) => SEND[r.op](r, r.args), isNet, freshId);
  sentSince.push(...out.sent);
  if (!out.stopped && navigator.onLine) await refresh().catch(() => rebuild());
  else await rebuild();
  clearTimeout(timer);
  if (state.pending) timer = setTimeout(() => sync().catch(() => {}), 30e3);
  return out;
}

async function queued(op, args, id) {
  if (!canWrite()) fail("err.readonly");
  const rec = Q.record(state.shop.id, op, args, id);
  rec.offline = !navigator.onLine;
  await Q.add(rec);
  if (rec.offline) return sync(); // shows it now, sends it when the network returns
  const out = await sync(rec.id);
  if (out.freshError) throw out.freshError;
}

/** Put work the server refused back in the queue, or drop it. */
export async function retryFailed(id) {
  await Q.retry(id);
  await sync();
}
export async function discardFailed(id) {
  await Q.discard(id);
  await rebuild();
}

// ---------- tills: receipt numbers that work offline ----------
//
// Each device registers once as a till of the shop (A, B, C...) and numbers
// its own receipts, so two tills offline at the same time never hand out the
// same number. Kept per shop in this browser.
const tillKey = () => "rapidewms.till." + state.shop.id;
// Kept as {code, next}, or {retired: true} once the owner retired it: that
// device then waits for someone to tap "Use as a till" instead of taking the
// place back by itself.
function savedTill() {
  try {
    return JSON.parse(localStorage[tillKey()]);
  } catch {
    return null;
  }
}
export function myTill() {
  const t = savedTill();
  return t && t.code ? t : null;
}
function nextTillNo(till) {
  const no = till.next;
  localStorage[tillKey()] = JSON.stringify({ ...till, next: no + 1 });
  return no;
}
// Run after every fresh copy from the server. The plan sets how many tills can
// be in use (shops.max_tills); a device past that can look but not sell.
async function ensureTill() {
  const mine = myTill();
  // The owner retired this device's till: it lets go of the letter.
  if (mine && server?.tills && !server.tills.some((x) => x.code == mine.code && !x.retired_at))
    localStorage[tillKey()] = JSON.stringify({ retired: true });
  if (myTill() || savedTill()?.retired || !navigator.onLine || !canWrite()) return setFull(false);
  await register().catch(() => {});
}
async function register() {
  try {
    const code = await rpc("register_till", { p_shop: state.shop.id, p_name: deviceName() });
    if (!myTill()) localStorage[tillKey()] = JSON.stringify({ code, next: 1 });
    setFull(false);
  } catch (e) {
    setFull(e.code == "err.tillFull");
    throw e;
  }
}
/** "Use as a till" on a device that has none, e.g. after its till was retired. */
export async function registerTill() {
  await register();
  await refresh();
}
function setFull(full) {
  if (state.tillFull == full && !full) return;
  state.tillFull = full;
  emit();
}
// A short name for the till list, so the owner can tell the devices apart.
function deviceName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows PC" : /Mac/.test(ua) ? "Mac" : "";
}

/** Owner: free a till's place, for a phone that is lost, broken or replaced. */
// ---------- places (032) ----------
/** Add a place (no id) or change one: { id, kind: "site" | "bin", parent, code, name }. */
export async function saveLocation({ id = null, kind, parent = null, code, name = "" }) {
  await rpc("save_location", { p_shop: state.shop.id, p_id: id, p_kind: kind, p_parent: parent, p_code: code, p_name: name });
  await refresh();
}
/** Moves qty of a product between places (033); from / to null: Not placed.
 * Queued, so it works offline; checked here first so a mistake shows at once. */
export function moveStock(itemId, from, to, qty) {
  if (state.role == "cashier") fail("err.noPerm");
  const a = { item_id: itemId, from: placeOf(from), to: placeOf(to), qty: +qty };
  const mine = state.places.filter((p) => p.item_id == itemId).map((p) => ({ ...p }));
  apply.moveStock({ items: state.items, item_places: mine, locations: state.locations }, { shopId: state.shop.id }, a);
  return queued("move", a);
}
export async function retireLocation(id) {
  await rpc("retire_location", { p_id: id });
  await refresh();
}

export async function retireTill(code) {
  await rpc("retire_till", { p_shop: state.shop.id, p_code: code });
  await refresh();
}

// Bulk import: new SKUs only, existing ones are skipped. Returns count added.
export async function importItems(list) {
  const fresh = importable(list, state.items, state.packs);
  if (!fresh.length) return 0;
  const rows = await must(
    sb
      .from("items")
      .insert(fresh.map(({ qty, expiry, ...r }) => ({ ...r, barcode: r.barcode || r.sku, shop_id: state.shop.id })))
      .select("id, sku"),
  );
  for (const r of rows) {
    const x = fresh.find((y) => y.sku == r.sku);
    if (x?.qty > 0)
      await must(sb.rpc("adjust_stock", stockParams(r.id, x.qty, "import", x.expiry)));
  }
  await refresh();
  return rows.length;
}

// ---------- orders (029: several products, received in parts) ----------
//
// Making, receiving and closing an order go through the queue like a sale:
// with no internet they are kept on this device, show at once (apply.js) and
// are sent when it is back. The device makes the order's and lines' ids, so
// an order made offline can be received offline before the server has it.

// lines: [{ item_id, qty, cost }]. cost (inbound, owner only) is what one unit
// was agreed at, as for a delivery: a kip amount or { currency, amount, rate }.
export async function createOrder(type, party, lines) {
  const args = {
    id: crypto.randomUUID(),
    type: type == "out" ? "out" : "in",
    party: String(party || "").trim(),
    lines: (lines || []).map((l) => ({ id: crypto.randomUUID(), item_id: l.item_id, qty: +l.qty, ...(type == "in" ? costArg(l.cost) : {}) })),
  };
  // Checked here first, so a mistake shows at once, offline too.
  apply.createOrder({ items: state.items, orders: [], order_lines: [] }, { shopId: state.shop.id }, args);
  await queued("order", args, args.id);
}
// Receives (inbound) or ships (outbound) qty of one line. expiry and batch:
// the date and batch no. on the goods (013, 016); cost: what one unit cost
// (026/027), averaged into the product's cost over qty.
// location: the place (033) the goods go into or leave first; null for none.
export async function receiveLine(lineId, qty, expiry = null, batch = "", cost = null, location = null) {
  const l = state.orderLines.find((x) => x.id == lineId) || fail("err.orderNotFound"),
    o = state.orders.find((x) => x.id == l.order_id) || fail("err.orderNotFound");
  if (o.status == "closed") fail("err.orderClosed");
  if (o.status != "pending") fail("err.orderDone");
  if (!(+qty > 0 && +qty < 1e12)) fail("err.qtyPositive");
  await queued("recv", {
    line_id: l.id,
    order_id: o.id,
    item_id: l.item_id,
    qty: +qty,
    expiry: expiry || null,
    batch: String(batch ?? "").trim(),
    location: placeOf(location),
    ...(o.type == "in" ? costArg(cost) : {}),
  });
}
export const closeOrder = (id) => queued("close", { order_id: id });
export const deleteOrder = (id) => write(sb.rpc("delete_order", { p_order: id }));

// ---------- settings / danger zone ----------

export const setSetting = (k, v) =>
  write(
    sb
      .from("settings")
      .update({ [k]: v, updated_at: new Date().toISOString() })
      .eq("shop_id", state.shop.id),
  );

export const eraseAll = () => write(sb.rpc("erase_shop_data", { p_shop: state.shop.id }));

// ---------- packs and expiring prices (online) ----------

/** Add or change a pack of a product: { name, size, barcode, price, fix? }.
 * Staff may add packs and change unpriced ones, with no price (010). The count
 * changes through set_pack_size, which also moves waiting boxes into stock and
 * corrects f.fix boxes already received at the old count. */
export async function savePack(id, itemId, f) {
  const owner = state.role == "owner",
    row = packRow(f),
    old = id && state.packs.find((p) => p.id == id);
  if (!owner) {
    if (old ? +old.price : row.price) fail("err.noPerm");
    row.price = 0;
  }
  if (!old) return write(sb.from("packs").insert({ ...row, item_id: itemId, shop_id: state.shop.id }));
  const { size, ...rest } = row;
  // The count first: a pack only takes a price once it has one.
  if (size != null && size !== (old.size == null ? null : +old.size))
    await rpc("set_pack_size", { p_pack: id, p_size: size, p_fix_boxes: amount(f.fix) });
  await write(sb.from("packs").update(rest).eq("id", id));
}
/** How many are in one box. Waiting boxes go into stock. */
export const setPackSize = (packId, size, fixBoxes = 0) =>
  write(sb.rpc("set_pack_size", { p_pack: packId, p_size: size, p_fix_boxes: fixBoxes }));
export const deletePack = (id) => write(sb.from("packs").delete().eq("id", id));
/** A lower price for one expiry date of a product; null goes back to normal. */
export const setLotPrice = (itemId, expiry, price) =>
  write(sb.rpc("set_lot_price", { p_item: itemId, p_expiry: expiry, p_price: price }));
/** Correct a batch's expiry date (015). Online only: the batch must be the server's. */
/** Correct a no-date batch's number (019). Online only, like the date. */
export function setUndatedBatch(lotId, batch) {
  if (!navigator.onLine) fail("err.offline");
  return write(sb.rpc("set_undated_lot_batch", { p_lot: lotId, p_batch: String(batch ?? "").trim() }));
}

export function changeLotExpiry(lotId, expiry) {
  if (!navigator.onLine) fail("err.offline");
  return write(sb.rpc("change_lot_expiry", { p_lot: lotId, p_expiry: expiry }));
}

/** Past sales from another POS (import_sales in 007), 500 per call.
 * Returns { added, skipped }. */
export async function importSales(rows, progress = () => {}) {
  const done = { added: 0, skipped: 0 };
  for (let i = 0; i < rows.length; i += 500) {
    const r = await rpc("import_sales", { p_shop: state.shop.id, p_rows: rows.slice(i, i + 500) });
    done.added += r.added;
    done.skipped += r.skipped;
    progress(Math.min(i + 500, rows.length), rows.length);
  }
  await refresh();
  return done;
}
