import fs from "node:fs";
// Unit tests for pure front-end logic that needs no browser and no database.
// Run: npm run test:unit
import { pageAll, PAGE } from "../src/data/page.js";
import { backupDate, toKeep } from "./lib/retention.mjs";
import { report, reportSheet, dataSheet } from "../src/lib/report.js";
import { xlsxBlob } from "../src/lib/xlsxw.js";
import { readTable } from "../src/lib/importer.js";
import { receiptHtml, setPaper } from "../src/lib/receipt.js";

let fails = 0;
const ok = async (name, fn) => {
  try {
    await fn();
    console.log("  pass  " + name);
  } catch (e) {
    fails++;
    console.log("  FAIL  " + name + " - " + (e.message || e));
  }
};
const eq = (a, b, what) => {
  if (String(a) !== String(b)) throw new Error(`${what}: expected ${b}, got ${a}`);
};

// A stand-in for PostgREST: holds `rows`, but never returns more than `maxRows`
// in one response, and reports the true total as `count`.
function server(total, { maxRows = PAGE, withCount = true, rows } = {}) {
  const data = rows ?? Array.from({ length: total }, (_, i) => ({ id: i }));
  const calls = [];
  return {
    calls,
    make: () => ({
      range(from, to) {
        calls.push([from, to]);
        const n = Math.min(to - from + 1, maxRows);
        return Promise.resolve({
          data: data.slice(from, from + n),
          error: null,
          count: withCount ? data.length : null,
        });
      },
    }),
  };
}

console.log("Paging reads the whole table");

await ok("a short table is one request", async () => {
  const s = server(12);
  const { rows, total } = await pageAll(s.make);
  eq(rows.length, 12, "rows");
  eq(total, 12, "total");
  eq(s.calls.length, 1, "requests");
});

await ok("an empty table is not an error", async () => {
  const { rows, total } = await pageAll(server(0).make);
  eq(rows.length, 0, "rows");
  eq(total, 0, "total");
});

// The actual bug this fixes: 1001 products, only 1000 ever reached the app.
await ok("1001 rows past a 1000 cap are all returned", async () => {
  const { rows, total } = await pageAll(server(1001).make);
  eq(rows.length, 1001, "rows");
  eq(total, 1001, "total");
  eq(rows[1000].id, 1000, "last row");
});

await ok("2500 rows come back in order with no gaps or repeats", async () => {
  const s = server(2500);
  const { rows } = await pageAll(s.make);
  eq(rows.length, 2500, "rows");
  eq(new Set(rows.map((r) => r.id)).size, 2500, "distinct rows");
  eq(
    rows.every((r, i) => r.id === i),
    true,
    "order preserved",
  );
  eq(JSON.stringify(s.calls), JSON.stringify([[0, 999], [1000, 1999], [2000, 2999]]), "ranges");
});

await ok("a row count that is an exact multiple of the page size terminates", async () => {
  const s = server(2000);
  const { rows } = await pageAll(s.make);
  eq(rows.length, 2000, "rows");
  eq(s.calls.length, 2, "requests"); // must not ask for a third empty page
});

// A project whose Max rows is set below 1000 would make naive paging stop on
// the first short page and silently lose the rest.
await ok("a server cap smaller than the page size still returns everything", async () => {
  const s = server(1200, { maxRows: 400 });
  const { rows, total } = await pageAll(s.make);
  eq(rows.length, 1200, "rows");
  eq(total, 1200, "total");
  eq(s.calls.length, 3, "requests");
});

console.log("Caps and truncation");

await ok("a cap stops the read but still reports the true total", async () => {
  const s = server(5000);
  const { rows, total } = await pageAll(s.make, 50);
  eq(rows.length, 50, "rows");
  eq(total, 5000, "total");
  eq(s.calls.length, 1, "requests");
  eq(rows.length < total, true, "truncation is detectable");
});

await ok("a cap above the table size is not truncation", async () => {
  const { rows, total } = await pageAll(server(30).make, 10000);
  eq(rows.length, 30, "rows");
  eq(rows.length < total, false, "not truncated");
});

await ok("a cap that is not a page multiple asks for exactly the cap", async () => {
  const s = server(5000);
  const { rows } = await pageAll(s.make, 1500);
  eq(rows.length, 1500, "rows");
  eq(JSON.stringify(s.calls), JSON.stringify([[0, 999], [1000, 1499]]), "ranges");
});

console.log("Failure modes");

await ok("without a count it stops on a short page", async () => {
  const s = server(1500, { withCount: false });
  const { rows, total } = await pageAll(s.make);
  eq(rows.length, 1500, "rows");
  eq(total, 1500, "total falls back to what was read");
});

await ok("an error is mapped and thrown, not returned", async () => {
  const make = () => ({ range: () => Promise.resolve({ data: null, error: { message: "boom" } }) });
  let caught;
  try {
    await pageAll(make, Infinity, (e) => new Error("mapped: " + e.message));
  } catch (e) {
    caught = e;
  }
  eq(caught?.message, "mapped: boom", "thrown error");
});

await ok("a server that never satisfies its own count still terminates", async () => {
  // count says there is far more than the server ever hands over.
  const make = () => ({
    range: (from, to) =>
      Promise.resolve({
        data: Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i })),
        error: null,
        count: 1e9,
      }),
  });
  const { rows } = await pageAll(make);
  eq(rows.length, 500 * PAGE, "stops at the guard instead of looping for ever");
});

console.log("\nBackup retention");

// ---------- backup retention ----------
// This policy decides which backups get deleted, so it is worth being sure of.

const NOW = new Date("2026-11-03T12:00:00Z"),
  nameFor = (daysAgo) =>
    "rapidewms-" +
    new Date(NOW - daysAgo * 864e5)
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace(/-\d{3}Z$/, "Z") +
    ".ndjson.gz",
  // One backup a day going back `days` days.
  daily = (days) => Array.from({ length: days }, (_, i) => nameFor(i));

await ok("a filename round-trips back to its date", () => {
  const d = backupDate("rapidewms-2026-11-03T23-40-12Z.ndjson.gz");
  eq(d.toISOString(), "2026-11-03T23:40:12.000Z", "parsed date");
});

await ok("backups named after the rename (rapide-pos-ims-…) are read the same", () => {
  const d = backupDate("rapide-pos-ims-2026-11-03T23-40-12Z.ndjson.gz");
  eq(d && d.toISOString(), "2026-11-03T23:40:12.000Z", "parsed date");
  eq(backupDate("rapide-pos-ims-nonsense.ndjson.gz"), null, "unparseable stamp");
  const keep = toKeep(["rapidewms-2026-11-01T23-40-12Z.ndjson.gz", "rapide-pos-ims-2026-11-03T03-00-00Z.ndjson.gz"], NOW);
  eq(keep.size, 2, "old and new names both kept");
});

await ok("anything that is not a backup file is ignored", () => {
  eq(backupDate("notes.txt"), null, "plain file");
  eq(backupDate("rapidewms-nonsense.ndjson.gz"), null, "unparseable stamp");
  eq(toKeep(["notes.txt", "rapidewms-2026-11-03T23-40-12Z.ndjson.gz"], NOW).has("notes.txt"), false, "kept list");
});

await ok("a fortnight of daily backups is kept in full", () => {
  const names = daily(14);
  eq(toKeep(names, NOW).size, 14, "all kept");
});

await ok("past a fortnight it thins to one a week, not to nothing", () => {
  const keep = toKeep(daily(60), NOW);
  // 14 dailies, then roughly one per week for the remaining 46 days.
  if (keep.size >= 60) throw new Error("nothing was pruned");
  if (keep.size < 18) throw new Error(`pruned too hard: only ${keep.size} left`);
  for (let i = 0; i < 14; i++) if (!keep.has(nameFor(i))) throw new Error(`dropped a backup from ${i} days ago`);
});

await ok("a backup from years ago is never deleted", () => {
  const names = [nameFor(0), nameFor(400), nameFor(800), nameFor(1200)];
  const keep = toKeep(names, NOW);
  eq(keep.size, 4, "all four kept");
});

await ok("only the newest backup of an old year survives", () => {
  // Three from the same long-past year, plus a recent one.
  const old = [nameFor(900), nameFor(950), nameFor(1000)];
  const keep = toKeep([nameFor(0), ...old], NOW);
  eq(keep.has(nameFor(900)), true, "newest of that year kept");
  eq(keep.has(nameFor(1000)), false, "older one pruned");
});

await ok("it never prunes below three files, however old they are", () => {
  const names = [nameFor(900), nameFor(905), nameFor(910)];
  eq(toKeep(names, NOW).size, 3, "all three kept");
});

await ok("pruning is stable: running it twice changes nothing", () => {
  const first = [...toKeep(daily(120), NOW)],
    second = [...toKeep(first, NOW)];
  eq(second.length, first.length, "second pass keeps the same files");
});

console.log("\nExpiry dates");
const X = await import("../src/lib/expiry.js");
const cases = (name, fn, table) =>
  ok(name, () => {
    for (const [input, want] of table) eq(fn(input), want, JSON.stringify(input));
  });

await cases("typed shortcuts at the counter", X.parseTyped, [
  ["1227", "2027-12-31"],
  ["0228", "2028-02-29"], // leap year: end of Feb is the 29th
  ["311227", "2027-12-31"],
  ["122027", "2027-12-31"], // 12/20/27 is no date, so it reads as MMYYYY
  ["31122027", "2027-12-31"],
  ["20271231", "2027-12-31"],
  ["2027-12-31", "2027-12-31"],
  ["31/12/27", "2027-12-31"],
  ["1399", null], // month 13
  ["310227", null], // 31 Feb
  ["", null],
]);
await cases("slashes added while typing digits (iPhone number pad has no /)", X.slashDigits, [
  ["3112", "31/12"],
  ["311227", "31/12/27"],
  ["31122027", "31/12/2027"],
  ["20122027", "20/12/2027"], // 20 Dec, not a year-first date
  ["20271231", "20271231"], // year first: left as typed
  ["1227", "12/27"],
  ["062026", "06/2026"], // month and 4-digit year
  ["31/12/27", "31/12/27"], // already slashed
  ["31.12.27", "31.12.27"], // other characters: left alone
]);
ok("the slashes never change which date is meant", () => {
  for (const d of ["1227", "0228", "311227", "122027", "31122027", "20271231", "20122027", "062026", "150626", "310227", "12345"])
    eq(X.parseTyped(X.slashDigits(d)), X.parseTyped(d), d);
});
await cases("dates as printed on packages", X.parseExpiry, [
  ["EXP 12/05/2027", "2027-05-12"], // day first, as in Laos and Thailand
  ["EXP: 05/12/2027", "2027-12-05"],
  ["BB 2027-03-15", "2027-03-15"],
  ["EXP 12.05.27", "2027-05-12"],
  ["EXP 12/27", "2027-12-31"], // month/year: good to the end of the month
  ["Best before 12 MAY 2027", "2027-05-12"],
  ["BEST BEFORE MAR 2028", "2028-03-31"],
  ["MFG 01/01/26 EXP 01/01/28", "2028-01-01"],
  ["EXP 01/01/28 MFG 01/01/26", "2028-01-01"],
  ["01/01/26 01/07/27", "2027-07-01"], // no words: the later date
  ["ผลิต 01/01/2569 หมดอายุ 01/01/2571", "2028-01-01"], // Thai Buddhist years
  ["ໝົດອາຍຸ 15/08/2027", "2027-08-15"],
  ["HSD 20/10/2026 NSX 20/10/2025", "2026-10-20"], // Vietnamese
  ["EXP O5/1O/2O27", "2027-10-05"], // camera read zeros as the letter O
  ["EXP 311227", "2027-12-31"],
  ["05/13/2027", "2027-05-13"], // a second number over 12: printed month-first
  ["PRICE 12.50 KIP", null],
  ["no date here", null],
]);
await ok("GS1 barcodes give up their expiry date and product number", () => {
  const a = X.parseGS1("(01)08850999320014(17)271231(10)LOT7");
  eq(`${a.gtin} ${a.expiry} ${a.batch}`, "08850999320014 2027-12-31 LOT7", "bracketed");
  const b = X.parseGS1("]d201088509993200141727120010LOT7\x1d21SER1");
  eq(`${b.gtin} ${b.expiry} ${b.batch}`, "08850999320014 2027-12-31 LOT7", "raw, day 00 = end of month");
  eq(X.parseGS1("5449000000996"), null, "a plain EAN-13 is not GS1");
});
await ok("a GS1 code finds the product filed under its EAN-13", () => {
  const items = [
    { sku: "COKE", barcode: "5449000000996" },
    { sku: "MILK", barcode: "8850999320014" },
  ];
  const r = X.lookupCode(items, "(01)08850999320014(17)280131");
  eq(`${r.item.sku} ${r.expiry}`, "MILK 2028-01-31", "match");
  eq(X.lookupCode(items, "coke").item.sku, "COKE", "by SKU");
  eq(X.lookupCode(items, "5449000000996").expiry, null, "plain code has no date");
  eq(X.lookupCode(items, "123").item, undefined, "unknown");
});
await ok("status: expired, expiring soon, fine", () => {
  eq(X.status("2026-01-09", "2026-01-10"), "expired", "yesterday");
  eq(X.status("2026-01-10", "2026-01-10"), "soon", "today");
  eq(X.status("2026-02-09", "2026-01-10"), "soon", "30 days");
  eq(X.status("2026-02-10", "2026-01-10"), "ok", "31 days");
  eq(X.daysLeft("2026-03-01", "2026-02-27"), 2, "across month end");
});

console.log("\nOffline queue");
const Q = await import("../src/data/queue.js");
const net = Object.assign(new Error("Failed to fetch"), { code: "err.offline" });
const isNet = (e) => e.code == "err.offline";
const rec = (op, at, id) => ({ ...Q.record("shopQ", op, {}, id), at });
await ok("sends in the order things happened, not the order they were queued", async () => {
  for (const r of [
    rec("sale", "2026-11-07T10:05:00Z", "q-2"),
    rec("sale", "2026-11-07T10:01:00Z", "q-1"),
    rec("void", "2026-11-07T10:09:00Z", "q-3"),
  ])
    await Q.add(r);
  const seen = [];
  const out = await Q.flush("shopQ", async (r) => seen.push(r.id), isNet);
  eq(seen.join(","), "q-1,q-2,q-3", "order");
  eq(out.sent.length, 3, "sent");
  eq((await Q.pending("shopQ")).length, 0, "queue empty");
});
await ok("no connection: stops, keeps the rest, marks them offline", async () => {
  await Q.add(rec("sale", "2026-11-07T11:00:00Z", "n-1"));
  await Q.add(rec("adjust", "2026-11-07T11:01:00Z", "n-2"));
  const out = await Q.flush("shopQ", async (r) => {
    if (r.id == "n-2") throw net;
  }, isNet);
  eq(out.stopped, true, "stopped");
  eq((await Q.pending("shopQ")).map((r) => r.id + ":" + r.offline).join(","), "n-2:true", "left");
  await Q.flush("shopQ", async () => {}, isNet);
});
await ok("refused by the server: goes to the couldn't-send list, the rest still go", async () => {
  await Q.add(rec("writeoff", "2026-11-07T12:00:00Z", "r-1"));
  await Q.add(rec("sale", "2026-11-07T12:01:00Z", "r-2"));
  const seen = [];
  await Q.flush("shopQ", async (r) => {
    if (r.id == "r-1") throw new Error("lot not found");
    seen.push(r.id);
  }, isNet);
  eq(seen.join(","), "r-2", "sent");
  eq((await Q.failed("shopQ")).map((r) => r.id + ":" + r.error.message).join(","), "r-1:lot not found", "failed");
  await Q.retry("r-1");
  eq((await Q.pending("shopQ")).length, 1, "back in the queue");
  await Q.flush("shopQ", async () => {}, isNet);
  eq((await Q.failed("shopQ")).length, 0, "list empty");
});
await ok("refused while the person waits: the error goes back to them", async () => {
  await Q.add(rec("sale", "2026-11-07T13:00:00Z", "f-1"));
  const out = await Q.flush("shopQ", async () => {
    throw new Error("not enough stock");
  }, isNet, "f-1");
  eq(out.freshError?.message, "not enough stock", "error");
  eq((await Q.failed("shopQ")).length + (await Q.pending("shopQ")).length, 0, "not kept");
});

console.log("\nOffline copy (apply.js, the same rules as the database)");
const AP = await import("../src/data/apply.js");

await ok("only-what-changed: merged rows replace, join and leave", async () => {
  const { mergeChanges } = await import("../src/data/delta.js");
  const NOW = Date.parse("2026-11-23T12:00:00Z"),
    at = (d) => new Date(NOW - d * 864e5).toISOString();
  const server = {
    shop: { id: "s", name: "Old name" },
    items: [{ id: "a", sku: "B", qty: 5 }, { id: "b", sku: "A", qty: 1 }],
    lots: [{ id: "l1", expiry: "2027-01-01", qty: 5 }],
    ulots: [{ id: "u1", expiry: null, batch: "X", qty: 2, created_at: at(1) }],
    movements: [{ id: "m-old", created_at: at(40) }, { id: "m1", created_at: at(1) }],
    sales: [{ id: "s1", created_at: at(1), status: "paid" }],
    saleLines: [],
    orders: [], tills: [], packs: [{ id: "p1", created_at: at(2) }], packReceipts: [], customers: [],
    settings: { vat_rate: 10 },
  };
  const out = mergeChanges(server, {
    items: [{ id: "a", sku: "B", qty: 4 }, { id: "c", sku: "C", qty: 9 }],
    lots: [{ id: "l1", expiry: "2027-01-01", qty: 4 }, { id: "u2", expiry: null, batch: "Y", qty: 1, created_at: at(0) }],
    movements: [{ id: "m2", created_at: at(0) }],
    sales: [{ id: "s1", created_at: at(1), status: "void" }],
    settings: { vat_rate: 7 },
    shop: { id: "s", name: "New name" },
    deleted: [{ t: "packs", id: "p1" }, { t: "lots", id: "u1" }],
  }, NOW);
  eq(out.items.map((i) => i.sku + i.qty).join(), "A1,B4,C9", "items replaced, added, sorted by SKU");
  eq(out.lots.map((l) => l.qty).join(), "4", "dated batch updated");
  eq(out.ulots.map((l) => l.batch).join(), "Y", "no-date batch deleted and added");
  eq(out.movements.map((m) => m.id).join(), "m2,m1", "newest first, older than 30 days gone");
  eq(out.sales[0].status, "void", "a voided sale");
  eq(out.packs.length, 0, "deleted pack");
  eq(out.settings.vat_rate, 7, "settings");
  eq(out.shop.name, "New name", "shop");
  eq(server.items[0].qty, 5, "the old copy is untouched");
});

// The copy on the device is saved row by row (cache.js): after a change only
// the changed rows, not the whole shop again.
const phoneCopy = () => {
  const NOW = Date.parse("2026-12-11T12:00:00Z"),
    at = (d) => new Date(NOW - d * 864e5).toISOString();
  const before = {
    shop: { id: "shopR", name: "R" },
    items: [{ id: "a", sku: "A", qty: 5 }, { id: "b", sku: "B", qty: 1 }, { id: "c", sku: "C", qty: 2 }],
    lots: [{ id: "l1", item_id: "a", expiry: "2027-01-01", qty: 5 }],
    ulots: [{ id: "u1", item_id: "b", expiry: null, batch: "X", qty: 1, created_at: at(3) }],
    movements: [{ id: "m-old", created_at: at(40) }, { id: "m1", created_at: at(1) }],
    sales: [{ id: "s1", created_at: at(1), status: "done" }],
    saleLines: [{ id: "sl1", sale_id: "s1", created_at: at(1) }],
    orders: [], orderLines: [], tills: [{ id: "t1", created_at: at(9) }], packs: [], packReceipts: [], customers: [],
    locations: [], places: [], transfers: [], returns: [], waiting: [],
    settings: { vat_rate: 10 },
    cursor: "c1",
  };
  return { NOW, at, before };
};

await ok("phone copy: after a change only the parts it touched are saved", async () => {
  const { mergeChanges, partDiff, allParts } = await import("../src/data/delta.js");
  const { NOW, at, before } = phoneCopy();
  // a big shop: 2,000 products
  before.items = Array.from({ length: 2000 }, (_, i) => ({ id: "it" + i, sku: "S" + String(i).padStart(4, "0"), qty: 5 }));
  // a sale on another till: one product's stock, one sale and its line; a
  // batch gets its date; m-old is now past 30 days; a product is deleted
  const after = mergeChanges(
    before,
    {
      items: [{ id: "it7", sku: "S0007", qty: 4 }],
      lots: [{ id: "u1", item_id: "b", expiry: "2027-03-01", batch: "X", qty: 1, created_at: at(3) }],
      sales: [{ id: "s2", created_at: at(0), status: "done" }],
      sale_lines: [{ id: "sl2", sale_id: "s2", created_at: at(0) }],
      deleted: [{ t: "items", id: "it9" }],
    },
    NOW,
  );
  eq(after.tills === before.tills, true, "a list nothing happened to is the same list");
  const d = partDiff(before, after),
    lists = (L) => [...new Set(L.map(([k]) => k))].sort().join();
  eq(lists(d.put), "items,lots,movements,saleLines,sales", "saved: the parts of the changed lists only");
  // only a product's stock changed (the usual sale): one part, and not the order
  const sale = partDiff(before, mergeChanges(before, { items: [{ id: "it7", sku: "S0007", qty: 4 }] }, NOW));
  eq(sale.put.filter(([k]) => k == "items").map(([, p]) => (p == "order" ? p : "part")).join(), "part", "one product changed: one part saved, no order");
  const itemRows = d.put.filter(([k, p]) => k == "items" && p != "order").reduce((n, [, , rows]) => n + rows.length, 0);
  eq(itemRows > 0 && itemRows < 100, true, `products saved: ${itemRows} of 2,000, not all`);
  eq(d.put.some(([k, , rows]) => k == "items" && rows.some((r) => r.id == "it7" && r.qty == 4)), true, "the changed product is in what is saved");
  eq(!d.put.some(([, , rows]) => rows.some((r) => r.id == "it9")), true, "the deleted product is not");
  eq(d.put.some(([k]) => k == "movements") || d.del.some(([k]) => k == "movements"), true, "the part that lost m-old (past 30 days) is saved too");
  const same = partDiff(after, after);
  eq(same.put.length + same.del.length, 0, "nothing changed, nothing saved");
  eq(allParts(after).length < 200, true, "a whole copy is a few parts, not one record per row");
});

await ok("phone copy: saved in parts, it opens exactly as it was", async () => {
  const C = await import("../src/data/cache.js");
  const { mergeChanges, partDiff, allParts, fromParts } = await import("../src/data/delta.js");
  const { NOW, at, before } = phoneCopy();
  const after = mergeChanges(
    before,
    { items: [{ id: "b", sku: "B", qty: 0 }, { id: "d", sku: "D", qty: 7 }], lots: [{ id: "u2", item_id: "d", expiry: null, batch: "Y", qty: 7, created_at: at(0) }], deleted: [{ t: "lots", id: "l1" }] },
    NOW,
  );
  await C.saveParts("shopR", { put: allParts(before), all: true }, { v: 6, cursor: "c1" });
  await C.saveParts("shopR", partDiff(before, after), { v: 6, cursor: "c2" });
  // another shop's parts are kept apart
  await C.saveParts("shopOther", { put: [["items", 0, [{ id: "z", sku: "Z" }]]], all: true }, { v: 6 });
  const back = fromParts(await C.loadParts("shopR")),
    ids = (c) => ["items", "lots", "ulots", "movements", "sales", "saleLines", "tills"].map((k) => k + "=" + c[k].map((r) => r.id + (r.qty ?? "")).join("|")).join(" ");
  eq(ids(back), ids(after), "the same rows, in the same order");
  eq((await C.get("snap", "shopR")).cursor, "c2", "the head moved on with the rows");
  // a whole new copy replaces the old parts
  await C.saveParts("shopR", { put: [["items", 3, [{ id: "n", sku: "N" }]]], all: true }, { v: 6, cursor: "c3" });
  eq(fromParts(await C.loadParts("shopR")).items.map((i) => i.id).join(), "n", "whole copy replaced");
  eq((await C.loadParts("shopOther")).length, 1, "the other shop untouched");
  // a saved order that doesn't match the rows is not trusted: the list is sorted
  const odd = fromParts([["items", 1, [{ id: "y", sku: "B" }, { id: "x", sku: "A" }]], ["items", "order", ["y", "x", "w"]]]);
  eq(odd.items.map((i) => i.sku).join(), "A,B", "sorted when the order doesn't match");
});

// The manager PIN (039): kept as a salted hash, checked on the device.
await ok("manager PIN: a right PIN passes, a wrong one doesn't, the PIN itself isn't kept", async () => {
  const P = await import("../src/lib/pin.js");
  const rec = await P.makePin("2580", 1000);
  eq(JSON.stringify(rec).includes("2580"), false, "no PIN in what is kept");
  eq(await P.checkPin("2580", rec), true, "right");
  eq(await P.checkPin("2581", rec), false, "wrong");
  eq((await P.makePin("2580", 1000)).hash == rec.hash, false, "a new salt each time");
  eq([P.validPin("123"), P.validPin("1234"), P.validPin("123456"), P.validPin("1234567"), P.validPin("12a4")].join(), "false,true,true,false,false", "4–6 digits");
});
await ok("manager PIN: asked by risk", async () => {
  const { needsPin } = await import("../src/lib/pin.js");
  const off = { pin_on: false },
    on = { pin_on: true, pin_over: null },
    over = { pin_on: true, pin_over: 500000 };
  eq(needsPin(off, "out"), false, "setting off");
  eq(needsPin(on, "out"), true, "write-offs always");
  eq(needsPin(on, "approve", { short: false, value: 9e9 }), false, "a full delivery, no amount set");
  eq(needsPin(on, "approve", { short: true, value: 1 }), true, "a short delivery");
  eq(needsPin(over, "approve", { value: 499999 }), false, "under the amount");
  eq(needsPin(over, "approve", { value: 500000 }), true, "at the amount");
  eq(needsPin({ pin_on: true, pin_over: 0 }, "approve", { value: 0 }), true, "0: every delivery");
  const { pinChecked } = await import("../src/lib/pin.js");
  eq(pinChecked(on, "approve", { value: 1 }, ""), false, "a complete, cheap delivery with the PIN box empty: not checked");
  eq(pinChecked(on, "approve", { value: 1 }, "121212"), true, "but a PIN typed there is checked (a wrong one is refused)");
  eq(pinChecked(off, "out", {}, "1234"), true, "typed with the setting off: checked too");
});
await ok("manager PIN: remembered 5 minutes for deliveries only, 5 wrong tries lock it", async () => {
  const P = await import("../src/lib/pin.js");
  const rec = await P.makePin("4826", 1000),
    m = new Map(),
    box = { get: (k) => m.get(k), set: (k, v) => m.set(k, v) },
    t0 = 1e12;
  eq(await P.tryPin(box, null, "4826", t0), "none", "no PIN set");
  eq(await P.tryPin(box, rec, "4826", t0), "ok", "right");
  eq(P.remembered(box, "approve", t0 + 4 * 60e3), true, "a delivery: remembered after 4 min");
  eq(P.remembered(box, "approve", t0 + 6 * 60e3), false, "a delivery: asked again after 6 min");
  eq(P.remembered(box, "out", t0 + 1), false, "a write-off: asked every time, even right after a right PIN");
  for (let i = 1; i < 5; i++) eq(await P.tryPin(box, rec, "0000", t0), "wrong", "wrong " + i);
  eq(await P.tryPin(box, rec, "0000", t0), "locked", "the 5th wrong try locks");
  eq(await P.tryPin(box, rec, "4826", t0 + 60e3), "locked", "even the right PIN waits");
  eq(P.lockedFor(box, t0 + 60e3), 4, "4 minutes left");
  eq(await P.tryPin(box, rec, "4826", t0 + 5 * 60e3 + 1), "ok", "unlocked after 5 min");
});

await ok("invite links go to the right site", async () => {
  const { inviteLink } = await import("../src/lib/invite.js");
  eq(inviteLink("ABCD2345", "cashier"), "https://cashier.rapideims.com/#join=ABCD2345", "cashier");
  eq(inviteLink("ABCD2345", "staff"), "https://app.rapideims.com/#join=ABCD2345", "manager");
});

await ok("dashboard movement chart leaves voided sales out", () => {
  const sales = [
      { id: "s1", status: "done" },
      { id: "s2", status: "void" },
    ],
    moves = [
      { type: "in", qty: 50, sale_id: null, note: "delivery" },
      { type: "out", qty: 3, sale_id: "s1", note: "" },
      { type: "out", qty: 5, sale_id: "s2", note: "" }, // the voided sale
      { type: "in", qty: 5, sale_id: "s2", note: "void" }, // its stock coming back
      { type: "out", qty: 2, sale_id: null, note: "write-off" },
    ];
  eq(AP.moveFlow(moves, sales).join(","), "50,5", "in,out");
});
const shopDb = () => ({
  items: [
    { id: "i1", shop_id: "s", sku: "MILK", name: "Milk", qty: 20, min_qty: 0, price: 10000, price_wholesale: 9000, wholesale_min_qty: 12 },
  ],
  lots: [
    { id: "l1", shop_id: "s", item_id: "i1", expiry: "2000-01-01", qty: 6 },
    { id: "l2", shop_id: "s", item_id: "i1", expiry: "2099-01-01", qty: 4 },
    { id: "l3", shop_id: "s", item_id: "i1", expiry: "2099-03-01", qty: 8 },
  ],
  movements: [],
  sales: [],
  sale_lines: [],
  orders: [],
  settings: {},
});
const lotList = (d) => d.lots.map((l) => `${l.expiry}:${l.qty}`).join(" ");
const C0 = { shopId: "s", at: "2026-11-07T10:00:00Z" };
await ok("takes in-date lots soonest first, then undated, then expired (as test-db)", async () => {
  const d = shopDb();
  AP.stockMove(d, C0, "i1", -5, "x");
  eq(lotList(d), "2000-01-01:6 2099-03-01:7", "after 5");
  AP.stockMove(d, C0, "i1", -8, "x");
  eq(lotList(d), "2000-01-01:6", "after 13");
  AP.stockMove(d, C0, "i1", -2, "x");
  eq(lotList(d), "2000-01-01:5", "after 15");
});
await ok("online it refuses to go below zero; offline it goes below and drops every lot", async () => {
  const d = shopDb();
  let threw = false;
  try {
    AP.stockMove(d, C0, "i1", -21, "x");
  } catch (e) {
    threw = e.code == "err.stock";
  }
  eq(threw, true, "refused");
  AP.stockMove(d, { ...C0, short: true }, "i1", -21, "x");
  eq(`${d.items[0].qty} [${lotList(d)}]`, "-1 []", "below zero");
  AP.stockMove(d, C0, "i1", 5, "in", "2099-05-01");
  eq(`${d.items[0].qty} [${lotList(d)}]`, "4 [2099-05-01:4]", "hole filled first");
});
await ok("an offline sale keeps its price and time; a resend is the same sale", async () => {
  const d = shopDb(),
    args = { id: "q-c1", client_id: "c1", lines: [{ item_id: "i1", qty: 2, price: 7000 }], paid: 1e9 };
  const s = AP.sale(d, { ...C0, short: true }, args);
  eq(`${s.total} ${s.created_at} ${d.items[0].qty}`, "14000 2026-11-07T10:00:00Z 18", "sale");
  eq(AP.sale(d, { ...C0, short: true }, args) === s, true, "same sale");
  eq(d.items[0].qty, 18, "stock once");
  AP.voidSale(d, C0, s);
  AP.voidSale(d, C0, s);
  eq(`${d.items[0].qty} ${s.status}`, "20 void", "voided once");
});
await ok("batch numbers: added beside the ones already there, each once (= lot_batch_add)", async () => {
  eq(AP.addBatch(null, "L1"), "L1", "first");
  eq(AP.addBatch("L1", " l1 "), "L1", "same number, any case");
  eq(AP.addBatch("L1", "L2"), "L1, L2", "second delivery");
  eq(AP.addBatch("L1, L2", ""), "L1, L2", "nothing typed");
  const d = { lots: [{ id: "x", item_id: "i", expiry: "2027-01-01", qty: 3, batch: null }] };
  AP.setBatch(d, "i", "2027-01-01", "A9");
  AP.setBatch(d, "i", "2027-01-01", "B2");
  eq(d.lots[0].batch, "A9, B2", "received twice");
  AP.setBatch(d, "i", "2027-01-01", "C3", false);
  eq(d.lots[0].batch, "C3", "corrected");
  AP.setBatch(d, "i", "2027-01-01", " ", false);
  eq(d.lots[0].batch, null, "cleared");
  AP.setBatch(d, "i", "2030-01-01", "Z");
  eq(d.lots.length, 1, "no batch on that date: nothing made");
});
await ok("latest arrivals: a delivery joining a batch on the same date counts, a void doesn't", async () => {
  const { lastReceived } = await import("../src/lib/expiry.js");
  const s = {
    lots: [
      { item_id: "i", expiry: "2027-01-01", created_at: "2026-10-01T08:00:00Z" },
      { item_id: "i", expiry: "2027-06-01", created_at: "2026-11-01T08:00:00Z" },
    ],
    movements: [
      { type: "in", item_id: "i", expiry: "2027-01-01", created_at: "2026-10-01T08:00:00Z" },
      { type: "in", item_id: "i", expiry: "2027-01-01", created_at: "2026-11-20T09:00:00Z" },
      { type: "in", item_id: "i", expiry: "2027-06-01", created_at: "2026-11-21T10:00:00Z", sale_id: "s1" },
      { type: "out", item_id: "i", expiry: "2027-01-01", created_at: "2026-11-21T11:00:00Z" },
    ],
  };
  const m = lastReceived(s);
  eq(m.get("i|2027-01-01"), "2026-11-20T09:00:00Z", "second delivery on the same date");
  eq(m.get("i|2027-06-01"), "2026-11-01T08:00:00Z", "a void is not a delivery: falls back to the batch");
});
await ok("a sale keeps the batch numbers it left from, a void puts them back (= 017)", async () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-11-21T10:00:00Z", short: true },
    d = {
      items: [{ id: "m", shop_id: shopId, sku: "MILK", name: "Milk", qty: 5, price: 10, min_qty: 0 }],
      packs: [],
      lots: [
        { id: "a", shop_id: shopId, item_id: "m", expiry: "2099-01-01", qty: 2, batch: "L100" },
        { id: "b", shop_id: shopId, item_id: "m", expiry: "2099-06-01", qty: 3, batch: "L200" },
      ],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  const s = AP.sale(d, ctx, { id: "x1", client_id: "x1", lines: [{ item_id: "m", qty: 3 }], paid: 1e9 });
  eq(AP.saleBatches(d.movements, s.id).get("m"), "L100, L200", "both batches on the receipt");
  eq(d.lots.length, 1, "the first batch was emptied");
  AP.voidSale(d, ctx, s);
  eq(d.lots.find((l) => l.expiry == "2099-01-01")?.batch, "L100", "void: the number is back on its batch");
});
await ok("no-date deliveries each become a batch with its own qty, sold oldest first, a void puts them back (= 019)", async () => {
  const shopId = "s",
    t0 = Date.parse("2026-11-21T10:00:00Z"),
    ctx = (n) => ({ shopId, at: new Date(t0 + n * 60e3).toISOString(), short: true }),
    d = {
      items: [{ id: "w", shop_id: shopId, sku: "TIGER", name: "Tigerhead water", qty: 0, price: 5, min_qty: 0 }],
      packs: [],
      lots: [],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  const nd = () => d.ulots.map((l) => `${l.batch}=${l.qty}`).join(",");
  AP.stockMove(d, ctx(0), "w", 2, "old stock"); // no date, no number
  AP.stockMove(d, ctx(1), "w", 4, "scan");
  AP.setBatch(d, "w", null, "TH-01");
  AP.stockMove(d, ctx(2), "w", 6, "scan");
  AP.setBatch(d, "w", null, "TH-02");
  eq(nd(), "TH-01=4,TH-02=6", "two batches, each its own qty");
  const s = AP.sale(d, ctx(3), { id: "x3", client_id: "x3", lines: [{ item_id: "w", qty: 7 }], paid: 1e9 });
  eq(AP.saleBatches(d.movements, s.id).get("w"), "TH-01, TH-02", "on the receipt");
  eq(nd(), "TH-02=5", "free stock first, then the oldest batch");
  AP.voidSale(d, ctx(4), s);
  eq(nd().split(",").sort().join(","), "TH-01=4,TH-02=6", "void: batches back as they left, into the batch still there (020)");
  eq(d.items[0].qty, 12, "stock back");
  AP.setUndatedBatch(d, d.ulots[0].id, "TH-0X");
  eq(d.ulots[0].batch, "TH-0X", "number corrected");
});
await ok("receipt numbers: the till's own when it has one", async () => {
  eq(AP.saleNo({ till: "B", till_no: 42 }), "B-0042", "till");
  eq(AP.saleNo({ receipt_no: 7 }), "7", "server");
  eq(AP.saleNo({}), "…", "not yet");
});

console.log("Packs, expiring price, VAT (apply.js = create_sale)");
const packDb = () => {
  const d = shopDb();
  d.packs = [{ id: "p1", shop_id: "s", item_id: "i1", name: "Crate", size: 6, barcode: "CR-1", price: 54000 }];
  d.settings = { s: { vat_rate: 10 } };
  return d;
};
await ok("a pack line takes size × packs, at the pack price, and records the pack", async () => {
  const d = packDb(),
    s = AP.sale(d, C0, { client_id: "pk1", paid: 1e9, lines: [{ item_id: "i1", qty: 2, pack_id: "p1" }] });
  eq(d.items[0].qty, 8, "stock");
  eq(`${s.total} ${d.sale_lines[0].qty} ${d.sale_lines[0].pack_qty} ${d.sale_lines[0].pack_name}`, "108000 12 2 Crate", "line");
});
await ok("VAT inside the total, rounded like the database", async () => {
  const d = packDb(),
    s = AP.sale(d, C0, { client_id: "pk2", paid: 1e9, lines: [{ item_id: "i1", qty: 2, pack_id: "p1" }] });
  eq(`${s.vat} ${s.vat_rate}`, "9818.18 10", "vat");
  eq(AP.vatOf(210000, 10), 19090.91, "as test-db");
  eq(AP.vatOf(5000, 0), 0, "no VAT");
});
await ok("weighed goods: 1.1 kg × ₭1,500 is exactly ₭1,650, and ₭1,650 cash pays it", async () => {
  const d = packDb();
  d.items[0].price = 1500;
  const s = AP.sale(d, C0, { client_id: "kg1", paid: 1650, lines: [{ item_id: "i1", qty: 1.1 }] });
  eq(`${s.total} ${s.change_due} ${d.sale_lines[0].line_total}`, "1650 0 1650", "exact");
  eq(AP.exact(2.3 * 1500), 3450, "2.3 kg");
});
await ok("an expiring-price batch sells first, at its price", async () => {
  const d = packDb();
  d.lots.find((l) => l.expiry == "2099-03-01").price = 4000;
  const s = AP.sale(d, C0, { client_id: "cut1", paid: 1e9, lines: [{ item_id: "i1", qty: 3, expiry: "2099-03-01" }] });
  eq(s.total, 12000, "total");
  eq(lotList(d), "2000-01-01:6 2099-01-01:4 2099-03-01:5", "that batch");
});
await ok("pack and plain lines of one product stay separate lines", async () => {
  const d = packDb(),
    s = AP.sale(d, C0, { client_id: "mix1", paid: 1e9, lines: [{ item_id: "i1", qty: 1, pack_id: "p1" }, { item_id: "i1", qty: 2 }] });
  eq(`${d.sale_lines.length} ${s.total}`, "2 74000", "lines");
});
await ok("lookupCode finds a product by its pack's barcode", async () => {
  const d = packDb(),
    r = X.lookupCode(d.items, "CR-1", d.packs);
  eq(`${r.item?.sku} ${r.pack?.name}`, "MILK Crate", "found");
  eq(X.lookupCode(d.items, "CR-1").item, undefined, "not without packs");
});

console.log("Receiving boxes (apply.js = receive_pack / set_pack_size)");
const FB = await import("../src/data/fields.js");
const boxDb = () => {
  const d = packDb();
  d.packs.push({ id: "p2", shop_id: "s", item_id: "i1", name: "Box", size: null, barcode: "BX-1", price: 0 });
  d.pack_receipts = [];
  return d;
};
const failsWith = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return "no error";
};
await ok("boxes with no count wait and add nothing to stock", async () => {
  const d = boxDb();
  AP.receivePack(d, C0, "p2", 5, "2099-09-01");
  eq(d.items[0].qty, 20, "stock");
  eq(FB.waitingBoxes(d.pack_receipts, "p2"), 5, "waiting");
});
await ok("counting puts every waiting box in stock, at its date (as test-db)", async () => {
  const d = boxDb();
  AP.receivePack(d, C0, "p2", 5, "2099-09-01");
  AP.setPackSize(d, C0, "p2", 12);
  eq(d.items[0].qty, 80, "stock");
  eq(FB.waitingBoxes(d.pack_receipts, "p2"), 0, "waiting");
  eq(lotList(d).includes("2099-09-01:60"), true, "lot");
});
await ok("a counted box goes straight in; a wrong count is fixed by the boxes given", async () => {
  const d = boxDb();
  AP.receivePack(d, C0, "p1", 2); // crate of 6
  eq(d.items[0].qty, 32, "after crates");
  AP.setPackSize(d, C0, "p1", 5, 2);
  eq(d.items[0].qty, 30, "fixed");
  eq(d.movements.filter((m) => m.note == "box count fixed").reduce((a, m) => a + m.qty, 0), 2, "movement");
});
await ok("staff can't recount a priced pack; counts must be more than 1", async () => {
  const d = boxDb();
  eq(failsWith(() => AP.setPackSize(d, C0, "p1", 8, 0, false)), "err.noPerm", "priced");
  eq(failsWith(() => AP.setPackSize(d, C0, "p2", 1)), "err.packSize", "size 1");
  eq(failsWith(() => AP.receivePack(d, C0, "p2", 0)), "err.qtyPositive", "0 boxes");
});
await ok("a pack form may leave the count empty, but then it has no price", async () => {
  eq(FB.packRow({ name: "Box", size: "" }).size, null, "count later");
  eq(failsWith(() => FB.packRow({ name: "Box", size: "", price: 5000 })), "err.packCountFirst", "price first");
  eq(failsWith(() => FB.packRow({ name: "Box", size: "1" })), "err.packSize", "size 1");
});

console.log("Import from another POS");
const IM = await import("../src/lib/importer.js");
const F = await import("../src/data/fields.js");
await ok("Loyverse item columns are recognised", async () => {
  const head = ["Handle", "SKU", "Name", "Category", "Sold by weight", "Default price", "Cost", "Barcode", "In stock [Main shop]", "Low stock [Main shop]"],
    m = IM.guessColumns(head, "products");
  eq(`${m.sku} ${m.name} ${m.category} ${m.price} ${m.cost} ${m.barcode} ${m.qty} ${m.min_qty} ${m.unit}`, "1 2 3 5 6 7 8 9 -1", "map");
  eq(IM.guessKind(head), "products", "kind");
});
await ok("this app's own Inventory export is recognised", async () => {
  const head = ["SKU", "Name", "Category", "Barcode", "Qty", "Min", "Cost (LAK)", "Price (LAK)", "Wholesale (LAK)", "Wholesale min", "Value (LAK)", "Kind", "Next expiry", "Unit"],
    m = IM.guessColumns(head, "products");
  eq(`${m.qty} ${m.min_qty} ${m.cost} ${m.price} ${m.price_wholesale} ${m.wholesale_min_qty} ${m.kind} ${m.unit}`, "4 5 6 7 8 9 11 13", "map");
});
await ok("a price list written the Lao way imports at the right prices", async () => {
  const head = ["SKU", "Name", "Qty", "Cost", "Price"],
    rows = [
      ["BEER", "Beerlao", "24", "9.500", "12.000"],
      ["RICE", "Rice 1kg", "1,5", "8.000", "10.000"],
    ],
    m = IM.guessColumns(head, "products");
  const { records } = IM.build("products", rows, m);
  eq(records.map((r) => `${r.sku}:${r.qty}:${r.cost}:${r.price}`).join(" "), "BEER:24:9500:12000 RICE:1.5:8000:10000", "rows");
});
await ok("an imported product keeps its expiry date and becomes consumable", async () => {
  const head = ["SKU", "Name", "Qty", "Kind", "Next expiry"],
    rows = [
      ["MILK", "Milk", "12", "durable", "2026-12-05"],
      ["EGG", "Eggs", "30", "", new Date(2027, 0, 31)],
      ["BOLT", "Bolt", "5", "durable", ""],
      ["X", "Bad date", "1", "", "not a date"],
    ],
    m = IM.guessColumns(head, "products");
  eq(m.expiry, 4, "column");
  const { records } = IM.build("products", rows, m);
  eq(records.map((r) => `${r.sku}:${r.kind}:${r.expiry}`).join(" "), "MILK:consumable:2026-12-05 EGG:consumable:2027-01-31 BOLT:durable:null X:durable:null", "rows");
});
await ok("receipt files are recognised", async () => {
  eq(IM.guessKind(["Date", "Receipt number", "Receipt type", "SKU", "Item", "Quantity", "Gross sales"]), "sales", "sales");
});
await ok("money and dates as other systems write them", async () => {
  eq(IM.number("₭12,000"), 12000, "kip");
  eq(IM.number("฿1,234.50"), 1234.5, "baht");
  eq(isNaN(IM.number("")), true, "blank");
  // Lao style (dots for thousands, comma for decimals), decided once per file
  eq(IM.numberStyle(["12.000", "5.000", "8.500"]), "comma", "Lao price list");
  eq(IM.numberStyle(["1,5", "2,75"]), "comma", "Lao decimals");
  eq(IM.numberStyle(["12,000", "1,234.50"]), "dot", "English");
  eq(IM.numberStyle(["1,500", "2,000"]), "dot", "1,500 alone stays one thousand five hundred");
  eq(IM.numberStyle(["12.5", "3"]), "dot", "English decimals");
  eq(`${IM.number("12.000", "comma")} ${IM.number("1.234.567", "comma")} ${IM.number("1,5", "comma")} ${IM.number("1.234,50", "comma")}`, "12000 1234567 1.5 1234.5", "read the Lao way");
  eq(IM.number("1,5"), 15, "the English way, unchanged");
  const d = IM.parseDate("14/11/2026 13:05", "dmy");
  eq(`${d.getDate()}/${d.getMonth() + 1} ${d.getHours()}:${d.getMinutes()}`, "14/11 13:5", "day first");
  eq(IM.dateOrder(["11/02/26 1:05 PM", "11/14/26 9:00 AM"]), "mdy", "month first seen");
  const m = IM.parseDate("11/14/26 1:05 PM", "mdy");
  eq(`${m.getFullYear()} ${m.getMonth() + 1} ${m.getDate()} ${m.getHours()}`, "2026 11 14 13", "US with PM");
  eq(IM.parseDate("12 AM", "dmy"), null, "not a date");
  eq(IM.parseDate("31/02/2026", "dmy"), null, "no 31 February");
});
await ok("receipt rows become sales; refunds are left out", async () => {
  const head = ["Date", "Receipt number", "Receipt type", "SKU", "Item", "Quantity", "Gross sales", "Discounts", "Payment type", "Customer name"],
    rows = [
      ["05/01/2026 10:00", "1-1001", "Sale", "CAN", "Soda", "3", "27,000", "0", "Cash", "Mr Somchai"],
      ["05/01/2026 10:00", "1-1001", "Sale", "", "Bread", "1", "5000", "1000", "Cash", ""],
      ["06/01/2026 11:00", "1-1002", "Refund", "CAN", "Soda", "1", "9000", "0", "Cash", ""],
      ["07/01/2026 12:00", "1-1003", "Sale", "CAN", "Soda", "2", "18000", "0", "BCEL OnePay", ""],
    ],
    { records } = IM.build("sales", rows, IM.guessColumns(head, "sales"));
  eq(records.map((s) => `${s.ref}:${s.lines.length}:${s.discount}:${s.method}`).join(" "), "1-1001:2:1000:cash 1-1003:1:0:transfer", "sales");
  eq(`${records[0].lines[0].price} ${records[0].customer}`, "9000 undefined", "price from the line total; customers are not imported");
});
await ok("an imported sale is history: no stock moves, a repeat adds nothing (as test-db)", async () => {
  const d = { ...shopDb(), customers: [], settings: { s: { vat_rate: 10 } } },
    row = { ref: "R-1", at: "2026-01-05T03:00:00Z", customer: { name: "Mr Somchai", phone: "020 9" }, discount: 1000,
      lines: [{ sku: "milk", qty: 2, price: 10000 }, { name: "Gone", qty: 1, price: 1000 }] };
  eq(AP.importSale(d, C0, row, 1), true, "added");
  eq(AP.importSale(d, C0, row, 2), false, "repeat");
  const s = d.sales[0];
  eq(`${s.total} ${s.till} ${s.flags} ${s.client_id} ${d.items[0].qty} ${d.movements.length}`, "20000 IMP imported import:R-1 20 0", "sale");
  eq(d.sale_lines.map((l) => `${l.item_id || "none"}:${l.sku}`).join(" "), "i1:MILK none:-", "lines");
  eq(`${d.customers.length} ${s.customer_id == d.customers[0].id}`, "1 true", "customer added");
  AP.importSale(d, C0, { ...row, ref: "R-2", customer: { phone: "020 9" } }, 3);
  eq(d.customers.length, 1, "matched by phone");
});
await ok("a future date or a bad line stops the import", async () => {
  const d = { ...shopDb(), customers: [], settings: {} };
  let n = 0;
  for (const bad of [{ at: "2099-01-01" }, { lines: [{ sku: "MILK", qty: 0, price: 1 }] }, { discount: 1e9 }])
    try {
      AP.importSale(d, C0, { ref: "B", at: "2026-01-01", lines: [{ sku: "MILK", qty: 1, price: 1 }], ...bad }, 1);
    } catch {
      n++;
    }
  eq(n, 3, "refused");
});
await ok("a till sale keeps its customer, or drops one from another shop", async () => {
  const d = { ...shopDb(), customers: [{ id: "c1", shop_id: "s", name: "A" }, { id: "c2", shop_id: "x", name: "B" }] };
  eq(AP.sale(d, C0, { client_id: "cs1", paid: 1e9, customer_id: "c1", lines: [{ item_id: "i1", qty: 1 }] }).customer_id, "c1", "mine");
  eq(AP.sale(d, C0, { client_id: "cs2", paid: 1e9, customer_id: "c2", lines: [{ item_id: "i1", qty: 1 }] }).customer_id, null, "other shop");
});

console.log("QR payment");
const PQ = await import("../src/lib/payqr.js");
// The worked example from the EMVCo merchant QR specification (yuan, with Chinese text).
const SPEC =
  "00020101021229300012D156000000000510A93FO3230Q31280012D15600000001030812345678520441115802CN5914BEST TRANSPORT6007BEIJING64200002ZH0104最佳运输0202北京540523.7253031565502016233030412340603***0708A60086670902ME91320016A0112233449988770708123456786304A13A";
// A kip shop QR built the same way.
const fld = (id, v) => id + String(v.length).padStart(2, "0") + v;
const lakBody =
  fld("00", "01") + fld("01", "11") + fld("38", fld("00", "A005000000000001") + fld("01", "BCEL") + fld("02", "0300123456789")) +
  fld("52", "5411") + fld("53", "418") + fld("58", "LA") + fld("59", "NOY SHOP") + fld("60", "VIENTIANE") + "6304";
const LAKQR = lakBody + PQ.crc16(lakBody);
await ok("the checksum matches the EMVCo specification's example", async () => {
  eq(PQ.crc16(SPEC.slice(0, -4)), "A13A", "crc");
  eq(PQ.parseEmv(SPEC)?.length, 15, "fields");
});
await ok("a QR with a wrong checksum, or not EMVCo, is not read as one", async () => {
  eq(PQ.parseEmv(SPEC.slice(0, -4) + "0000"), null, "bad crc");
  eq(PQ.parseEmv("https://example.com/pay"), null, "url");
  eq(PQ.parseEmv(""), null, "empty");
});
await ok("the merchant name and kip currency are recognised", async () => {
  const d = PQ.describe(LAKQR);
  eq(`${d.emv} ${d.amountable} ${d.merchant}`, "true true NOY SHOP", "describe");
  eq(PQ.describe(SPEC).amountable, false, "yuan QR takes no kip amount");
});
await ok("the total goes into field 54 with a fresh, valid checksum", async () => {
  const s = PQ.withAmount(LAKQR, 125000);
  const f = PQ.parseEmv(s);
  if (!f) throw new Error("result is not a valid QR");
  eq(f.find((x) => x.id == "54").value, "125000", "amount");
  eq(f.find((x) => x.id == "01").value, "12", "one-payment QR");
  eq(f.map((x) => x.id).join(","), "00,01,38,52,53,54,58,59,60,63", "field order");
  // Filling in again replaces the amount rather than adding a second one.
  eq(PQ.parseEmv(PQ.withAmount(s, 9000)).filter((x) => x.id == "54").map((x) => x.value).join(), "9000", "replaced");
});
await ok("no amount is forced into a QR that can't carry one", async () => {
  eq(PQ.withAmount(SPEC, 1000), null, "other currency");
  eq(PQ.withAmount("not a bank qr", 1000), null, "plain text");
  eq(PQ.withAmount(LAKQR, 0), null, "zero");
  eq(PQ.withAmount(LAKQR, Infinity), null, "infinite");
  const t = PQ.tillQr("not a bank qr", 5000);
  eq(`${t.text} ${t.hasAmount}`, "not a bank qr false", "shown as scanned");
  eq(PQ.tillQr(LAKQR, 5000, false).text, LAKQR, "owner turned the amount off");
});
await ok("the sale's reference goes into field 62 as the transfer's note", async () => {
  const ref = PQ.saleRef("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d");
  eq(ref, "RP-1A2B3C4D", "reference from the sale id");
  const f = PQ.parseEmv(PQ.withAmount(LAKQR, 125000, ref));
  if (!f) throw new Error("result is not a valid QR");
  eq(f.map((x) => x.id).join(","), "00,01,38,52,53,54,58,59,60,62,63", "field order");
  eq(f.find((x) => x.id == "62").value, "0111RP-1A2B3C4D0511RP-1A2B3C4D0811RP-1A2B3C4D", "bill, reference and purpose");
  // Sub-fields the shop's QR already had in 62 are kept; ours are replaced, not doubled.
  const withStore = lakBody.replace("6304", fld("62", fld("03", "STORE1") + fld("05", "OLD")) + "6304");
  const g = PQ.parseEmv(PQ.withAmount(withStore + PQ.crc16(withStore), 5000, ref));
  eq(g.find((x) => x.id == "62").value, "0111RP-1A2B3C4D0306STORE10511RP-1A2B3C4D0811RP-1A2B3C4D", "merged");
  const q = PQ.tillQr(LAKQR, 5000, true, ref);
  eq(`${q.hasAmount} ${q.ref}`, "true RP-1A2B3C4D", "till shows the reference");
  eq(PQ.tillQr(LAKQR, 5000, false, ref).ref, "", "no reference when the QR is shown as scanned");
  eq(PQ.parseEmv(PQ.withAmount(LAKQR, 5000)).some((x) => x.id == "62"), false, "no reference asked, no field 62");
});
await ok("the QR picture is drawn black on white", async () => {
  const svg = PQ.qrSvg(PQ.withAmount(LAKQR, 125000));
  if (!svg.startsWith("<svg") || !svg.includes('fill="#fff"') || !svg.includes('fill="#000"')) throw new Error("bad svg");
  PQ.qrSvg("ຮ້ານນ້ອຍ"); // Lao text encodes without throwing
});

console.log("Till single-scan aim box");
{
  const { aimed } = await import("../src/lib/aim.js");
  // A 1280×720 frame: the aim box runs from (192,180) to (1088,540).
  const W = 1280,
    H = 720;
  const code = (rawValue, cx, cy) => ({
    rawValue,
    format: "ean_13",
    boundingBox: { x: cx - 100, y: cy - 40, width: 200, height: 80 },
  });
  const names = (l) => l.map((b) => b.rawValue).join(",");

  await ok("one product in the box is read", async () => {
    const a = aimed([code("A", 640, 360)], W, H);
    eq(names(a.inBox), "A", "in the box");
    eq(a.many, false, "not ambiguous");
  });
  await ok("a barcode outside the box is ignored, the aimed one still read", async () => {
    // The shelf behind the product: top-left corner of the picture.
    const a = aimed([code("SHELF", 90, 60), code("A", 640, 360)], W, H);
    eq(names(a.inBox), "A", "aimed");
    eq(names(a.ignored), "SHELF", "ignored");
    eq(a.many, false, "not ambiguous");
  });
  await ok("two different products in the box read nothing", async () => {
    const a = aimed([code("A", 500, 360), code("B", 800, 360)], W, H);
    eq(a.many, true, "ambiguous");
  });
  await ok("the same code twice in the box (two identical cans) is one product", async () => {
    const a = aimed([code("A", 500, 360), code("A", 800, 360)], W, H);
    eq(a.many, false, "not ambiguous");
  });
  await ok("the box edge goes by the barcode's centre, and corner points win", async () => {
    eq(aimed([code("EDGE", 1088, 540)], W, H).inBox.length, 1, "centre on the edge counts");
    eq(aimed([code("OUT", 1089, 360)], W, H).inBox.length, 0, "centre just outside");
    // A tilted code: corner points say it sits in the middle, whatever its box says.
    const tilted = {
      rawValue: "T",
      boundingBox: { x: 0, y: 0, width: 10, height: 10 },
      cornerPoints: [
        { x: 600, y: 330 },
        { x: 700, y: 340 },
        { x: 690, y: 400 },
        { x: 590, y: 390 },
      ],
    };
    eq(aimed([tilted], W, H).inBox.length, 1, "tilted code in the middle");
  });
  await ok("empty and unreadable codes are skipped", async () => {
    const a = aimed([{ rawValue: "", boundingBox: { x: 600, y: 330, width: 50, height: 20 } }], W, H);
    eq(a.inBox.length + a.ignored.length, 0, "nothing kept");
  });
}


// ---------- printed-form reports (lib/report.js) ----------
{
  const shop = {
    shop: { name: "Miracle test" },
    user: { email: "owner@example.com" },
    items: [
      { id: "a", sku: "ST", name: "Strawberry", category: "Ice cream", barcode: "8560847100049", qty: 216, min_qty: 24, cost: 9000, price: 12000, unit: "box" },
      { id: "b", sku: "MI", name: "Milk", category: "Ice cream", barcode: "", qty: 10, min_qty: 24, cost: 9000, price: 12000, unit: "box" },
      { id: "c", sku: "SU", name: "Sugar", category: "Raw", barcode: "", qty: 2.5, min_qty: 1, cost: 15000, price: 0, unit: "kg" },
    ],
    packs: [{ id: "p", item_id: "a", name: "Carton", size: 12 }],
    lots: [
      { item_id: "a", expiry: "2020-01-01", qty: 16 },
      { item_id: "a", expiry: "2099-01-01", qty: 200 },
    ],
    sales: [
      { id: "s1", receipt_no: 1, created_at: "2026-11-01T09:00:00Z", subtotal: 24000, discount: 0, total: 24000, vat: 2182, method: "cash", status: "paid" },
      { id: "s2", receipt_no: 2, created_at: "2026-11-02T09:00:00Z", subtotal: 12000, discount: 0, total: 12000, vat: 1091, method: "transfer", status: "void" },
    ],
    saleLines: [
      { sale_id: "s1", sku: "ST", name: "Strawberry", qty: 2, unit_price: 12000, line_total: 24000 },
      { sale_id: "s2", sku: "MI", name: "Milk", qty: 1, unit_price: 12000, line_total: 12000 },
    ],
    customers: [],
    orders: [],
    movements: [
      { created_at: "2026-11-01T09:00:00Z", sku: "ST", type: "in", qty: 163, note: "batch 057" },
      { created_at: "2026-11-01T10:00:00Z", sku: "SU", type: "out", qty: 1, note: "production" },
    ],
  };
  await ok("the stock report groups by category, counts packs and never adds up different units", () => {
    const R = report(shop, "Inventory", new Date(2026, 10, 20));
    eq(R.no, "STK-20261120", "document number");
    eq(R.date, "20/11/2026", "date");
    const [ice, raw] = R.tables[0].groups;
    eq(ice.title + "|" + raw.title, "Ice cream|Raw", "groups");
    eq(ice.rows[0][3], "Milk", "sorted by name");
    eq(ice.rows[1][5], "18 × Carton (12)", "216 boxes in cartons");
    eq(ice.total[6], 226, "same unit: boxes add up");
    eq(R.tables[0].grand[6], "", "boxes + kg are not added");
    eq(R.tables[0].grand[10], 216 * 9000 + 10 * 9000 + 2.5 * 15000, "value always adds up");
    eq(ice.rows[0][11] != "", true, "Milk is marked low");
  });
  await ok("the sales report keeps voided sales out of the summary", () => {
    const R = report(shop, "Sales");
    eq(R.tables[0].groups.length, 2, "paid and voided groups");
    const net = R.summary.find((r) => r[0].includes("Net"));
    eq(net[1], 24000, "net sales");
  });
  await ok("sales show their cashier, and the screen shows who did it in short", async () => {
    const { whoOf, whoShort } = await import("../src/lib/report.js"),
      st = {
        ...shop,
        user: { id: "o", email: "owner@example.com" },
        names: [{ user_id: "k", email: "noy@example.com", role: "cashier" }],
        sales: shop.sales.map((x) => ({ ...x, cashier: "k" })),
      },
      R = report(st, "Sales");
    eq(R.tables[0].cols.at(-1).h, "Cashier", "cashier column");
    eq(R.tables[0].groups[0].rows[0].at(-1), "noy@example.com", "the cashier's email");
    eq(whoShort(st, "k"), "noy", "name before the @");
    eq(whoShort(st, "o"), "you", "yourself");
    eq(whoShort(st, "zz999999-0000"), "", "someone this device doesn't know: nothing");
    eq(whoOf(st, "zz999999-0000"), "zz999999", "the report still tells two people apart");
    eq(whoShort(st, null), "", "nobody");
  });
  await ok("the expiry report shows every batch under its product with a total", () => {
    const R = report(shop, "Expiry");
    const g = R.tables[0].groups[0];
    eq(g.rows.length, 2, "two batches");
    eq(g.rows[0][2], "01/01/2020", "oldest first, day first");
    eq(g.total[5], 216, "batch total");
    eq(R.tables[0].cols[1].h, "Batch no.", "batch number column");
  });
  await ok("the Excel report re-imports from its Data sheet", async () => {
    const R = report(shop, "Inventory"),
      plain = [["SKU", "Name", "Qty"], ...shop.items.map((i) => [i.sku, i.name, i.qty])],
      blob = await xlsxBlob([reportSheet(R), dataSheet(plain)]),
      file = new File([await blob.arrayBuffer()], "Inventory.xlsx");
    const { head, rows } = await readTable(file);
    eq(head.join(","), "SKU,Name,Qty", "header from Data");
    eq(rows.length, 3, "rows");
    const XLSX = await import("xlsx"),
      wb = XLSX.read(await blob.arrayBuffer());
    eq(wb.SheetNames.join(","), "Report,Data", "sheets");
    eq(wb.Sheets.Report.A1.v, "Miracle test", "shop name on top");
    // Excel's own grey grid shows around the form (the owner asked, 4 Dec).
    const { default: JSZip } = await import("jszip"),
      xml = await (await JSZip.loadAsync(await blob.arrayBuffer())).file("xl/worksheets/sheet1.xml").async("string");
    eq(xml.includes("showGridLines"), false, "grid lines shown");
  });
}


await ok("a box barcode wins over another product's old SKU", async () => {
  const { lookupCode } = await import("../src/lib/expiry.js");
  const items = [
      { id: "c", sku: "777000", barcode: "777001", name: "Cherry" },
      { id: "b", sku: "B1", barcode: "B1", name: "Banana" },
    ],
    packs = [{ id: "t", item_id: "b", name: "Tray", size: 4, barcode: "777000" }];
  const r = lookupCode(items, "777000", packs);
  eq(r.item?.name + "/" + r.pack?.name, "Banana/Tray", "box found");
  eq(lookupCode(items, "777000", []).item?.name, "Cherry", "SKU still works when no barcode has it");
});

await ok("scanning one batch no. again and again keeps one batch (= 020)", async () => {
  const shopId = "s",
    t0 = Date.parse("2026-11-22T10:00:00Z");
  let n = 0;
  const ctx = () => ({ shopId, at: new Date(t0 + n++ * 60e3).toISOString(), short: true }),
    d = { items: [{ id: "w", shop_id: shopId, sku: "W", name: "Water", qty: 0, price: 5, min_qty: 0 }], packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], orders: [], customers: [], settings: { [shopId]: {} } },
    nd = () => d.ulots.map((l) => `${l.batch}=${l.qty}`).join(",");
  for (let i = 0; i < 3; i++) {
    AP.stockMove(d, ctx(), "w", 1, "scan");
    AP.setBatch(d, "w", null, "TH123");
  }
  eq(nd(), "TH123=3", "three scans, one batch");
  AP.setBatch(d, "w", null, "th123");
  eq(nd(), "TH123=3", "sent twice adds nothing");
  AP.stockMove(d, ctx(), "w", 2, "scan");
  AP.setBatch(d, "w", null, "TH999");
  eq(nd(), "TH123=3,TH999=2", "another number is its own batch");
});

// QA 2026-11-28 #2: a CSV cell must never be run as a formula by Excel.
await ok("CSV export: text that starts a formula gets a leading '", async () => {
  const { toCsv, csvCell, parseCsv } = await import("../src/lib/csv.js");
  for (const name of ["=1+1", "+1", "-x", "@SUM(A1)", "\t=1", "\r=1", '=HYPERLINK("http://example.com","click")'])
    eq(csvCell(name).startsWith(`"'`), true, JSON.stringify(name) + " prefixed");
  eq(csvCell(-3), '"-3"', "a negative number stays a number");
  eq(csvCell("-3"), '"-3"', "a negative number as text stays a number");
  eq(csvCell(12.5), '"12.5"', "a number");
  eq(csvCell("Coke 330ml"), '"Coke 330ml"', "plain text");
  eq(csvCell('say "hi"'), '"say ""hi"""', "quotes doubled");
  // Our own export reads back as it was typed.
  const back = parseCsv(toCsv([["SKU", "Name", "Qty"], ["A1", "=1+1", -2], ["A2", "@home", 5]]));
  eq(back[1][1], "=1+1", "re-import keeps the name");
  eq(back[2][1], "@home", "re-import keeps the name");
  eq(back[1][2], "-2", "re-import keeps the number");
});

await ok("CSV export: the CSV buttons and the ZIP both write through toCsv", async () => {
  // export.js loads fonts, which Node cannot import: check its source instead.
  const src = (await import("node:fs")).readFileSync(new URL("../src/lib/export.js", import.meta.url), "utf8");
  eq(src.includes("toCsv(sets(s)[k])"), true, "the CSV button uses toCsv");
  eq(src.includes('z.file(k + ".csv", "\uFEFF" + toCsv(all[k]))'), true, "the ZIP uses toCsv");});

// QA 2026-11-28 #3 and #4 (025), as the demo and the offline copy work them out.
const shop025 = () => {
  const shopId = "s",
    day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  return {
    shopId,
    d: {
      items: [{ id: "y", shop_id: shopId, sku: "Y", name: "Yoghurt", qty: 5, price: 8000, min_qty: 0 }],
      packs: [],
      lots: [
        { id: "old", shop_id: shopId, item_id: "y", expiry: day(-3), qty: 3 },
        { id: "new", shop_id: shopId, item_id: "y", expiry: day(30), qty: 2 },
      ],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    },
  };
};
await ok("expired stock: in-date units sell, an expired one is refused (= 025)", async () => {
  const { shopId, d } = shop025(),
    sell = (cid, qty, ctx = {}) => AP.sale(d, { shopId, ...ctx }, { client_id: cid, lines: [{ item_id: "y", qty }], method: "transfer" });
  eq(sell("a", 2).flags.length, 0, "2 in date: no flag");
  let threw = "";
  try {
    sell("b", 1);
  } catch (e) {
    threw = e.code;
  }
  eq(threw, "err.expiredSale", "refused");
  eq(d.items[0].qty, 3, "nothing taken by the refused sale");
  eq(sell("c", 1, { short: true }).flags.join(), "expired", "offline: goes through, flagged");
  d.settings[shopId].sell_expired = true;
  eq(sell("d", 1).flags.join(), "expired", "allowed: sells, flagged");
});
await ok("reasons: kept on the movements and the void (= 025)", async () => {
  const { shopId, d } = shop025();
  AP.stockMove(d, { shopId, userId: "u1", reason: "other", reasonText: "  fell off the van " }, "y", -1, "manual");
  const m = d.movements.at(-1);
  eq([m.reason_code, m.reason_text, m.created_by].join("|"), "other|fell off the van|u1", "movement");
  AP.stockMove(d, { shopId, userId: "u1" }, "y", 1, "manual");
  eq(d.movements.at(-1).reason_code, null, "no reason on stock coming in");
  const s = AP.sale(d, { shopId }, { client_id: "v", lines: [{ item_id: "y", qty: 1 }], method: "transfer" });
  AP.voidSale(d, { shopId, userId: "u1", reason: "wrong_item" }, s);
  eq([s.status, s.void_reason, s.voided_by].join("|"), "void|wrong_item|u1", "void");
  eq(d.movements.at(-1).reason_code, "wrong_item", "the stock coming back says why");
});
await ok("reasons: checked as the database checks them (= 025)", async () => {
  const { checkReason } = await import("../src/data/fields.js");
  const bad = (kind, r) => {
    try {
      checkReason(kind, r);
      return false;
    } catch (e) {
      return e.code == "err.needReason";
    }
  };
  eq(bad("remove", null), true, "none");
  eq(bad("remove", { code: "other", text: "  " }), true, "other without words");
  eq(bad("remove", { code: "wrong_item" }), true, "a void reason for a removal");
  eq(bad("void", { code: "damaged" }), true, "a removal reason for a void");
  eq(checkReason("remove", { code: "damaged" }).code, "damaged", "fine");
});

await ok("a receipt prints on 58 mm or 80 mm paper, remembered on this device", () => {
  const had = globalThis.localStorage;
  globalThis.localStorage = {};
  try {
    const r = () => receiptHtml({ name: "Shop" }, { receipt_no: 1, created_at: "2026-12-02T10:00:00Z", subtotal: 0, discount: 0, total: 0, paid: 0, method: "cash" }, []);
    eq(r().includes('class="receipt p80"'), true, "80 mm when nothing was chosen");
    setPaper("58");
    eq(r().includes('class="receipt p58"'), true, "58 mm once chosen");
    setPaper("80");
    eq(r().includes('class="receipt p80"'), true, "back to 80 mm");
  } finally {
    globalThis.localStorage = had;
  }
});

await ok("a scan keeps who the goods came from or went to (031)", () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-12-02T10:00:00Z", short: true },
    d = { items: [{ id: "w", shop_id: shopId, sku: "W", name: "Water", qty: 0, price: 1, min_qty: 0 }], packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], orders: [], order_lines: [], customers: [], settings: { [shopId]: {} } };
  AP.stockMove(d, { ...ctx, party: "  Lao Brewery " }, "w", 5, "scan");
  AP.stockMove(d, ctx, "w", -1, "scan");
  eq(d.movements.map((m) => m.party).join("|"), "Lao Brewery|", "named, then none");
});

await ok("places (= 032): in to a place, out from Not placed first, then the named place, then the fullest", () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-12-04T10:00:00Z" },
    d = { items: [{ id: "b", shop_id: shopId, sku: "B", name: "Beer", qty: 0, price: 9, min_qty: 0 }], packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], orders: [], order_lines: [], customers: [], locations: [], item_places: [], settings: { [shopId]: {} } },
    at = (n) => d.item_places.map((p) => `${p.location_id}=${p.qty}`).sort().join(",") + (n == null ? "" : ` | qty ${d.items[0].qty}`);
  AP.stockMove(d, { ...ctx, location: "A" }, "b", 10, "scan");
  AP.stockMove(d, { ...ctx, location: "B" }, "b", 6, "scan");
  AP.stockMove(d, ctx, "b", 4, "scan");
  eq(at(0), "A=10,B=6 | qty 20", "in");
  eq(d.movements.map((m) => m.location_id).join(","), "A,B,", "movements name the place");
  AP.stockMove(d, { ...ctx, reason: "damaged" }, "b", -5, "scan");
  eq(at(0), "A=9,B=6 | qty 15", "4 not placed, then 1 off the fullest");
  AP.stockMove(d, { ...ctx, location: "B", reason: "damaged" }, "b", -7, "scan");
  eq(at(0), "A=8 | qty 8", "6 off B, then 1 off A");
  AP.stockMove(d, { ...ctx, short: true }, "b", -9, "sale");
  eq(at(0), " | qty -1", "below zero: no place holds anything");
  AP.stockMove(d, { ...ctx, location: "A" }, "b", 3, "scan");
  eq(at(0), "A=2 | qty 2", "in to a place, up to the stock there is");
  eq(AP.unplaced(d.item_places, d.items[0]), 0, "nothing unplaced");
});
await ok("places: saved and retired as save_location / retire_location do", () => {
  const ctx = { shopId: "s", at: "2026-12-04T10:00:00Z" },
    d = { locations: [AP.mainSite("s")], item_places: [] },
    main = d.locations[0].id;
  const w = AP.saveLocation(d, ctx, { kind: "site", code: "W2" }),
    a = AP.saveLocation(d, ctx, { kind: "bin", parent: w, code: "A-01" });
  let e = "";
  try {
    AP.saveLocation(d, ctx, { kind: "bin", parent: w, code: " a-01 " });
  } catch (x) {
    e = x.code;
  }
  eq(e, "err.placeTaken", "same code, other case");
  try {
    AP.saveLocation(d, ctx, { kind: "bin", code: "C-01" });
  } catch (x) {
    e = x.code;
  }
  eq(e, "err.placeSite", "a spot needs a site");
  d.item_places.push({ item_id: "b", location_id: a, qty: 1 });
  try {
    AP.retireLocation(d, ctx, a);
  } catch (x) {
    e = x.code;
  }
  eq(e, "err.placeHolds", "holds stock");
  try {
    AP.retireLocation(d, ctx, w);
  } catch (x) {
    e = x.code;
  }
  eq(e, "err.placeHasSpots", "site with spots");
  d.item_places.length = 0;
  AP.retireLocation(d, ctx, a);
  AP.saveLocation(d, ctx, { kind: "bin", parent: main, code: "A-01" });
  eq(d.locations.filter((l) => !l.retired_at).map((l) => l.code).sort().join(","), "A-01,MAIN,W2", "code free again");
});

// ---------- Batch C ----------
await ok("#12 the receipt lists every batch a sale took, with its units", () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-11-21T10:00:00Z", short: true },
    d = {
      items: [{ id: "m", shop_id: shopId, sku: "MILK", name: "Milk", qty: 13, price: 10, min_qty: 0 }],
      packs: [],
      lots: [{ id: "a", shop_id: shopId, item_id: "m", expiry: "2099-01-01", qty: 12, batch: "LOT-A" }],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  const s = AP.sale(d, ctx, { id: "x9", client_id: "x9", lines: [{ item_id: "m", qty: 13 }], paid: 1e9 });
  eq(JSON.stringify(AP.saleBatchQty(d.movements, s.id).get("m")), '[["LOT-A",12],[null,1]]', "12 from LOT-A, 1 with no number");
  eq(AP.saleBatchQty([{ sale_id: "q", item_id: "z", type: "out", qty: 3, batch: null }], "q").has("z"), false, "no numbered batch: no batch line");
  eq(
    JSON.stringify(
      AP.saleBatchQty(
        [
          { sale_id: "q", item_id: "z", type: "out", qty: 2, batch: "B", expiry: "2099-02-01" },
          { sale_id: "q", item_id: "z", type: "out", qty: 1, batch: "A", expiry: "2099-01-01" },
          { sale_id: "q", item_id: "z", type: "out", qty: 4, batch: "B", expiry: "2099-02-01" },
          { sale_id: "q", item_id: "z", type: "in", qty: 9, batch: "B", expiry: "2099-02-01" },
        ],
        "q",
      ).get("z"),
    ),
    '[["A",1],["B",6]]',
    "soonest first, one line per batch, a void's stock coming back not counted",
  );
});
await ok("#14 an import says which rows it will skip, and why", async () => {
  const { importPlan, importable } = await import("../src/data/fields.js");
  const items = [{ sku: "P0001", barcode: "885001" }],
    packs = [{ barcode: "999" }],
    list = [
      { sku: "P0001", name: "Old" },
      { sku: "P0002", name: "New", barcode: "885001" },
      { sku: "P0003", name: "Box code", barcode: "999" },
      { sku: "P0004", name: "Fine" },
      { sku: "p0004", name: "Twice in the file" },
    ];
  const p = importPlan(list, items, packs);
  eq(p.add.map((x) => x.sku).join(), "P0004", "one new");
  eq(p.skip.map((s) => s.x.sku + ":" + s.why).join(), "P0001:sku,P0002:code,P0003:code,p0004:sku", "reasons");
  eq(importable(list, items, packs).length, 1, "importable() agrees");
  const { records, dropped, src, rejected } = IM.build("products", [["A1", "Apple"], ["", "No SKU"], ["B2", ""], ["C3", "Cherry"]], {
    sku: 0,
    name: 1,
  });
  eq(records.length + "/" + dropped + "/" + rejected.length, "2/2/2", "two in, two left out");
  eq(src.map((r) => r[0]).join(), "A1,C3", "each record knows its file row");
  eq(rejected.map((r) => r[1]).join(), "No SKU,", "the rows left out");
});
await ok("#10 #11 exports: ISO dates, real Excel dates, prices to 2 decimals", async () => {
  const { excelDate } = await import("../src/lib/report.js");
  eq(JSON.stringify(excelDate("2026-11-28 11:03:23")), JSON.stringify({ v: 46354.46068287037, s: "dateTime" }), "date and time");
  eq(excelDate("2026-11-28").v + excelDate("2026-11-28").s, "46354date", "a date");
  eq(excelDate("11/28/2026"), null, "not ISO: left as text");
  const sheet = dataSheet([["Date", "Receipt", "Next expiry"], ["2026-11-28 11:03:23", "2026-11-28", "2026-12-01"]]);
  eq(typeof sheet.rows[1][0].v + "/" + sheet.rows[1][1] + "/" + sheet.rows[1][2].s, "number/2026-11-28/date", "only the date columns");
  const blob = await xlsxBlob([dataSheet([["SKU", "Name", "Next expiry"], ["A", "Apple", "2026-12-05"]])]);
  const { rows } = await readTable(new File([await blob.arrayBuffer()], "x.xlsx"));
  eq(IM.importDate(rows[0][2]), "2026-12-05", "a real date cell imports back as the same day");
  const d = IM.parseDate("2026-11-28 11:03:23");
  eq([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].join(), "2026,11,28,11,3", "the CSV time reads back on the shop's clock");
  eq(IM.parseDate("2026-02-30"), null, "no 30 February");
  const src = fs.readFileSync(new URL("../src/lib/export.js", import.meta.url), "utf8");
  eq(/money2\(l\.unit_price\)/.test(src) && !/\bdt\(/.test(src), true, "export: unit price rounded, no locale dates");
});

// ---------- #6 / 026: cost of stock received ----------
await ok("#6 avgCost: the weighted average, as avg_cost() in 026", () => {
  eq(AP.avgCost(10, 2000, 10, 3000), 2500, "10 at 2,000 + 10 at 3,000");
  eq(AP.avgCost(0, 2000, 10, 3000), 3000, "nothing on hand: the delivery's cost");
  eq(AP.avgCost(-2, 2000, 10, 3000), 3000, "below zero on hand (offline sales): the delivery's cost");
  eq(AP.avgCost(10, 0, 10, 3000), 3000, "no cost known yet: the delivery's cost");
  eq(AP.avgCost(20, 2500, 1, 3000), 2523.81, "to 2 decimals");
});
await ok("#6 receiving at a cost: the product's cost averages, the movement keeps the delivery's", () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-11-29T10:00:00Z" },
    d = {
      items: [{ id: "b", shop_id: shopId, sku: "BEER", name: "Beer", qty: 10, cost: 2000, cost_orig: 0.9, cost_currency: "THB", price: 5000, min_qty: 0 }],
      packs: [{ id: "c", shop_id: shopId, item_id: "b", name: "Carton", size: 10, barcode: "CTN" }],
      pack_receipts: [],
      lots: [],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  AP.stockMove(d, { ...ctx, unitCost: 2000 }, "b", 5, "manual");
  eq(d.items[0].cost_currency, "THB", "the usual cost again: a cost in baht stays so");
  AP.stockMove(d, { ...ctx, unitCost: 3000 }, "b", 15, "manual");
  eq(d.items[0].cost + " " + d.items[0].cost_currency + " " + d.items[0].cost_orig, "2500 LAK null", "15 at 2,000 + 15 at 3,000");
  eq(d.movements.at(-1).unit_cost, 3000, "the movement");
  AP.stockMove(d, ctx, "b", 1, "manual");
  eq(d.items[0].cost, 2500, "no cost given: unchanged");
  eq("unit_cost" in d.movements.at(-1), false, "and none on the movement");
  AP.stockMove(d, { ...ctx, unitCost: 9999 }, "b", -1, "manual", null, null, null);
  eq(d.items[0].cost, 2500, "stock going out never moves the cost");
  AP.receivePack(d, { ...ctx, unitCost: 1000 }, "c", 1, null); // 30 at 2,500 + 10 at 1,000
  eq(d.items[0].cost, 2125, "a carton received at a unit cost");
});
await ok("#6 the delivery cost as typed", async () => {
  const { unitCost } = await import("../src/data/fields.js");
  eq(unitCost(""), null, "empty: none");
  eq(unitCost("  "), null, "blank: none");
  eq(unitCost(null), null, "null: none");
  eq(unitCost("3000"), 3000, "a number");
  eq(unitCost(0), 0, "free goods are zero");
  let threw = false;
  try {
    unitCost(-1);
  } catch (e) {
    threw = e.code == "err.costBad";
  }
  eq(threw, true, "below zero refused");
  const src = fs.readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8");
  eq(/p_unit_cost: a\.unit_cost/.test(src), true, "sent to the server only with a cost");
});

// ---------- BCEL rates and a delivery in another currency (027) ----------
await ok("rates: the shop's BCEL sell rate first, else today's internet rate", async () => {
  const { state } = await import("../src/data/state.js"),
    RT = await import("../src/lib/rates.js");
  const keep = state.settings.rates;
  state.settings.rates = { THB: 500 }; // saved before 39c4e41: not read
  eq(RT.rateInfo("THB").source, "internet", "old rates ignored");
  state.settings.rates = { bcel: { THB: 678.4, at: "2026-11-27" } };
  eq(RT.kipPer("THB"), 678.4, "baht at BCEL sell");
  eq(JSON.stringify(RT.rateInfo("THB")), '{"rate":678.4,"source":"bcel","at":"2026-11-27"}', "label");
  eq(RT.rateInfo("USD").source, "internet", "dollars not set: internet");
  eq(RT.kipPer("LAK"), 1, "kip");
  const { costFields } = await import("../src/data/fields.js");
  eq(costFields({ cost: 4, cost_currency: "THB" }).cost, 2713.6, "a product's cost in baht converts at BCEL sell");
  state.settings.rates = keep;
});
await ok("a delivery's cost in baht: orig x rate, checked", async () => {
  const { deliveryCost } = await import("../src/data/fields.js");
  eq(JSON.stringify(deliveryCost({ currency: "THB", amount: "4", rate: "750" })), '{"unit_cost":3000,"cost_currency":"THB","cost_orig":4,"cost_rate":750}', "baht");
  eq(JSON.stringify(deliveryCost({ currency: "LAK", amount: "2500" })), '{"unit_cost":2500}', "kip in the object");
  eq(JSON.stringify(deliveryCost("2500")), '{"unit_cost":2500}', "kip as before (026)");
  eq(deliveryCost({ currency: "THB", amount: "" }), null, "no amount: no cost");
  let code = "";
  try {
    deliveryCost({ currency: "THB", amount: 4, rate: 0 });
  } catch (e) {
    code = e.code;
  }
  eq(code, "err.rateBad", "a rate of zero refused");
});
await ok("receiving in baht: the same numbers as cost_end() in 027", () => {
  const shopId = "s",
    ctx = { shopId, at: "2026-11-29T10:00:00Z" },
    fx = (c, o, r) => ({ ...ctx, unitCost: Math.round(o * r * 100) / 100, costCurrency: c, costOrig: o, costRate: r }),
    d = {
      items: [
        { id: "a", shop_id: shopId, sku: "FX-1", name: "Snack", qty: 10, cost: 2000, price: 0, min_qty: 0 },
        { id: "u", shop_id: shopId, sku: "FX-3", name: "Charger", qty: 2, cost: 20000, price: 0, min_qty: 0 },
        { id: "y", shop_id: shopId, sku: "FX-4", name: "Tea", qty: 0, cost: 0, price: 0, min_qty: 0 },
      ],
      packs: [],
      lots: [],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  const row = (id) => {
    const i = d.items.find((x) => x.id == id);
    return i.cost + " " + i.cost_currency + " " + i.cost_orig;
  };
  AP.stockMove(d, fx("THB", 4, 750), "a", 10, "manual");
  eq(row("a"), "2500 THB 3.33", "₭2,500 = ฿3.33");
  const m = d.movements.at(-1);
  eq([m.unit_cost, m.cost_currency, m.cost_orig, m.cost_rate].join(), "3000,THB,4,750", "movement");
  AP.stockMove(d, fx("THB", 5, 700), "a", 20, "manual");
  eq(row("a"), "3000 THB 4.17", "baht averaged too");
  AP.stockMove(d, fx("USD", 1, 22690), "u", 2, "manual");
  eq(row("u"), "21345 USD 0.94", "kip product switches to dollars");
  AP.stockMove(d, fx("CNY", 3, 3414), "y", 5, "manual");
  eq(row("y"), "10242 CNY 3", "nothing on hand: the delivery's amount");
  AP.stockMove(d, { ...ctx, unitCost: 3000 }, "a", 1, "manual");
  eq(d.items[0].cost_currency, "THB", "the usual kip cost again: still baht");
  AP.stockMove(d, { ...ctx, unitCost: 4000 }, "a", 1, "manual");
  eq(d.items[0].cost_currency, "LAK", "a different kip cost: kip, as in 026");
  eq("cost_currency" in d.movements.at(-1), false, "no currency on a kip delivery");
});

console.log("\nOrders with several lines (029)");
const RP = await import("../src/lib/report.js");
await ok("auto reorder: low products become lines of one open auto order", () => {
  const shopId = "s9",
    d = {
      items: [
        { id: "a", shop_id: shopId, sku: "A", name: "Noodles", qty: 12, min_qty: 10, cost: 0 },
        { id: "b", shop_id: shopId, sku: "B", name: "Eggs", qty: 12, min_qty: 10, cost: 0 },
      ],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], customers: [],
      orders: [], order_lines: [],
      settings: { [shopId]: { auto_reorder: true } },
    };
  AP.stockMove(d, { shopId }, "a", -4, "x"); // 8 < 10
  AP.stockMove(d, { shopId }, "b", -4, "x");
  AP.stockMove(d, { shopId }, "a", -1, "x"); // still low: already on the order
  eq(d.orders.length, 1, "one auto order");
  eq(d.orders[0].auto + " " + d.orders[0].status, "true pending", "auto, waiting");
  eq(d.order_lines.map((l) => l.item_id + l.qty).join(), "a12,b12", "a line each (2 x 10 - 8)");
  d.orders[0].status = "closed";
  AP.stockMove(d, { shopId }, "a", -1, "x");
  eq(d.orders.length, 2, "after closing, a new auto order");
});
await ok("only-what-changed: order lines merge and leave too", async () => {
  const { mergeChanges } = await import("../src/data/delta.js");
  const base = { shop: { id: "s" }, items: [], lots: [], ulots: [], movements: [], sales: [], saleLines: [], orders: [], tills: [], packs: [], packReceipts: [], customers: [] };
  const out = mergeChanges(
    { ...base, orderLines: [{ id: "l1", received: 0, created_at: "2026-12-01T01:00:00Z" }, { id: "l2", received: 0, created_at: "2026-12-01T02:00:00Z" }] },
    { order_lines: [{ id: "l1", received: 30, created_at: "2026-12-01T01:00:00Z" }], deleted: [{ t: "order_lines", id: "l2" }] },
  );
  eq(out.orderLines.map((l) => l.id + ":" + l.received).join(), "l1:30", "received updated, deleted gone");
});
await ok("one order as a signed form: ordered, received, still to come, cost", () => {
  const s = {
    shop: { name: "Shop" },
    user: { email: "o@x" },
    items: [
      { id: "a", sku: "BL", name: "Beerlao", unit: "box" },
      { id: "b", sku: "PE", name: "Pepsi", unit: "box" },
    ],
    orders: [{ id: "3f2a0000-x", type: "in", party: "Lao Brewery", status: "pending", created_at: "2026-12-01T03:00:00" }],
    orderLines: [
      { id: "1", order_id: "3f2a0000-x", item_id: "a", qty: 50, received: 30, unit_cost: 1200 },
      { id: "2", order_id: "3f2a0000-x", item_id: "b", qty: 20, received: 25, unit_cost: null },
    ],
  };
  const o = s.orders[0],
    R = RP.orderReport(s, o, new Date(2026, 11, 2));
  eq(R.no, "ORD-20261201-3F2A", "order number");
  const [g] = R.tables[0].groups;
  eq(g.rows[0].slice(1, 7).join("|"), "BL|Beerlao|box|50|30|20", "line 1");
  eq(g.rows[1][6], 0, "more than ordered: nothing still to come");
  eq(g.rows[0][8] + " " + g.rows[1][8], "60000 ", "amount only where a cost was agreed");
  eq(g.total[4] + " " + g.total[6] + " " + g.total[8], "70 20 60000", "totals");
  eq(RP.orderStatus(s, o), "Partly received", "status");
  const Ord = report({ ...s, movements: [], sales: [], saleLines: [], lots: [], ulots: [], packs: [] }, "Orders").tables[0].groups[0];
  eq(Ord.rows.length + " " + Ord.rows[0][2], "2 ORD-20261201-3F2A", "the Orders report: a row per line");
});
await ok("an order made and received offline shows at once, and sent twice is made once", () => {
  const shopId = "s8",
    d = {
      items: [{ id: "a", shop_id: shopId, sku: "A", name: "Beer", qty: 2, min_qty: 0, cost: 1000 }],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], customers: [],
      orders: [], order_lines: [], settings: { [shopId]: {} },
    },
    off = { shopId, short: true, at: "2026-12-01T10:00:00Z" };
  const rec = { id: "o1", type: "in", party: "Lao Brewery", lines: [{ id: "l1", item_id: "a", qty: 50, unit_cost: 1200 }] };
  AP.createOrder(d, off, rec);
  AP.createOrder(d, off, rec);
  eq(d.orders.length + " " + d.order_lines.length, "1 1", "made once");
  eq(d.orders[0].created_at, "2026-12-01T10:00:00Z", "the device's time");
  AP.receiveLine(d, { ...off, unitCost: 1200 }, { line_id: "l1", qty: 30, expiry: "2099-01-01", batch: "B7" });
  eq(d.items[0].qty + " " + d.order_lines[0].received + " " + d.orders[0].status, "32 30 pending", "30 of 50 in");
  eq(d.lots[0].batch, "B7", "batch");
  AP.closeOrder(d, off, "o1");
  AP.closeOrder(d, off, "o1");
  eq(d.orders[0].status, "closed", "closed, and closing again is harmless");
  AP.receiveLine(d, off, { line_id: "l1", qty: 5 });
  eq(d.order_lines[0].received + " " + d.orders[0].status, "35 closed", "offline: still recorded on a closed order");
  let refused = "";
  try {
    AP.receiveLine(d, { shopId }, { line_id: "l1", qty: 1 });
  } catch (e) {
    refused = e.code;
  }
  eq(refused, "err.orderClosed", "online: refused");
  AP.createOrder(d, off, { id: "o2", type: "out", party: "Shop 2", lines: [{ id: "l2", item_id: "a", qty: 100, unit_cost: 9 }] });
  eq(d.order_lines[1].unit_cost, null, "no cost on an outbound order");
  AP.receiveLine(d, off, { line_id: "l2", qty: 100 });
  eq(d.items[0].qty, -63, "offline: shipped even with too little stock shown");
});

console.log("Stock count (count.js)");
{
  const mem = new Map();
  globalThis.localStorage ??= {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
}
const CT = await import("../src/lib/count.js");
await ok("count: scans add up, a typed number replaces, remove takes a line off", async () => {
  let l = [];
  CT.add(l, "a", 1);
  CT.add(l, "b", 24); // a box of 24
  CT.add(l, "a", 1);
  eq(l.map((x) => `${x.id}:${x.n}`).join(" "), "b:24 a:2", "added, newest first");
  CT.set(l, "a", 7);
  CT.set(l, "c", -3);
  eq(l.map((x) => `${x.id}:${x.n}`).join(" "), "c:0 b:24 a:7", "set (never below 0)");
  l = CT.remove(l, "b");
  eq(l.map((x) => x.id).join(), "c,a", "removed");
  CT.add(l, "a", 0.1);
  CT.add(l, "a", 0.2);
  eq(l.find((x) => x.id == "a").n, 7.3, "no float dust");
});
await ok("count: kept per shop on the device, and cleared", async () => {
  CT.save("s1", [{ id: "a", n: 3 }]);
  CT.save("s2", [{ id: "b", n: 5 }]);
  eq(JSON.stringify(CT.load("s1")), '[{"id":"a","n":3}]', "shop 1");
  eq(JSON.stringify(CT.load("s2")), '[{"id":"b","n":5}]', "shop 2");
  CT.save("s1", []);
  eq(CT.load("s1").length, 0, "cleared");
  localStorage.setItem("count:s3", "not json");
  eq(CT.load("s3").length, 0, "a broken save reads as empty");
});
await ok("count: differences against the app; a deleted product is left out", async () => {
  const items = [
      { id: "a", qty: 32 },
      { id: "b", qty: 12 },
      { id: "c", qty: -3 },
    ],
    d = CT.diffs(
      [
        { id: "a", n: 30 },
        { id: "b", n: 12 },
        { id: "c", n: 0 },
        { id: "gone", n: 4 },
      ],
      items,
    );
  eq(d.map((r) => `${r.item.id}:${r.sys}>${r.counted}=${r.diff}`).join(" "), "a:32>30=-2 b:12>12=0 c:-3>0=3", "diffs");
});
await ok("count: applying a difference leaves the stock at the count, with reason count (= 025)", async () => {
  const d = packDb();
  d.items[0].qty = 20;
  const [r] = CT.diffs([{ id: "i1", n: 17 }], d.items);
  AP.stockMove(d, { ...C0, userId: "u1", reason: "count" }, "i1", r.diff, "count");
  eq(d.items[0].qty, 17, "stock");
  const m = d.movements.at(-1);
  eq([m.type, m.qty, m.note, m.reason_code].join("|"), "out|3|count|count", "movement");
  AP.stockMove(d, { ...C0, userId: "u1", reason: "count" }, "i1", 4, "count");
  eq([d.items[0].qty, d.movements.at(-1).reason_code].join("|"), "21|count", "extra stock found");
});

// ---------- 033: moving between places, counting one shelf, reports ----------
const placesDb = () => {
  const shopId = "s",
    site = AP.mainSite(shopId),
    d = { items: [{ id: "b", shop_id: shopId, sku: "B", name: "Beer", unit: "can", qty: 0, price: 9, cost: 5, min_qty: 0 }], packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], orders: [], order_lines: [], customers: [], locations: [site], item_places: [], transfers: [], settings: { [shopId]: {} } },
    ctx = { shopId, at: "2026-12-04T10:00:00Z", userId: "u1" },
    A = AP.saveLocation(d, ctx, { kind: "bin", parent: site.id, code: "A-01" }),
    B = AP.saveLocation(d, ctx, { kind: "bin", parent: site.id, code: "B-01" });
  return { d, ctx, A, B, at: () => d.item_places.map((p) => `${d.locations.find((l) => l.id == p.location_id).code}=${p.qty}`).sort().join(",") };
};
const code = (fn) => {
  try {
    fn();
  } catch (x) {
    return x.code;
  }
  return "";
};
await ok("move (= 033 move_stock): between places and Not placed, the total stays, never more than held", () => {
  const { d, ctx, A, B, at } = placesDb();
  AP.stockMove(d, { ...ctx, location: A }, "b", 10, "scan");
  AP.stockMove(d, ctx, "b", 4, "scan");
  AP.moveStock(d, ctx, { item_id: "b", from: A, to: B, qty: 3 });
  eq(at(), "A-01=7,B-01=3", "A to B");
  AP.moveStock(d, ctx, { item_id: "b", from: null, to: B, qty: 4 });
  eq(at(), "A-01=7,B-01=7", "Not placed to B");
  AP.moveStock(d, ctx, { item_id: "b", from: A, to: null, qty: 7 });
  eq(at(), "B-01=7", "A emptied to Not placed");
  eq(d.items[0].qty, 14, "total unchanged");
  eq(d.movements.length, 2, "no movement for a move");
  eq(d.transfers.map((x) => x.qty).join(","), "7,4,3", "moves kept, newest first");
  eq(code(() => AP.moveStock(d, ctx, { item_id: "b", from: B, to: A, qty: 8 })), "err.placeShort", "more than held");
  eq(code(() => AP.moveStock(d, ctx, { item_id: "b", from: B, to: B, qty: 1 })), "err.placeSame", "same place");
  eq(code(() => AP.moveStock(d, ctx, { item_id: "b", from: B, to: "nope", qty: 1 })), "err.placeUnknown", "unknown place");
  eq(code(() => AP.moveStock(d, ctx, { item_id: "b", from: B, to: A, qty: 0 })), "err.qtyPositive", "zero");
});
await ok("an order line received into a place, and shipped from one (= 033 receive_order_line)", () => {
  const { d, ctx, A, at } = placesDb();
  AP.createOrder(d, ctx, { id: "o1", type: "in", party: "", lines: [{ id: "l1", item_id: "b", qty: 5 }] });
  AP.receiveLine(d, { ...ctx, location: A }, { line_id: "l1", qty: 5 });
  AP.createOrder(d, ctx, { id: "o2", type: "out", party: "", lines: [{ id: "l2", item_id: "b", qty: 2 }] });
  AP.stockMove(d, ctx, "b", 3, "scan");
  AP.receiveLine(d, { ...ctx, location: A }, { line_id: "l2", qty: 2 });
  eq(`${at()} | ${d.items[0].qty}`, "A-01=3 | 6", "into A, then 2 out of A");
});
await ok("counting one shelf: the review compares with the shelf; extra comes from Not placed first", () => {
  const { d, A } = placesDb();
  d.items[0].qty = 10;
  d.item_places.push({ id: "p", item_id: "b", location_id: A, qty: 4 });
  const [r] = CT.diffs([{ id: "b", n: 9 }], d.items, (it) => AP.heldIn(d.item_places, it, A));
  eq(`${r.sys}>${r.counted}=${r.diff}`, "4>9=5", "against the shelf");
  eq(JSON.stringify(CT.shelfFix(5, AP.unplaced(d.item_places, d.items[0]))), '{"move":5,"adjust":0}', "all from Not placed");
  eq(JSON.stringify(CT.shelfFix(8, 6)), '{"move":6,"adjust":2}', "the rest is new stock");
  eq(JSON.stringify(CT.shelfFix(-2, 6)), '{"move":0,"adjust":-2}', "less: a loss from the shelf");
  eq(JSON.stringify(CT.shelfFix(3, -1)), '{"move":0,"adjust":3}', "nothing Not placed");
});
await ok("stock by place report: each place, then Not placed, and the moves; Movements has a Place column", () => {
  const { d, ctx, A, B } = placesDb();
  AP.stockMove(d, { ...ctx, location: A }, "b", 10, "scan");
  AP.stockMove(d, ctx, "b", 5, "scan");
  AP.moveStock(d, ctx, { item_id: "b", from: A, to: B, qty: 4 });
  const s = { ...d, places: d.item_places, shop: { name: "Shop" }, user: { id: "u1", email: "me@x.la" } },
    R = report(s, "Places", new Date(2026, 11, 4));
  eq(R.no, "LOC-20261204", "doc no.");
  eq(R.tables[0].groups.map((g) => `${g.title}:${g.total[4]}`).join("|"), "A-01 (MAIN):6|B-01 (MAIN):4|Not placed:5", "groups");
  eq(R.tables[0].grand[4], 15, "grand total");
  eq(R.tables[1].groups[0].rows.map((r) => r.slice(4).join("/")).join("|"), "A-01/B-01/4/me@x.la", "moves");
  eq(R.summary.map((x) => x[1]).join(","), "2,10,5,1", "summary");
  const M = report({ ...s, movements: d.movements }, "Movements");
  const pc = M.tables[1].cols.findIndex((c) => c.h == "Place");
  eq(M.tables[1].groups[0].rows.map((r) => r[pc]).join(","), "A-01,", "place column");
});
await ok("moves between places merge into the copy, last 30 days only (sync_changes 033)", async () => {
  const { mergeChanges } = await import("../src/data/delta.js");
  const now = Date.parse("2026-12-04T10:00:00Z"),
    out = mergeChanges({ items: [], transfers: [{ id: "old", created_at: "2026-10-01T00:00:00Z" }] }, { transfers: [{ id: "t1", created_at: "2026-12-04T09:00:00Z" }] }, now);
  eq(out.transfers.map((x) => x.id).join(","), "t1", "new kept, old dropped");
});

// ---------- blocked batches (= 034) ----------
const blockDb = () => {
  const shopId = "s";
  return {
    ctx: { shopId, at: "2026-12-05T10:00:00Z" },
    d: {
      items: [{ id: "m", shop_id: shopId, sku: "MILK", name: "Milk", qty: 19, price: 10, min_qty: 0 }],
      packs: [],
      lots: [
        { id: "a", shop_id: shopId, item_id: "m", expiry: "2099-01-01", qty: 10, batch: "L100" },
        { id: "b", shop_id: shopId, item_id: "m", expiry: "2099-06-01", qty: 5, batch: "L200" },
      ],
      ulots: [{ id: "u", shop_id: shopId, item_id: "m", expiry: null, qty: 4, batch: "L77", created_at: "2026-12-01T00:00:00Z" }],
      movements: [],
      sales: [],
      sale_lines: [],
      orders: [],
      customers: [],
      settings: { [shopId]: { sell_expired: true } },
    },
  };
};
const errKey = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return "no error";
};
await ok("a blocked batch is skipped by a sale and refused when needed (= 034's stock_move)", async () => {
  const { d, ctx } = blockDb();
  eq(errKey(() => AP.blockLot(d, ctx, { item_id: "m", expiry: "2099-01-01", reason: "lunch" })), "err.needReason", "unknown reason");
  eq(errKey(() => AP.blockLot(d, ctx, { item_id: "m", expiry: "2099-01-01", reason: "other", note: " " })), "err.needReason", "other needs a note");
  AP.blockLot(d, ctx, { item_id: "m", expiry: "2099-01-01", reason: "recalled" });
  eq(AP.blockedQty(d, "m"), 10, "blocked units");
  AP.sale(d, ctx, { id: "x1", client_id: "x1", lines: [{ item_id: "m", qty: 6 }], paid: 1e9 });
  eq(d.lots.map((l) => `${l.batch}=${l.qty}`).join(",") + "," + d.ulots.map((l) => `${l.batch}=${l.qty}`).join(","), "L100=10,L77=3", "good batches first, L200 emptied");
  eq(errKey(() => AP.sale(d, ctx, { id: "x2", client_id: "x2", lines: [{ item_id: "m", qty: 4 }], paid: 1e9 })), "err.blocked", "online, even with sell expired on");
  eq(errKey(() => AP.sale(d, ctx, { id: "x3", client_id: "x3", lines: [{ item_id: "m", qty: 1, expiry: "2099-01-01" }], paid: 1e9 })), "err.blocked", "the blocked batch by date");
  eq(errKey(() => AP.stockMove(d, ctx, "m", -4, "ship")), "err.blocked", "shipping out");
  const s = AP.sale(d, { ...ctx, short: true }, { id: "x4", client_id: "x4", lines: [{ item_id: "m", qty: 5 }], paid: 1e9 });
  eq(s.flags.includes("blocked"), true, "offline sale flagged");
  eq(d.lots.find((l) => l.id == "a").qty, 8, "taken from the blocked batch");
  AP.stockMove(d, { ...ctx, reason: "count" }, "m", -1, "count");
  eq(d.lots.find((l) => l.id == "a").qty, 7, "a count may reach it");
  AP.unblockLot(d, ctx, { item_id: "m", expiry: "2099-01-01" });
  AP.sale(d, ctx, { id: "x5", client_id: "x5", lines: [{ item_id: "m", qty: 1 }], paid: 1e9 });
  eq(d.lots.find((l) => l.id == "a").qty, 6, "sells again");
});
await ok("a no-date batch: blocked by id, written off by id (= write_off_batch)", async () => {
  const { d, ctx } = blockDb();
  AP.blockLot(d, ctx, { item_id: "m", lot_id: "u", reason: "hold" });
  eq(d.ulots[0].block_reason, "hold", "blocked");
  AP.writeOffBatch(d, { ...ctx, reason: "returned" }, { lot_id: "u", qty: 3 });
  eq(`${d.ulots[0].qty}/${d.items[0].qty}`, "1/16", "left");
  const m = d.movements.at(-1);
  eq(`${m.batch}/${m.reason_code}/${m.qty}`, "L77/returned/3", "movement");
});

// ---------- customer returns (= 035) ----------
const returnDb = () => {
  const shopId = "s",
    ctx = { shopId, at: new Date().toISOString(), userId: "u1" },
    d = {
      items: [{ id: "j", shop_id: shopId, sku: "JUICE", name: "Juice", qty: 13, price: 10000, min_qty: 0 }],
      packs: [],
      lots: [
        { id: "a", shop_id: shopId, item_id: "j", expiry: "2099-01-01", qty: 3, batch: "A1" },
        { id: "b", shop_id: shopId, item_id: "j", expiry: "2099-06-01", qty: 10, batch: null },
      ],
      ulots: [],
      movements: [],
      sales: [],
      sale_lines: [],
      returns: [],
      orders: [],
      customers: [],
      settings: { [shopId]: {} },
    };
  // 5 juices with 5,000 off: 45,000 paid, 9,000 each
  AP.sale(d, ctx, { id: "x1", client_id: "x1", lines: [{ item_id: "j", qty: 5 }], discount: 5000, paid: 1e9 });
  return { d, ctx };
};
const lotsOf = (d) => d.lots.map((l) => `${l.expiry}:${l.batch || ""}=${l.qty}`).join(",");
await ok("a return: refund from what was paid, units back into the batch they left (= 035's return_sale)", async () => {
  const { d, ctx } = returnDb();
  eq(lotsOf(d), "2099-06-01:=8", "sold A1 and 2 of the later batch");
  const back = (cid, lines, more = {}) =>
    AP.returnSale(d, { ...ctx, reason: "changed_mind", ...more }, { client_id: cid, sale_client_id: "x1", lines, method: more.method || "cash" });
  eq(back("r1", [{ item_id: "j", qty: 2, restock: true }]), 18000, "refund");
  eq(back("r1", [{ item_id: "j", qty: 2, restock: true }]), 18000, "sent twice: once");
  eq(`${d.items[0].qty}|${lotsOf(d)}`, "10|2099-06-01:=8,2099-01-01:A1=2", "back into A1");
  const m = d.movements.at(-1);
  eq(`${m.note}/${m.type}/${m.qty}/${m.batch}/${m.reason_code}/${m.sale_id}`, "return/in/2/A1/changed_mind/null", "movement");
  eq(errKey(() => back("r2", [{ item_id: "j", qty: 4, restock: true }])), "err.returnTooMany", "more than is left");
  eq(errKey(() => back("r2", [])), "err.returnNothing", "nothing");
  eq(errKey(() => back("r2", [{ item_id: "zz", qty: 1 }])), "err.returnNotOnSale", "not on the sale");
  eq(errKey(() => AP.voidSale(d, ctx, d.sales[0])), "err.saleReturned", "no void after a return");
  eq(back("r3", [{ item_id: "j", qty: 3, restock: false }], { method: "transfer", reason: "damaged" }), 27000, "the rest");
  eq(d.items[0].qty, 10, "damaged: no stock back");
  eq(d.returns.filter((r) => r.client_id == "r3").map((r) => `${r.batch || r.expiry}=${r.qty}:${r.refund}`).sort().join(","), "2099-06-01=2:18000,A1=1:9000", "rows per batch");
  eq(AP.returnable(d, d.sales[0])[0].left, 0, "nothing left");
});
await ok("a return is refused when the sale is voided or more than 7 days old", async () => {
  const { d, ctx } = returnDb();
  const r = (more = {}) => AP.returnSale(d, { ...ctx, reason: "changed_mind", ...more }, { client_id: "r9", sale_client_id: "x1", lines: [{ item_id: "j", qty: 1 }], method: "cash" });
  eq(errKey(() => r({ at: new Date(Date.now() + 8 * 864e5).toISOString() })), "err.returnLate", "8 days on");
  eq(r({ at: new Date(Date.now() + 6 * 864e5).toISOString() }), 9000, "6 days on");
  const { d: d2, ctx: c2 } = returnDb();
  AP.voidSale(d2, c2, d2.sales[0]);
  eq(errKey(() => AP.returnSale(d2, { ...c2, reason: "changed_mind" }, { client_id: "r8", sale_client_id: "x1", lines: [{ item_id: "j", qty: 1 }] })), "err.saleVoided", "voided");
});
await ok("refunds of a product add up to what was paid for it", async () => {
  const shopId = "s",
    ctx = { shopId, at: new Date().toISOString() },
    d = { items: [{ id: "j", shop_id: shopId, sku: "J", name: "J", qty: 9, price: 10000, min_qty: 0 }], packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], returns: [], orders: [], settings: { s: {} } };
  AP.sale(d, ctx, { id: "x", client_id: "x", lines: [{ item_id: "j", qty: 3 }], discount: 1000, paid: 1e9 }); // 29,000
  const r = (cid, qty) => AP.returnSale(d, { ...ctx, reason: "wrong_item" }, { client_id: cid, sale_client_id: "x", lines: [{ item_id: "j", qty, restock: true }] });
  eq(`${r("a", 1)}+${r("b", 1)}+${r("c", 1)}`, "9667+9667+9666", "29,000 in all");
});
await ok("the receipt and the Sales report show returns", async () => {
  const { d, ctx } = returnDb();
  AP.returnSale(d, { ...ctx, reason: "changed_mind" }, { client_id: "r1", sale_client_id: "x1", lines: [{ item_id: "j", qty: 2, restock: true }], method: "cash" });
  const html = receiptHtml({ name: "Shop" }, d.sales[0], d.sale_lines, new Map(), d.returns);
  eq(html.includes("Returned") && html.includes("Paid after returns") && html.includes("27,000"), true, "receipt");
  const R = report({ items: d.items, sales: d.sales, saleLines: d.sale_lines, returns: d.returns, shop: { name: "Shop" } }, "Sales");
  eq(R.tables.length, 2, "a table of returns");
  eq(R.tables[1].groups[0].rows.length, 1, "one row");
  const kept = R.summary.find((x) => x[0] == "Sales after refunds (₭)");
  eq(kept?.[1], 27000, "sales after refunds");
});

// ---------- deliveries checked before stock (= 036) ----------
await ok("a delivery waits on the list, then the good part goes into stock (= 036)", async () => {
  const shopId = "s",
    ctx = { shopId, at: new Date().toISOString(), userId: "u1" },
    d = {
      items: [{ id: "y", shop_id: shopId, sku: "YOG", name: "Yogurt", qty: 0, cost: 3000, min_qty: 0 }],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], waiting: [], orders: [], locations: [],
      settings: { [shopId]: {} },
    };
  const w = AP.holdDelivery(d, ctx, { client_id: "h1", item_id: "y", qty: 24, expiry: "2099-03-01", batch: "Y1", party: "Dairy Co", unit_cost: 2000 });
  eq(w.status, "waiting", "on the list");
  eq(AP.holdDelivery(d, ctx, { client_id: "h1", item_id: "y", qty: 24 }), null, "sent twice: once");
  eq(`${d.items[0].qty}|${AP.waitingQty(d, "y")}|${d.lots.length}`, "0|24|0", "not in stock");
  eq(errKey(() => AP.holdDelivery(d, ctx, { client_id: "h2", item_id: "y", qty: 0 })), "err.qtyPositive", "a quantity");
  eq(errKey(() => AP.approveDelivery(d, ctx, { client_id: "h1", good: 25 })), "err.deliveryGood", "never more than arrived");
  eq(errKey(() => AP.approveDelivery(d, ctx, { client_id: "h1", good: 22 })), "err.needReason", "fewer needs a reason");
  AP.approveDelivery(d, { ...ctx, reason: "damaged" }, { client_id: "h1", good: 22 });
  eq(`${d.items[0].qty}|${AP.waitingQty(d, "y")}|${d.lots.map((l) => l.expiry + ":" + l.batch + "=" + l.qty).join()}`, "22|0|2099-03-01:Y1=22", "22 in");
  const m = d.movements.at(-1);
  eq(`${m.note}/${m.qty}/${m.party}/${m.unit_cost}/${m.reason_code}`, "scan/22/Dairy Co/2000/null", "as a scan-in, at its cost");
  eq(d.items[0].cost, 2000, "cost averaged in (nothing on hand before)");
  eq(`${w.status}/${w.good}/${w.reason}`, "done/22/damaged", "entry");
  AP.approveDelivery(d, { ...ctx, reason: "damaged" }, { client_id: "h1", good: 22 });
  eq(d.items[0].qty, 22, "approved twice: once");
});

// ---------- the movement report: one table per kind, and the Export page's dates ----------
await ok("each stock change lands in the table of its kind, delivery checks too", async () => {
  const RG = await import("../src/lib/range.js");
  const { kinds } = await import("../src/lib/report.js");
  const shopId = "s",
    now = new Date(),
    iso = (d) => new Date(now.getTime() - d * 864e5).toISOString(),
    ctx = (d) => ({ shopId, at: iso(d), userId: "u1" }),
    d = {
      items: [{ id: "c", shop_id: shopId, sku: "COKE", name: "Coke", qty: 0, price: 8000, cost: 5000, min_qty: 0, unit: "can" }],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], returns: [], waiting: [], orders: [], locations: [],
      settings: { [shopId]: {} },
    };
  AP.stockMove(d, { ...ctx(5), party: "Lao Drinks" }, "c", 20, "scan", "2099-01-01");
  AP.holdDelivery(d, ctx(4), { client_id: "h1", item_id: "c", qty: 6 });
  AP.approveDelivery(d, { ...ctx(4), reason: "damaged" }, { client_id: "h1", good: 5 });
  d.waiting[0].checked_at = d.movements.at(-1).created_at; // checked as it went in
  AP.sale(d, ctx(3), { id: "x1", client_id: "x1", lines: [{ item_id: "c", qty: 4 }], paid: 1e9, receipt_no: 1 });
  AP.returnSale(d, { ...ctx(3), reason: "changed_mind" }, { client_id: "r1", sale_client_id: "x1", lines: [{ item_id: "c", qty: 1, restock: true }] });
  AP.stockMove(d, { ...ctx(2), party: "Branch 2" }, "c", -3, "scan");
  AP.stockMove(d, { ...ctx(2), reason: "damaged" }, "c", -1, "manual");
  AP.stockMove(d, { ...ctx(1), reason: "count" }, "c", -2, "count");
  const st = { items: d.items, movements: d.movements, sales: d.sales, saleLines: d.sale_lines, returns: d.returns, waiting: d.waiting, shop: { name: "Shop" } };
  const R = report(st, "Movements");
  eq(
    R.tables.map((x) => x.title).join(" | "),
    "Summary by product | Stock received (from suppliers) | Received after checking (approved) | Customer returns put back on the shelf | Sold at the till | Shipped out (to customers / branches) | Written off (damaged, expired, lost…) | Stock count corrections | Deliveries checked (approved / turned away / still waiting)",
    "tables",
  );
  const sold = R.tables.find((x) => x.title == "Sold at the till");
  eq(sold.groups[0].rows[0][2], "1", "the sold table names the receipt");
  const chk = R.tables.at(-1).groups[0].rows[0];
  eq(`${chk[4]}/${chk[5]}/${chk[6]}/${chk[8]}`, "6/5/1/Part approved", "check row");
  eq(R.summary.find((x) => x[0] == "Units received")[1], 20, "received");
  eq(R.summary.find((x) => x[0] == "Deliveries checked: units turned away")[1], 1, "turned away");
  const k = kinds(st);
  eq(st.movements.map((m) => k.of(m)).join(","), "received,approved,sold,returned,shipped,writtenOff,counted", "kinds");
  // export.js loads fonts, which Node cannot import: check its source instead.
  const src = fs.readFileSync(new URL("../src/lib/export.js", import.meta.url), "utf8");
  eq(src.includes('"Party", "Place", "Kind", "Expiry", "Batch", "Receipt"]'), true, "CSV columns appended");
  eq(src.includes("Delivery checked: approved") && src.includes("Delivery checked: turned away"), true, "delivery check rows");
  // only the last 2 days
  const day = (x) => x.toISOString().slice(0, 10),
    two = RG.inRange(st, { from: day(new Date(now.getTime() - 2 * 864e5)), to: day(now) });
  eq(two.movements.length, 3, "movements in range");
  eq(two.sales.length + two.waiting.length, 0, "older sale and check left out");
  eq(RG.inRange(st, {}) === st, true, "no dates: everything");
});

// ---------- bug hunt, round 1 ----------
await ok("a refund given in the dates counts, even for a sale made before them", async () => {
  const RG = await import("../src/lib/range.js");
  const shopId = "s",
    now = Date.now(),
    iso = (d) => new Date(now - d * 864e5).toISOString(),
    day = (d) => iso(d).slice(0, 10),
    d = {
      items: [{ id: "c", shop_id: shopId, sku: "C", name: "Coke", qty: 10, price: 10000, min_qty: 0 }],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], returns: [], orders: [], settings: { s: {} },
    };
  AP.sale(d, { shopId, at: iso(5) }, { id: "old", client_id: "old", lines: [{ item_id: "c", qty: 2 }], paid: 1e9, receipt_no: 7 });
  AP.sale(d, { shopId, at: iso(0) }, { id: "new", client_id: "new", lines: [{ item_id: "c", qty: 1 }], paid: 1e9, receipt_no: 8 });
  AP.returnSale(d, { shopId, at: iso(0), reason: "changed_mind" }, { client_id: "r1", sale_client_id: "old", lines: [{ item_id: "c", qty: 1, restock: true }] });
  const st = { items: d.items, sales: d.sales, saleLines: d.sale_lines, returns: d.returns, movements: d.movements, shop: { name: "S" } },
    today = RG.inRange(st, { from: day(0), to: day(0) }),
    R = report(today, "Sales");
  eq(today.sales.length, 1, "only today's sale");
  const list = R.tables.find((x) => x.title == "Customer returns");
  eq(list?.groups[0].rows[0][2], "7", "the refund, with the old sale's receipt no.");
  eq(R.summary.find((x) => x[0] == "Sales after refunds (₭)")[1], 0, "10,000 sold today less 10,000 given back today");
  const M = report(today, "Movements");
  eq(M.tables.find((x) => x.title == "Customer returns put back on the shelf").groups[0].rows[0][2], "7", "the movement report finds the receipt too");
  eq(RG.inRange(st, { from: day(0), to: day(6) }).sales.length, 2, "From after To is swapped");
});
await ok("a refund is rounded as the database rounds (halves up, after a float's error)", async () => {
  // 9666.499999999999 is how a float may hold 9666.5: the database gives 9667
  eq(AP.refundOf({ paid: 9666.499999999999, sold: 1, left: 2, given: 0 }, 1), 9667, "half up");
  eq(AP.refundOf({ paid: 29000, sold: 3, left: 3, given: 0 }, 1), 9667, "a third of 29,000");
  eq(AP.refundOf({ paid: 29000, sold: 3, left: 1, given: 19334 }, 1), 9666, "the last one: what is left");
});

await ok("a refused change touches nothing (shipping into a blocked batch)", async () => {
  const { d, ctx } = blockDb();
  AP.blockLot(d, ctx, { item_id: "m", expiry: "2099-01-01", reason: "recalled" });
  const before = JSON.stringify(d);
  eq(errKey(() => AP.stockMove(d, ctx, "m", -10, "scan")), "err.blocked", "refused");
  eq(JSON.stringify(d) == before, true, "no movement written, no batch emptied");
});

// ---- barcode labels ----
const BC = await import("../src/lib/barcode.js");
const LB = await import("../src/lib/labels.js");
const sym = (b, i) => b.slice(10 + 11 * i, 21 + 11 * i); // the i-th Code 128 symbol after the quiet zone
await ok("Code 128: check digit and length (COKE-330 in set B, 12345678 in set C)", () => {
  const b = BC.code128("COKE-330");
  eq(b.length, 10 + 11 * 10 + 13 + 10, "length");
  eq(sym(b, 0), "11010010000", "start B");
  eq(sym(b, 9), "11101101110", "check digit 23");
  eq(b.slice(-23, -10), "1100011101011", "stop");
  const c = BC.code128("12345678");
  eq(c.length, 99, "set C is shorter");
  eq(sym(c, 0), "11010011100", "start C");
  eq(sym(c, 5), "10001110110", "check digit 47");
  eq(BC.code128("ເຂົ້າ"), null, "Lao text can't be a barcode");
  eq(BC.code128(""), null, "empty");
});
await ok("EAN-13: a product's own barcode; a wrong check digit falls back to Code 128", () => {
  eq(BC.isEan13("4006381333931"), true, "valid");
  eq(BC.isEan13("4006381333932"), false, "wrong check digit");
  const b = BC.bars("4006381333931");
  eq(b.length, 115, "95 modules + quiet zones");
  eq(b.slice(10, 13) + b.slice(55, 60) + b.slice(102, 105), "10101010101", "guard bars");
  // start B, "4", to C, 6 pairs, check, stop
  eq(BC.bars("4006381333932").length, 10 + 11 * 10 + 13 + 10, "Code 128: first digit alone, then pairs");
});
await ok("every barcode reads back with zxing (the reader the camera uses)", async () => {
  const { readBarcodes, prepareZXingModule } = await import("zxing-wasm/reader");
  const w = fs.readFileSync(new URL("../node_modules/zxing-wasm/dist/reader/zxing_reader.wasm", import.meta.url));
  prepareZXingModule({ overrides: { wasmBinary: w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) }, fireImmediately: true });
  const codes = ["A-01-03", "COKE-330", "12345678", "rice-01", "W2", "abc DEF/9", "12345", "AB1234567CD", "1234567AB", "8859137700016", "7"];
  for (let f = 0; f < 10; f++) {
    const b = f + "85195913201";
    codes.push(b + ((10 - ([...b].reduce((a, d, i) => a + d * (i % 2 ? 3 : 1), 0) % 10)) % 10));
  }
  for (const code of codes) {
    const b = BC.bars(code),
      px = 3,
      width = b.length * px,
      height = 40,
      data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const v = b[Math.floor((i % width) / px)] == "1" ? 0 : 255;
      data.set([v, v, v, 255], i * 4);
    }
    const [r] = await readBarcodes({ data, width, height, colorSpace: "srgb" }, { formats: ["Code128", "EAN13"] });
    eq(r?.text, code, "read back " + code);
  }
});
await ok("sticker sheet: 24 per A4 page, used stickers skipped; one per page on a label printer", () => {
  const L = LB.copies([[{ big: "A", code: "A-01" }, 25], [{ big: "B", code: "B" }, 2.7], [{ big: "C", code: "C" }, -3]]);
  eq(L.length, 27, "copies: whole units, none below 0");
  const a4 = LB.labelSheet(L, "a4", 5);
  eq(a4.match(/class="lpage"/g).length, 2, "32 cells = 2 sheets");
  eq(a4.match(/class="lab"/g).length, 32, "5 blank + 27 stickers");
  eq(a4.match(/<svg/g).length, 27, "a barcode on each sticker");
  const big = LB.labelSheet(L, "a4big", 3);
  eq(big.match(/class="lpage"/g).length, 4, "30 cells at 8 per page = 4 pages");
  eq(big.includes("lab-a4big"), true, "big layout");
  const one = LB.labelSheet(L.slice(0, 3), "l5030");
  eq(one.includes("lab-5030") && !one.includes("lpage"), true, "label printer layout");
  eq(LB.labelSheet([{ big: "ຂ້າວ", code: "ຂ້າວ" }], "l4030").includes("<svg"), false, "no barcode for Lao code");
});

// ---------- bug hunt, round 4 ----------
await ok("a huge copy count is too many, not a crash; notes read as words", async () => {
  const LB2 = await import("../src/lib/labels.js");
  eq(LB2.copies([[{ big: "x", code: "1" }, "1e999"]]).length, LB2.MAX_LABELS + 1, "capped one past the most");
  eq(LB2.copies([[{ big: "x", code: "1" }, "3"]]).length, 3, "3 stays 3");
  const { noteText } = await import("../src/lib/report.js");
  eq(`${noteText("scan")}|${noteText("box count fixed")}|${noteText("Fell off the van")}|${noteText(null)}`, "Scanned|Box count corrected|Fell off the van|", "notes");
});

// ---------- Staff activity, reports for older dates (8 Dec) ----------
await ok("Staff activity: each action goes to the person who did it, once", async () => {
  const RG = await import("../src/lib/range.js");
  const { staffWork, whoOf, whoShort } = await import("../src/lib/report.js");
  const shopId = "s",
    now = new Date(),
    iso = (d) => new Date(now.getTime() - d * 864e5).toISOString(),
    ctx = (d, userId) => ({ shopId, at: iso(d), userId }),
    d = {
      items: [{ id: "c", shop_id: shopId, sku: "COKE", name: "Coke", qty: 0, price: 8000, cost: 5000, min_qty: 0, unit: "can" }],
      packs: [], lots: [], ulots: [], movements: [], sales: [], sale_lines: [], returns: [], waiting: [], orders: [], locations: [],
      settings: { [shopId]: {} },
    };
  AP.stockMove(d, ctx(5, "mgr"), "c", 20, "scan", "2099-01-01"); // mgr received
  AP.holdDelivery(d, ctx(4, "cash"), { client_id: "h1", item_id: "c", qty: 6 }); // cash scanned for checking
  AP.approveDelivery(d, { ...ctx(4, "mgr"), reason: "damaged" }, { client_id: "h1", good: 5 }); // mgr checked
  d.waiting[0].checked_at = d.movements.at(-1).created_at;
  AP.sale(d, ctx(3, "cash"), { id: "x1", client_id: "x1", lines: [{ item_id: "c", qty: 4 }], paid: 1e9, receipt_no: 1 });
  AP.sale(d, ctx(3, "cash"), { id: "x2", client_id: "x2", lines: [{ item_id: "c", qty: 1 }], paid: 1e9, receipt_no: 2 });
  AP.voidSale(d, { ...ctx(2, "mgr"), reason: "other" }, d.sales.find((x) => x.id == "x2")); // mgr voided cash's sale
  AP.returnSale(d, { ...ctx(2, "cash"), reason: "changed_mind" }, { client_id: "r1", sale_client_id: "x1", lines: [{ item_id: "c", qty: 1, restock: true }] });
  AP.stockMove(d, { ...ctx(1, "mgr"), reason: "count" }, "c", -2, "count");
  const st = {
    items: d.items, movements: d.movements, sales: d.sales, saleLines: d.sale_lines, returns: d.returns, waiting: d.waiting, transfers: [{ created_by: "mgr", created_at: iso(1) }],
    shop: { name: "Shop" }, user: { id: "mgr", email: "boss@shop.la" }, role: "staff",
    names: [{ user_id: "cash", email: "noy@shop.la", role: "cashier" }, { user_id: "gone", email: "old@shop.la", role: "cashier", left_at: iso(10) }],
  };
  const sum = (who, k) => staffWork(st).filter((r) => r.who == who).reduce((a, r) => a + r[k], 0);
  eq(["receipts", "voids", "returns", "scanned"].map((k) => sum("cash", k)).join(), "1,0,1,1", "the cashier: 1 sale (1 voided), 1 return, 1 scan");
  eq(["received", "checked", "voids", "counted", "moves", "receipts"].map((k) => sum("mgr", k)).join(), "1,1,1,1,1,0", "the manager");
  eq(sum("cash", "sales"), 4 * 8000, "kip sold (the voided sale left out)");
  eq(sum("mgr", "shipped") + sum("mgr", "other") + sum("cash", "other"), 0, "nothing counted twice (approved, returned, voided stock)");
  const R = report(st, "Staff");
  eq(R.tables.length, 3, "three tables");
  eq(R.tables[0].groups[0].rows.map((r) => r[1] + ":" + r[2]).join(), "boss@shop.la:manager,noy@shop.la:cashier", "names and roles");
  eq(R.summary[0][1], 2, "two people");
  eq(whoOf(st, "gone") + "|" + whoShort(st, "gone"), "old@shop.la (left)|old (left)", "someone who left");
  // only the last 2 days: each action at its own time, transfers too
  const day = (x) => x.toISOString().slice(0, 10),
    two = RG.inRange(st, { from: day(new Date(now.getTime() - 2 * 864e5)), to: day(now) });
  eq(staffWork(two).reduce((a, r) => a + r.actions, 0), 4, "void, return, count, move");
  eq(two.transfers.length, 1, "moves narrowed too");
});

await ok("older dates: what needs downloading, and how many days", async () => {
  const RG = await import("../src/lib/range.js");
  const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  eq(RG.needsHistory({ from: day(10) }), false, "10 days: on this device");
  eq(RG.needsHistory({ from: day(90) }), true, "90 days: downloaded");
  eq(RG.needsHistory({ to: day(90) }), false, "no From: this device");
  eq(RG.needsHistory({ from: day(1), to: day(90) }), true, "the wrong way round is swapped");
  eq(RG.spanDays({ from: day(89) }), 90, "90 days");
  eq(RG.spanDays({ from: day(400) }) > RG.MAX_DAYS, true, "more than a year");
  eq(RG.spanDays({}), 0, "no dates");
  eq(RG.DATED.includes("Staff"), true, "the staff report takes the dates");
});

await ok("a delivery scanned long ago and checked lately stays on the device", async () => {
  const { mergeChanges } = await import("../src/data/delta.js");
  const old = new Date(Date.now() - 40 * 864e5).toISOString(),
    lately = new Date(Date.now() - 864e5).toISOString(),
    server = { items: [], orders: [], orderLines: [], movements: [], sales: [], saleLines: [], transfers: [], returns: [], packReceipts: [], waiting: [], lots: [], ulots: [] };
  const out = mergeChanges(server, {
    deliveries_waiting: [
      { id: "w1", client_id: "w1", status: "done", created_at: old, checked_at: lately, updated_at: lately },
      { id: "w2", client_id: "w2", status: "done", created_at: old, checked_at: old, updated_at: lately },
    ],
  });
  eq(out.waiting.map((w) => w.id).join(), "w1", "checked lately kept, checked long ago dropped");
});

await ok("write-offs by person: value at today's cost, by reason; sales and counts left out", async () => {
  const { writeOffsBy } = await import("../src/lib/report.js");
  const { t } = await import("../src/i18n/index.js");
  const now = Date.UTC(2026, 11, 12, 12),
    ago = (d) => new Date(now - d * 864e5).toISOString(),
    s = {
      items: [
        { id: "a", sku: "A", cost: 1000 },
        { id: "b", sku: "B", cost: 250 },
      ],
      movements: [
        { id: "1", item_id: "a", sku: "A", type: "out", qty: 3, reason_code: "expired", created_by: "mgr", created_at: ago(1) },
        { id: "2", item_id: "b", sku: "B", type: "out", qty: 4, reason_code: "damaged", created_by: "mgr", created_at: ago(2) },
        { id: "3", item_id: "a", sku: "A", type: "out", qty: 10, reason_code: "theft", created_by: "own", created_at: ago(3) },
        // a write-off from before reasons: an expired batch
        { id: "4", item_id: "a", sku: "A", type: "out", qty: 1, note: "written off", created_by: "mgr", created_at: ago(9) },
        // not write-offs: a sale, a count correction, stock received
        { id: "5", item_id: "a", sku: "A", type: "out", qty: 5, sale_id: "x", created_by: "mgr", created_at: ago(1) },
        { id: "6", item_id: "a", sku: "A", type: "out", qty: 2, reason_code: "count", created_by: "mgr", created_at: ago(1) },
        { id: "7", item_id: "a", sku: "A", type: "in", qty: 9, note: "scan", created_by: "mgr", created_at: ago(1) },
        // a product since deleted: found by its sku, else worth 0 but still counted
        { id: "8", item_id: null, sku: "B", type: "out", qty: 2, reason_code: "own_use", created_by: "left", created_at: ago(4) },
        { id: "9", item_id: null, sku: "GONE", type: "out", qty: 7, reason_code: "damaged", created_by: "left", created_at: ago(4) },
      ],
    };
  const week = writeOffsBy(s, now - 7 * 864e5);
  eq(week.map((p) => p.who).join(), "own,mgr,left", "biggest value first");
  const mgr = week.find((p) => p.who == "mgr");
  eq(mgr.n, 2, "mgr: 2 write-offs this week (not the sale, count or delivery)");
  eq(mgr.value, 3 * 1000 + 4 * 250, "mgr: value at today's cost");
  eq(mgr.reasons.expired.value + "|" + mgr.reasons.damaged.n, "3000|1", "mgr: by reason");
  const left = week.find((p) => p.who == "left");
  eq(left.n + "|" + left.value, "2|500", "a deleted product: by sku, else 0, still counted");
  const before = writeOffsBy(s, now - 14 * 864e5, now - 7 * 864e5);
  eq(before.length + "|" + before[0].reasons.expired.n, "1|1", "the week before: the old write-off, as expired");
  eq(writeOffsBy(s).reduce((a, p) => a + p.n, 0), 6, "no dates: everything");
  const { writeOffsIn } = await import("../src/lib/report.js");
  const [w1, w2] = writeOffsIn(s, [[now - 7 * 864e5, Infinity], [now - 14 * 864e5, now - 7 * 864e5]]);
  eq(w1.reduce((a, p) => a + p.n, 0) + "|" + w2.reduce((a, p) => a + p.n, 0), "5|1", "two weeks in one pass: same as asking for each");
  eq(JSON.stringify(w1), JSON.stringify(week), "this week matches writeOffsBy");
  // the Staff activity export: a "Write-offs by person" table, a column per reason used
  const R = report(
    { ...s, sales: [], returns: [], waiting: [], transfers: [], shop: { name: "T" }, user: { id: "own", email: "owner@x.la" }, role: "owner", names: [{ user_id: "mgr", email: "somchai@x.la", role: "manager" }] },
    "Staff",
  );
  const wt = R.tables.find((x) => x.cols.some((c) => c.h == t("reason.theft")));
  eq(!!wt, true, "the write-off table is in the Staff report");
  eq(wt.cols.slice(5).map((c) => c.h).join(), ["expired", "damaged", "theft", "own_use"].map((c) => t("reason." + c)).join(), "reason columns in form order");
  const row = wt.groups[0].rows.find((r) => String(r[1]).startsWith("somchai"));
  eq(row.slice(3, 6).join("|"), "3|5000|4000", "somchai: 3 write-offs, 5,000 ₭, 4,000 of it expired");
  eq(wt.groups[0].total[4], 3000 + 1000 + 1000 + 10000 + 500, "total value");
});

await ok("Supabase's email and sign-in limits get our own text; other errors pass through", async () => {
  const { authErrKey } = await import("../src/lib/autherr.js");
  eq(authErrKey({ code: "over_email_send_rate_limit", status: 429, message: "email rate limit exceeded" }), "auth.emailLimit", "email limit");
  eq(authErrKey({ code: "over_request_rate_limit", status: 429 }), "auth.tooManyTries", "request limit");
  eq(authErrKey({ status: 429, message: "slow down" }), "auth.tooManyTries", "any other 429");
  eq(authErrKey({ code: "invalid_credentials", status: 400, message: "Invalid login credentials" }), null, "wrong password shown as given");
  eq(authErrKey(null), null, "no error");
});

console.log("\nWorker mode (lib/work.js)");
{
  const W = await import("../src/lib/work.js");
  const shop = () => ({
    items: [
      { id: "a", name: "Beer", sku: "B1", qty: 50 },
      { id: "b", name: "Chips", sku: "C1", qty: 12 },
      { id: "c", name: "Soap", sku: "S1", qty: 0 },
    ],
    locations: [
      { id: "L10", code: "A-10" },
      { id: "L2", code: "A-2" },
      { id: "LB", code: "B-1" },
      { id: "LX", code: "Z-9", retired_at: "2026-01-01" },
    ],
    places: [
      { item_id: "a", location_id: "L10", qty: 10 },
      { item_id: "a", location_id: "L2", qty: 15 },
      { item_id: "b", location_id: "LB", qty: 12 },
      { item_id: "a", location_id: "LX", qty: 5 },
    ],
    orders: [
      { id: "o1", type: "out", status: "pending", created_at: "2026-12-02" },
      { id: "o0", type: "out", status: "pending", created_at: "2026-12-01" },
      { id: "i1", type: "in", status: "pending", created_at: "2026-12-03" },
      { id: "i2", type: "in", status: "done", created_at: "2026-12-01" },
    ],
    orderLines: [
      { id: "l1", order_id: "o1", item_id: "a", qty: 40, received: 0 },
      { id: "l2", order_id: "o1", item_id: "b", qty: 5, received: 2 },
      { id: "l3", order_id: "o1", item_id: "c", qty: 3, received: 3 },
      { id: "l4", order_id: "i1", item_id: "c", qty: 6, received: 1 },
    ],
  });
  await ok("a pick list walks the shelves in order (A-2 before A-10), then Not placed for what they lack", () => {
    const st = W.pickList(shop(), { id: "o1" });
    eq(st.map((x) => `${x.code || "-"}:${x.item}:${x.qty}`).join(" "), "A-2:a:15 A-10:a:10 B-1:b:3 -:a:15", "stops");
  });
  await ok("a pick list leaves out retired shelves and lines already done", () => {
    const st = W.pickList(shop(), { id: "o1" });
    eq(st.some((x) => x.code == "Z-9"), false, "retired shelf");
    eq(st.some((x) => x.item == "c"), false, "line done");
  });
  await ok("put away lists products with stock not on a shelf", () => {
    eq(W.putList(shop()).map((x) => `${x.item.id}:${x.n}`).join(" "), "a:20", "Beer: 50 - 30 on shelves");
  });
  await ok("waiting orders come oldest first, and the job counts", () => {
    const s = shop();
    eq(W.waitingOrders(s, "out").map((o) => o.id).join(","), "o0,o1", "oldest first");
    const n = W.jobCounts(s, true);
    eq(`${n.recv}/${n.put}/${n.pick}`, "1/1/2", "counts");
    eq(W.jobCounts(s, false).put, 0, "no shelves: nothing to put away");
  });
  await ok("the shelves already holding a product, most first, no retired ones", () => {
    eq(W.shelvesOf(shop(), "a").map((x) => `${x.loc.code}:${x.qty}`).join(" "), "A-2:15 A-10:10", "shelves");
  });
}

console.log("\nHandheld scanner as a keyboard (lib/wedge.js)");
{
  const { makeWedge } = await import("../src/lib/wedge.js");
  // keys: [key, ms since the last one]; returns what was scanned
  const play = (keys, target = { value: "" }) => {
    let clock = 1000;
    const got = [];
    const k = makeWedge((code, start) => got.push([code, start?.value, start?.snap]), () => "snap", () => clock);
    for (const [key, gap] of keys) {
      clock += gap;
      k({ key, target, preventDefault() {} });
    }
    return got;
  };
  const fast = (s, gap = 8) => [...s].map((c) => [c, gap]);
  await ok("a fast burst ending in Enter is a scan", () => {
    eq(play([...fast("8851234000011"), ["Enter", 8]]).map((x) => x[0]).join(), "8851234000011", "code");
  });
  await ok("Shift before each capital letter is part of the scan (shelf A-01)", () => {
    eq(play([["Shift", 5], ["A", 5], ["-", 8], ["0", 8], ["1", 8], ["Enter", 8]]).map((x) => x[0]).join(), "A-01", "shelf code");
  });
  await ok("a person typing slowly is not a scan", () => {
    eq(play([...fast("1234", 180), ["Enter", 150]]).length, 0, "slow typing");
  });
  await ok("fewer than 4 characters is not a scan", () => {
    eq(play([...fast("12"), ["Enter", 8]]).length, 0, "too short");
  });
  await ok("with the Lao keyboard on, a scanner's keys are read from their positions", async () => {
    const { charOf } = await import("../src/lib/wedge.js");
    eq(charOf({ key: "ຢ", code: "Digit1" }), "1", "digit");
    eq(charOf({ key: "ຟ", code: "KeyA", shiftKey: true }), "A", "capital");
    eq(charOf({ key: "ຟ", code: "KeyA" }), "a", "small");
    eq(charOf({ key: "ຂ", code: "Minus" }), "-", "dash");
    eq(charOf({ key: "7", code: "Digit7" }), "7", "plain ASCII as typed");
  });
  await ok("the box's value and the caller's state from before the burst come back", () => {
    const got = play([...fast("A-02"), ["Enter", 8]], { value: "100" });
    eq(got[0][1], "100", "box value before");
    eq(got[0][2], "snap", "state before");
  });
}

console.log("\nError reports (errors.js)");
{
  const { isNoise, isBug, makeReporter } = await import("../src/lib/errors.js");
  await ok("noise isn't reported: extensions, network drops, stale updates, ResizeObserver", () => {
    eq(isNoise("x is not defined", "chrome-extension://abc/x.js"), true, "extension");
    eq(isNoise("TypeError: Failed to fetch"), true, "network");
    eq(isNoise("Failed to fetch dynamically imported module: /assets/x.js"), true, "stale");
    eq(isNoise("ResizeObserver loop completed with undelivered notifications."), true, "resize");
    eq(isNoise("Cannot read properties of undefined (reading 'qty')", "https://app.rapideims.com/assets/index-x.js"), false, "a real bug");
  });
  await ok("a bug is a code mistake, not a refusal with an i18n code", () => {
    eq(isBug(new TypeError("Cannot read properties of null")), true, "TypeError");
    eq(isBug(Object.assign(new Error("till limit"), { code: "err.tillLimit" })), false, "refusal");
    eq(isBug(new Error("plain error from the server")), false, "plain Error");
    eq(isBug(new TypeError("Failed to fetch")), false, "offline");
  });
  await ok("the same message is sent once per session, at most 20 in all", () => {
    const sent = [];
    const r = makeReporter((x) => sent.push(x.message));
    r.report({ message: "a" });
    r.report({ message: "a" });
    for (let i = 0; i < 30; i++) r.report({ message: "m" + i });
    eq(sent.filter((m) => m == "a").length, 1, "same once");
    eq(sent.length, 20, "capped");
  });
  await ok("offline, up to 10 wait and go when the network is back", () => {
    let up = false;
    const sent = [];
    const r = makeReporter((x) => sent.push(x.message), { online: () => up });
    for (let i = 0; i < 12; i++) r.report({ message: "o" + i });
    eq(sent.length, 0, "nothing while offline");
    up = true;
    r.flush();
    eq(sent.length, 10, "sent after");
  });
  await ok("a report that fails doesn't throw", async () => {
    const r = makeReporter(() => Promise.reject(new Error("down")));
    r.report({ message: "x" });
    await new Promise((res) => setTimeout(res, 0));
  });
}

console.log(fails ? `\n${fails} FAILED` : "\nAll unit checks passed");
process.exit(fails ? 1 : 0);
