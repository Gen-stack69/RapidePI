// A small key-value store in IndexedDB, which (unlike localStorage) holds a
// whole shop's data and survives the browser being closed. Four stores:
//   snap    each shop's copy from the server: its head (cursor, settings…)
//   rows    that copy's rows, in parts of a few hundred (key [shop, list,
//           part]), so a change saves only the parts it touched
//   queue   work done on this device that the server doesn't have yet
//   failed  queued work the server refused, kept for the owner to decide
// Without IndexedDB (the unit tests run in Node) it falls back to memory.
const STORES = ["snap", "queue", "failed", "rows"];

let opening = null;
const open = () =>
  (opening ||= new Promise((res, rej) => {
    const r = indexedDB.open("rapidewms", 2);
    r.onupgradeneeded = () => STORES.forEach((s) => r.result.objectStoreNames.contains(s) || r.result.createObjectStore(s));
    r.onsuccess = () => {
      // A newer app in another tab needs to upgrade: let it, and open again next time.
      r.result.onversionchange = () => {
        r.result.close();
        opening = null;
      };
      res(r.result);
    };
    r.onerror = () => rej(r.error);
  }));

const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
const idb = typeof indexedDB != "undefined";

async function tx(store, mode, fn) {
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode),
      r = fn(t.objectStore(store));
    t.oncomplete = () => res(r?.result);
    t.onerror = t.onabort = () => rej(t.error);
  });
}

// Structured copies, as IndexedDB makes, so a caller can't change what is stored.
const copy = (v) => (v === undefined ? v : structuredClone(v));

export const get = (store, key) =>
  idb ? tx(store, "readonly", (s) => s.get(key)) : Promise.resolve(copy(mem[store].get(key)));
export const put = (store, key, value) =>
  idb ? tx(store, "readwrite", (s) => s.put(value, key)) : (mem[store].set(key, copy(value)), Promise.resolve());
export const del = (store, key) =>
  idb ? tx(store, "readwrite", (s) => s.delete(key)) : (mem[store].delete(key), Promise.resolve());
export const all = (store) =>
  idb ? tx(store, "readonly", (s) => s.getAll()) : Promise.resolve([...mem[store].values()].map(copy));

// ---------- a shop's copy, in parts ----------
// Each list is kept in parts of a few hundred rows (delta.js decides which row
// goes in which part). Keys are [shop, list, part]; arrays sort after numbers
// and strings, so [shop, []] ends a shop's range.
const range = (shop) => IDBKeyRange.bound([shop], [shop, []]);
const memKey = (shop, list, part) => JSON.stringify([shop, list, part]);
const memParts = (shop) => [...mem.rows.keys()].filter((k) => JSON.parse(k)[0] == shop);

/** Every saved part of a shop: [list, part, value]. */
export async function loadParts(shop) {
  if (!idb) return memParts(shop).map((k) => [...JSON.parse(k).slice(1), copy(mem.rows.get(k))]);
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction("rows"),
      s = t.objectStore("rows");
    let keys, vals;
    // the same range in one transaction: keys and values come in the same order
    s.getAllKeys(range(shop)).onsuccess = (e) => (keys = e.target.result);
    s.getAll(range(shop)).onsuccess = (e) => (vals = e.target.result);
    t.oncomplete = () => res(vals.map((v, i) => [keys[i][1], keys[i][2], v]));
    t.onerror = t.onabort = () => rej(t.error);
  });
}

/** Save a shop's copy: put: [[list, part, rows]…] (written over), del:
 * [[list, part]…] (now empty), all: drop the shop's old parts first (a whole
 * new copy); head: the copy's head, in snap. One transaction, so the parts on
 * the device always match the head's cursor: if the phone dies halfway,
 * nothing is half saved. */
export async function saveParts(shop, { put = [], del = [], all = false }, head) {
  if (!idb) {
    if (all) memParts(shop).forEach((k) => mem.rows.delete(k));
    for (const [list, part, rows] of put) mem.rows.set(memKey(shop, list, part), copy(rows));
    for (const [list, part] of del) mem.rows.delete(memKey(shop, list, part));
    mem.snap.set(shop, copy(head));
    return;
  }
  const d = await open();
  return new Promise((res, rej) => {
    const t = d.transaction(["rows", "snap"], "readwrite"),
      s = t.objectStore("rows");
    if (all) s.delete(range(shop));
    for (const [list, part, rows] of put) s.put(rows, [shop, list, part]);
    for (const [list, part] of del) s.delete([shop, list, part]);
    t.objectStore("snap").put(head, shop);
    t.oncomplete = () => res();
    t.onerror = t.onabort = () => rej(t.error);
  });
}
