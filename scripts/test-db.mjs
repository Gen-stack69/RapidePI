// Runs the migrations in an in-memory Postgres (PGlite) with a minimal stand-in
// for Supabase's auth schema, then checks security and stock rules.
// Usage: npm run test:db
import { freshDb, applyMigration } from "./lib/pgtest.mjs";

// Up to 027: most checks below call the older versions of the stock
// functions directly. 028, which closes those to the app, runs at the end.
const db = await freshDb({ before: "028" });

const A = "00000000-0000-0000-0000-00000000000a",
  B = "00000000-0000-0000-0000-00000000000b";
await db.exec(`insert into auth.users values ('${A}'), ('${B}')`);

let failures = 0;
const as = async (user, sql, params) => {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${user ?? ""}', false);
                 set role ${user ? "authenticated" : "anon"};`);
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec("reset role");
  }
};
const ok = async (name, fn) => {
  try {
    await fn();
    console.log("  pass ", name);
  } catch (e) {
    failures++;
    console.log("  FAIL ", name, "-", e.message);
  }
};
const rejects = (name, fn) =>
  ok(name, async () => {
    let threw = false;
    try {
      await fn();
    } catch {
      threw = true;
    }
    if (!threw) throw new Error("expected an error, got success");
  });
const eq = (a, b, what) => {
  if (String(a) !== String(b)) throw new Error(`${what}: expected ${b}, got ${a}`);
};

const shopA = (await as(A, "select create_shop('Shop A') id")).rows[0].id;
const shopB = (await as(B, "select create_shop('Shop B') id")).rows[0].id;
const item = (
  await as(A, "insert into items (shop_id, sku, name, min_qty) values ($1, 'B-1', 'Bolt', 5) returning id", [shopA])
).rows[0].id;

console.log("Isolation");
await ok("owner sees own item", async () =>
  eq((await as(A, "select count(*) n from items")).rows[0].n, 1, "rows"));
await ok("other shop sees nothing", async () =>
  eq((await as(B, "select count(*) n from items")).rows[0].n, 0, "rows"));
await ok("anonymous sees nothing", async () =>
  eq((await as(null, "select count(*) n from shops").catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n, 0, "rows"));
await rejects("cannot insert into another shop", () =>
  as(B, "insert into items (shop_id, sku, name) values ($1, 'X', 'X')", [shopA]));
await rejects("cannot adjust another shop's stock", () =>
  as(B, "select adjust_stock($1, 5)", [item]));
await ok("cannot edit another shop's item (0 rows)", async () =>
  eq((await as(B, "update items set name = 'hacked' where id = $1", [item])).affectedRows ?? 0, 0, "rows"));

console.log("Stock rules");
await rejects("qty column not writable directly", () =>
  as(A, "update items set qty = 999 where id = $1", [item]));
await ok("adjust_stock adds and logs", async () => {
  eq((await as(A, "select adjust_stock($1, 10, 'test') q", [item])).rows[0].q, 10, "qty");
  eq((await as(A, "select count(*) n from movements")).rows[0].n, 1, "movements");
});
await rejects("cannot go negative", () => as(A, "select adjust_stock($1, -11)", [item]));
await ok("set_stock logs the difference", async () => {
  eq((await as(A, "select set_stock($1, 7) q", [item])).rows[0].q, 7, "qty");
  eq((await as(A, "select qty from movements order by created_at desc, type limit 1")).rows[0].qty, 3, "diff");
});

console.log("Orders");
const ord = (
  await as(A, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'out', 2) returning id", [shopA, item])
).rows[0].id;
await rejects("order status not writable directly", () =>
  as(A, "update orders set status = 'done' where id = $1", [ord]));
await ok("complete_order ships stock", async () => {
  await as(A, "select complete_order($1)", [ord]);
  eq((await as(A, "select qty from items where id = $1", [item])).rows[0].qty, 5, "qty");
});
await rejects("cannot complete twice", () => as(A, "select complete_order($1)", [ord]));
await ok("an inbound order received with an expiry date makes a dated batch (013)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'MILK-1', 'Milk', 'consumable') returning id", [shopA]))
    .rows[0].id;
  const o = (await as(A, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 4) returning id", [shopA, it])).rows[0].id;
  await as(A, "select complete_order($1, $2)", [o, "2030-01-31"]);
  const lot = (await as(A, "select qty, expiry::text as d from lots where item_id = $1", [it])).rows;
  eq(lot.length, 1, "lots");
  eq(+lot[0].qty, 4, "lot qty");
  eq(lot[0].d, "2030-01-31", "lot date");
  eq(+(await as(A, "select qty from items where id = $1", [it])).rows[0].qty, 4, "stock");
  await as(A, "delete from items where id = $1", [it]); // later checks count the shop's products
});
await ok("a product takes a photo stored in its own shop folder (014)", async () => {
  const p = `${shopA}/${item}-abc123.jpg`;
  await as(A, "update items set photo = $1 where id = $2", [p, item]);
  eq((await as(A, "select photo from items where id = $1", [item])).rows[0].photo, p, "photo path");
  await as(A, "update items set photo = null where id = $1", [item]);
});
await rejects("a product photo outside the product's own file is refused (014)", () =>
  as(A, "update items set photo = $1 where id = $2", [`${shopB}/${item}-abc123.jpg`, item]));
await ok("a batch's expiry date can be corrected, and joins a batch already on that date (015)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'JUICE-1', 'Juice', 'consumable') returning id", [shopA])).rows[0].id;
  await as(A, "select adjust_stock($1, 5, 't', $2)", [it, "2026-01-01"]);
  await as(A, "select adjust_stock($1, 3, 't', $2)", [it, "2027-06-30"]);
  const lot = (await as(A, "select id from lots where item_id = $1 and expiry = '2026-01-01'", [it])).rows[0].id;
  await as(A, "select change_lot_expiry($1, $2)", [lot, "2027-01-01"]);
  let rows = (await as(A, "select expiry::text as d, qty from lots where item_id = $1 order by expiry", [it])).rows;
  eq(rows.map((r) => r.d + "=" + +r.qty).join(","), "2027-01-01=5,2027-06-30=3", "moved");
  const again = (await as(A, "select id from lots where item_id = $1 and expiry = '2027-01-01'", [it])).rows[0].id;
  await as(A, "select change_lot_expiry($1, $2)", [again, "2027-06-30"]);
  rows = (await as(A, "select expiry::text as d, qty from lots where item_id = $1", [it])).rows;
  eq(rows.map((r) => r.d + "=" + +r.qty).join(","), "2027-06-30=8", "merged");
  eq(+(await as(A, "select qty from items where id = $1", [it])).rows[0].qty, 8, "stock unchanged");
  await as(A, "delete from items where id = $1", [it]);
});
await rejects("another shop cannot change a batch's date (015)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'JUICE-2', 'Juice', 'consumable') returning id", [shopA])).rows[0].id;
  await as(A, "select adjust_stock($1, 2, 't', $2)", [it, "2026-02-02"]);
  const lot = (await as(A, "select id from lots where item_id = $1", [it])).rows[0].id;
  try { await as(B, "select change_lot_expiry($1, $2)", [lot, "2027-02-02"]); }
  finally { await as(A, "delete from items where id = $1", [it]); }
});
await ok("a batch keeps its batch / production numbers, each once, and they follow a date change (016)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'COKE-B', 'Coke', 'consumable') returning id", [shopA])).rows[0].id;
  const num = async (d) => (await as(A, "select batch from lots where item_id = $1 and expiry = $2", [it, d])).rows[0]?.batch ?? null;
  await as(A, "select adjust_stock($1, 6, 't', $2)", [it, "2027-03-01"]);
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2027-03-01", "L100"]);
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2027-03-01", "l100"]);
  eq(await num("2027-03-01"), "L100", "same number once");
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2027-03-01", "L200"]);
  eq(await num("2027-03-01"), "L100, L200", "two deliveries, one date");
  await as(A, "select set_lot_batch($1, $2, $3, false)", [it, "2027-03-01", "L300"]);
  eq(await num("2027-03-01"), "L300", "corrected");
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2029-09-09", "NOPE"]);
  eq((await as(A, "select count(*)::int as n from lots where item_id = $1", [it])).rows[0].n, 1, "no batch made for a date not in stock");
  await as(A, "select adjust_stock($1, 2, 't', $2)", [it, "2027-04-01"]);
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2027-04-01", "L400"]);
  const lot = (await as(A, "select id from lots where item_id = $1 and expiry = '2027-04-01'", [it])).rows[0].id;
  await as(A, "select change_lot_expiry($1, $2)", [lot, "2027-03-01"]);
  eq(await num("2027-03-01"), "L300, L400", "numbers join with the batches");
  await as(A, "delete from items where id = $1", [it]);
});
await rejects("another shop cannot set a batch number (016)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'COKE-C', 'Coke', 'consumable') returning id", [shopA])).rows[0].id;
  await as(A, "select adjust_stock($1, 2, 't', $2)", [it, "2027-02-02"]);
  try { await as(B, "select set_lot_batch($1, $2, $3)", [it, "2027-02-02", "X"]); }
  finally { await as(A, "delete from items where id = $1", [it]); }
});
await rejects("cannot order another shop's item", () =>
  as(B, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 1)", [shopB, item]));

console.log("Automation");
await ok("auto-reorder creates one pending order", async () => {
  await as(A, "update settings set auto_reorder = true where shop_id = $1", [shopA]);
  await as(A, "select adjust_stock($1, -2)", [item]); // 3 < min 5
  await as(A, "select adjust_stock($1, -1)", [item]); // still low, no duplicate
  const r = (await as(A, "select qty from orders where auto and status = 'pending'")).rows;
  eq(r.length, 1, "auto orders");
  eq(r[0].qty, 7, "reorder qty (2*5-3)");
});
await rejects("staff/other user cannot change settings", async () => {
  const r = await as(B, "update settings set auto_reorder = false where shop_id = $1 returning 1", [shopA]);
  if (!r.rows.length) throw new Error("no rows");
});

// ---------- expiry and the till ----------
// Run on shop B, so shop A keeps exactly the one item the Billing checks expect.
// C is staff in shop B.
const C = "00000000-0000-0000-0000-00000000000c";
await db.exec(`insert into auth.users values ('${C}'); insert into members values ('${shopB}', '${C}', 'staff')`);
const one = async (user, sql, params) => (await as(user, sql, params)).rows[0];
const qtyOf = async (id) => +(await one(B, "select qty from items where id = $1", [id])).qty;
const lotsOf = async (id) =>
  (await as(B, "select to_char(expiry, 'YYYY-MM-DD') e, qty::int q from lots where item_id = $1 order by expiry", [id]))
    .rows.map((r) => `${r.e}:${r.q}`)
    .join(" ");
// Stock equals its movements, and dated stock never exceeds stock (none when below zero).
const balanced = async () => {
  const bad = await as(B, `
    select i.sku from items i
    where i.qty <> coalesce((select sum(case when m.type = 'in' then m.qty else -m.qty end)
                             from movements m where m.item_id = i.id), 0)
       or coalesce((select sum(qty) from lots l where l.item_id = i.id), 0) > greatest(i.qty, 0)`);
  if (bad.rows.length) throw new Error("stock out of step for " + bad.rows.map((r) => r.sku).join(", "));
};
const milk = (
  await one(
    B,
    `insert into items (shop_id, sku, name, kind, price, price_wholesale, wholesale_min_qty)
     values ($1, 'MILK', 'Milk', 'consumable', 10000, 9000, 12) returning id`,
    [shopB],
  )
).id;
const soap = (
  await one(B, "insert into items (shop_id, sku, name, price) values ($1, 'SOAP', 'Soap', 5000) returning id", [shopB])
).id;

console.log("Expiry");
await ok("receiving with an expiry date makes a lot; the same date again adds to it", async () => {
  await as(B, "select adjust_stock($1, 5, 'in', '2099-03-01')", [milk]);
  await as(B, "select adjust_stock($1, 3, 'in', '2099-03-01')", [milk]);
  await as(B, "select adjust_stock($1, 4, 'in', '2099-01-01')", [milk]);
  await as(B, "select adjust_stock($1, 2)", [milk]); // no date recorded
  await as(B, "select adjust_stock($1, 6, 'in', '2000-01-01')", [milk]); // already expired
  eq(await qtyOf(milk), 20, "qty");
  eq(await lotsOf(milk), "2000-01-01:6 2099-01-01:4 2099-03-01:8", "lots");
  await balanced();
});
await ok("stock leaves soonest-in-date first, then undated, expired last", async () => {
  await as(B, "select adjust_stock($1, -5)", [milk]); // 4 of Jan, 1 of Mar
  eq(await lotsOf(milk), "2000-01-01:6 2099-03-01:7", "after 5");
  await as(B, "select adjust_stock($1, -8)", [milk]); // 7 of Mar, 1 undated
  eq(await lotsOf(milk), "2000-01-01:6", "after 13");
  await as(B, "select adjust_stock($1, -2)", [milk]); // last undated, then 1 expired
  eq(await lotsOf(milk), "2000-01-01:5", "after 15");
  eq(await qtyOf(milk), 5, "qty");
  await balanced();
});
await ok("write_off_lot takes the whole lot out of stock and logs it", async () => {
  const lot = (await one(B, "select id from lots where item_id = $1", [milk])).id;
  await as(C, "select write_off_lot($1)", [lot]); // staff may do it
  eq(await qtyOf(milk), 0, "qty");
  eq(await lotsOf(milk), "", "lots");
  eq(
    (await one(B, "select note from movements where item_id = $1 order by created_at desc limit 1", [milk])).note,
    "expired",
    "note",
  );
  await balanced();
});
await rejects("lots cannot be written directly", () =>
  as(B, "insert into lots (shop_id, item_id, expiry, qty) values ($1, $2, '2099-01-01', 1)", [shopB, milk]));
await rejects("stock_move is not callable by clients", () =>
  as(B, "select stock_move($1, 100, 'x', null, null)", [milk]));
await rejects("another shop cannot write off my lot", async () => {
  await as(B, "select adjust_stock($1, 1, 'in', '2099-05-05')", [milk]);
  const lot = (await one(B, "select id from lots where item_id = $1", [milk])).id;
  await as(A, "select write_off_lot($1)", [lot]);
});

console.log("Cashier");
await as(B, "select adjust_stock($1, 30, 'in', '2099-06-01')", [milk]); // milk 31
await as(B, "select adjust_stock($1, 10)", [soap]); // soap 10
// Every sale comes from a till (004); this one stands in for the counter.
const counter = (await one(B, "select register_till($1, 'Counter') c", [shopB])).c;
const sell = (user, cid, lines, disc = 0, method = "cash", paid = 1e9) =>
  one(user, "select create_sale($1, $2, $3::jsonb, $4, $5, $6, null, $7) id", [
    shopB,
    cid,
    JSON.stringify(lines),
    disc,
    method,
    paid,
    counter,
  ]);
let sale1;
await ok("a sale takes stock and is priced on the server", async () => {
  sale1 = (
    await sell(
      C,
      "till-1-0001",
      [
        { item_id: milk, qty: 2 },
        { item_id: soap, qty: 1 },
        { item_id: milk, qty: 1 },
      ],
      0,
      "cash",
      50000,
    )
  ).id;
  const s = await one(
    B,
    "select receipt_no, subtotal::int, total::int, paid::int, change_due::int from sales where id = $1",
    [sale1],
  );
  eq(`${s.receipt_no} ${s.subtotal} ${s.total} ${s.paid} ${s.change_due}`, "1 35000 35000 50000 15000", "sale");
  eq((await one(B, "select count(*)::int n from sale_lines where sale_id = $1", [sale1])).n, 2, "lines (milk merged)");
  eq(await qtyOf(milk), 28, "milk");
  eq(await qtyOf(soap), 9, "soap");
  await balanced();
});
await ok("the same sale sent twice is sold once", async () => {
  eq((await sell(C, "till-1-0001", [{ item_id: milk, qty: 2 }])).id, sale1, "same sale");
  eq(await qtyOf(milk), 28, "milk unchanged");
});
await ok("the wholesale price applies from the wholesale quantity", async () => {
  const id = (await sell(B, "till-1-0002", [{ item_id: milk, qty: 12 }])).id;
  eq((await one(B, "select unit_price::int p from sale_lines where sale_id = $1", [id])).p, 9000, "price");
  eq((await one(B, "select receipt_no from sales where id = $1", [id])).receipt_no, 2, "receipt numbers run on");
});
await ok("a sale that fails on one line moves nothing and uses no receipt number", async () => {
  let threw = false;
  try {
    await sell(B, "till-1-0003", [
      { item_id: soap, qty: 1 },
      { item_id: milk, qty: 999 },
    ]);
  } catch {
    threw = true;
  }
  if (!threw) throw new Error("oversold");
  eq(await qtyOf(soap), 9, "soap untouched");
  eq((await one(B, "select receipt_seq from shops where id = $1", [shopB])).receipt_seq, 2, "receipt_seq");
});
await rejects("cash below the total is refused", () =>
  sell(B, "till-1-0004", [{ item_id: soap, qty: 1 }], 0, "cash", 4999));
await rejects("a discount above the subtotal is refused", () =>
  sell(B, "till-1-0005", [{ item_id: soap, qty: 1 }], 6000));
await rejects("a product with no sell price cannot be sold", async () => {
  const free = (await one(B, "insert into items (shop_id, sku, name) values ($1, 'FREE', 'No price') returning id", [shopB])).id;
  await as(B, "select adjust_stock($1, 1)", [free]);
  await sell(B, "till-1-0006", [{ item_id: free, qty: 1 }]);
});
await ok("a transfer is recorded for the exact total, after discount", async () => {
  const id = (await sell(B, "till-1-0007", [{ item_id: soap, qty: 2 }], 1000, "transfer", 0)).id;
  const s = await one(B, "select total::int, paid::int, change_due::int from sales where id = $1", [id]);
  eq(`${s.total} ${s.paid} ${s.change_due}`, "9000 9000 0", "sale");
});
await rejects("another shop cannot sell my products", () =>
  one(A, "select create_sale($1, 'x-till-0001', $2::jsonb, 0, 'cash', 1e9)", [
    shopA,
    JSON.stringify([{ item_id: soap, qty: 1 }]),
  ]));
await ok("another shop sees none of my sales", async () =>
  eq((await one(A, "select count(*)::int n from sales")).n, 0, "sales"));
await rejects("sales cannot be written directly", () => as(B, "update sales set total = 1 where id = $1", [sale1]));
await rejects("staff cannot void a sale", () => as(C, "select void_sale($1)", [sale1]));
await ok("void puts every unit back, into the lot it came from", async () => {
  const before = await lotsOf(milk);
  await as(B, "select void_sale($1)", [sale1]);
  eq(await qtyOf(milk), 16 + 3, "milk");
  eq(await qtyOf(soap), 7 + 1, "soap");
  eq((await one(B, "select status from sales where id = $1", [sale1])).status, "void", "status");
  if (before == (await lotsOf(milk))) throw new Error("lots did not change");
  await balanced();
});
await rejects("a sale cannot be voided twice", () => as(B, "select void_sale($1)", [sale1]));
await ok("erase removes sales, lines and lots too", async () => {
  await as(B, "select erase_shop_data($1)", [shopB]);
  const n = await one(
    B,
    "select (select count(*) from sales) + (select count(*) from sale_lines) + (select count(*) from lots) + (select count(*) from items) n",
  );
  eq(n.n, 0, "rows");
});

console.log("Offline sync");
// The offline checks start with no tills, as a new shop would.
await db.exec(`delete from tills where shop_id = '${shopB}'`);
// Shop B is empty again after the erase above.
const juice = (
  await one(B, "insert into items (shop_id, sku, name, kind, price) values ($1, 'JUICE', 'Juice', 'consumable', 8000) returning id", [shopB])
).id;
await as(B, "select adjust_stock($1, 1, 'in', '2099-01-01')", [juice]); // the last unit
const tillA = (await one(B, "select register_till($1, 'Front') c", [shopB])).c;
const tillB = (await one(C, "select register_till($1, 'Back') c", [shopB])).c;
const offSale = (user, cid, lines, at, till, no, method = "cash", paid = 1e9) =>
  one(
    user,
    "select create_sale($1, $2, $3::jsonb, 0, $4, $5, $6::timestamptz, $7, $8, true) id",
    [shopB, cid, JSON.stringify(lines), method, paid, at, till, no],
  );
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
await ok("tills get their own letters", async () => eq(`${tillA} ${tillB}`, "A B", "codes"));
let offA, offB;
await ok("two tills each sell the last unit offline: both kept, stock below zero, both flagged", async () => {
  offA = (await offSale(C, "offline-A-0001", [{ item_id: juice, qty: 1, price: 8000 }], ago(20), "A", 1)).id;
  offB = (await offSale(C, "offline-B-0001", [{ item_id: juice, qty: 1, price: 8000 }], ago(10), "B", 1)).id;
  eq(await qtyOf(juice), -1, "juice");
  eq(await lotsOf(juice), "", "lots");
  const f = await one(B, "select array_to_string(flags, ',') f from sales where id = $1", [offB]);
  eq(f.f, "short", "flags on the late one");
  await balanced();
});
await ok("the same offline sale sent twice is sold once", async () => {
  eq((await offSale(C, "offline-A-0001", [{ item_id: juice, qty: 1, price: 8000 }], ago(20), "A", 1)).id, offA, "id");
  eq(await qtyOf(juice), -1, "juice unchanged");
});
await ok("offline sales keep the device time and sort by it", async () => {
  const r = await as(B, "select till || '-' || till_no t from sales where shop_id = $1 order by created_at", [shopB]);
  eq(r.rows.map((x) => x.t).join(" "), "A-1 B-1", "order");
  const s = await one(B, "select created_at < synced_at - interval '5 minutes' late from sales where id = $1", [offA]);
  eq(s.late, true, "created before synced");
});
await ok("an offline sale keeps the receipt's price and is flagged when it changed", async () => {
  await as(B, "select adjust_stock($1, 10)", [juice]); // 9
  const id = (await offSale(C, "offline-A-0002", [{ item_id: juice, qty: 2, price: 7000 }], ago(5), "A", 2)).id;
  const s = await one(B, "select total::int, array_to_string(flags, ',') f from sales where id = $1", [id]);
  eq(`${s.total} ${s.f}`, "14000 price_changed", "sale");
});
await rejects("an online sale still cannot go below zero", () =>
  sell(C, "online-0000001", [{ item_id: juice, qty: 99 }]));
await ok("a device clock in the future becomes server time, flagged", async () => {
  const id = (await offSale(C, "offline-B-0002", [{ item_id: juice, qty: 1, price: 8000 }], "2099-01-01T00:00:00Z", "B", 2)).id;
  const s = await one(B, "select created_at < now() + interval '1 minute' ok, array_to_string(flags, ',') f from sales where id = $1", [id]);
  eq(`${s.ok} ${s.f}`, "true clock", "sale");
});
await rejects("the same receipt number cannot be used twice on one till", () =>
  offSale(C, "offline-B-0099", [{ item_id: juice, qty: 1, price: 8000 }], ago(1), "B", 2));
await rejects("a till that was never registered cannot sell", () =>
  offSale(C, "offline-Z-0001", [{ item_id: juice, qty: 1, price: 8000 }], ago(1), "Z", 1));
await ok("a resent stock change is applied once", async () => {
  const before = await qtyOf(juice),
    send = () => as(C, "select adjust_stock($1, 5, 'in', '2099-02-01', 'adjust-0000001', $2::timestamptz, true)", [juice, ago(3)]);
  await send();
  await send();
  eq(await qtyOf(juice), before + 5, "juice");
  await balanced();
});
await ok("an offline stock-out may go below zero; online may not", async () => {
  let threw = false;
  try {
    await as(C, "select adjust_stock($1, -999, 'damaged', null, 'adjust-0000002', null, false)", [juice]);
  } catch {
    threw = true;
  }
  eq(threw, true, "online refused");
  await as(C, "select adjust_stock($1, -999, 'damaged', null, 'adjust-0000003', null, true)", [juice]);
  if ((await qtyOf(juice)) >= 0) throw new Error("not below zero");
  await balanced();
  await as(B, "select set_stock($1, 4, 'count')", [juice]); // the recount
  eq(await qtyOf(juice), 4, "recounted");
});
await ok("receiving into negative stock fills the hole first, then the lot", async () => {
  await offSale(C, "offline-A-0003", [{ item_id: juice, qty: 6, price: 8000 }], ago(2), "A", 3); // 4 → -2
  await as(B, "select adjust_stock($1, 5, 'in', '2099-05-01')", [juice]); // -2 → 3
  eq(await lotsOf(juice), "2099-05-01:3", "only what is on the shelf is dated");
  await balanced();
});
await ok("a write-off by date, resent, removes it once", async () => {
  const send = () =>
    as(C, "select write_off_expiry($1, '2099-05-01', 2, 'expired', 'wo-00000001', $2::timestamptz)", [juice, ago(1)]);
  await send();
  await send();
  eq(await lotsOf(juice), "2099-05-01:1", "lot");
  eq(await qtyOf(juice), 1, "juice");
  await balanced();
});
await ok("an offline sale can be voided by its device id, and the void resent", async () => {
  await as(B, "select void_sale_by_client($1, 'offline-A-0003', $2::timestamptz)", [shopB, ago(1)]);
  await as(B, "select void_sale_by_client($1, 'offline-A-0003', $2::timestamptz)", [shopB, ago(1)]);
  eq(await qtyOf(juice), 7, "juice back");
  await balanced();
});
await rejects("staff cannot void by device id", () =>
  as(C, "select void_sale_by_client($1, 'offline-A-0002')", [shopB]));
await rejects("another shop cannot sell on my till", () =>
  one(A, "select create_sale($1, 'x-offline-1', $2::jsonb, 0, 'cash', 1e9, now(), 'A', 50, true)", [
    shopB,
    JSON.stringify([{ item_id: juice, qty: 1, price: 1 }]),
  ]));
await ok("another shop sees none of my tills", async () => eq((await one(A, "select count(*)::int n from tills")).n, 0, "tills"));
await rejects("queued ids cannot be read or written directly", () => as(B, "select * from applied_ops"));
await rejects("stock_move is still not callable by clients", () =>
  as(B, "select stock_move($1, -1, 'x', null, null, true)", [juice]));
await ok("erase clears queued ids but keeps the tills", async () => {
  await as(B, "select erase_shop_data($1)", [shopB]);
  eq((await db.query(`select count(*)::int n from applied_ops where shop_id = '${shopB}'`)).rows[0].n, 0, "ops");
  eq((await one(B, "select count(*)::int n from tills")).n, 2, "tills");
});

console.log("Till limit");
// Shop B has tills A and B in use, and the trial allows 2. The erase above emptied it.
const tea = (
  await one(B, "insert into items (shop_id, sku, name, price) values ($1, 'TEA', 'Tea', 8000) returning id", [shopB])
).id;
const limitSale = (till, at, offline, cid) =>
  one(B, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, $4::timestamptz, $5, null, $6) id", [
    shopB,
    cid,
    JSON.stringify([{ item_id: tea, qty: 1, price: 8000 }]),
    at,
    till,
    offline,
  ]);
await as(B, "select adjust_stock($1, 10)", [tea]);
await rejects("a third device cannot register on a 2-till plan", () => as(C, "select register_till($1, 'Extra')", [shopB]));
await rejects("a device with no till cannot sell", () => limitSale(null, null, false, "limit-none-1"));
await rejects("the owner cannot raise the limit", () => as(B, "update shops set max_tills = 50 where id = $1", [shopB]));
await rejects("staff cannot retire a till", () => as(C, "select retire_till($1, 'B')", [shopB]));
await rejects("another shop cannot retire my till", () => as(A, "select retire_till($1, 'B')", [shopB]));
await ok("a till sells before it is retired", async () => limitSale("B", null, false, "limit-b-1"));
await as(B, "select retire_till($1, 'B')", [shopB]);
await rejects("a retired till cannot sell online", () => limitSale("B", null, false, "limit-b-2"));
await ok("an offline sale made before retiring is still accepted", async () => limitSale("B", ago(5), true, "limit-b-3"));
await rejects("an offline sale made after retiring is refused", async () => {
  await db.exec(`update tills set retired_at = now() - interval '10 minutes' where shop_id = '${shopB}' and code = 'B'`);
  return limitSale("B", ago(1), true, "limit-b-4");
});
await ok("retiring frees the place, and the letter is not given out again", async () =>
  eq((await one(C, "select register_till($1, 'New phone') c", [shopB])).c, "C", "code"));
await ok("a bigger plan allows more tills", async () => {
  await db.exec(`update shops set max_tills = 4 where id = '${shopB}'`);
  eq((await one(C, "select register_till($1, 'PC') c", [shopB])).c, "D", "code");
});

console.log("Packs, expiring price, VAT");
// Shop B now sells from till C (the till-limit checks above registered it).
const sellC = (cid, lines, user = B) =>
  one(user, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, 'C') id", [shopB, cid, JSON.stringify(lines)]);
const can = (
  await one(B, "insert into items (shop_id, sku, name, unit, price, kind) values ($1, 'CAN', 'Soda', 'can', 10000, 'consumable') returning id", [shopB])
).id;
await as(B, "select adjust_stock($1, 30, 'in', '2099-01-01')", [can]);
await as(B, "select adjust_stock($1, 20, 'in', '2099-06-01')", [can]);
let carton;
await ok("the owner adds a carton of 24", async () => {
  carton = (
    await one(B, "insert into packs (shop_id, item_id, name, size, barcode, price) values ($1, $2, 'Carton', 24, 'CTN-1', 210000) returning id", [shopB, can])
  ).id;
});
await rejects("staff cannot add a pack", () =>
  as(C, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'Box', 6, 1)", [shopB, can]));
await rejects("a pack can't hold 1 or fewer", () =>
  as(B, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'One', 1, 1)", [shopB, can]));
await rejects("two packs can't share a barcode", () =>
  as(B, "insert into packs (shop_id, item_id, name, size, barcode, price) values ($1, $2, 'Tray', 6, 'CTN-1', 1)", [shopB, can]));
await ok("another shop can't see the packs", async () =>
  eq((await one(A, "select count(*) n from packs")).n, 0, "rows"));
await rejects("another shop can't add a pack to my product", () =>
  as(A, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'Box', 6, 1)", [shopA, can]));
await ok("selling a carton takes 24 cans at the carton price", async () => {
  const id = (await sellC("pack-sale-1", [{ item_id: can, qty: 1, pack_id: carton }], C)).id;
  eq(await qtyOf(can), 26, "cans left");
  const l = await one(B, "select qty, pack_qty, pack_name, line_total, unit_price from sale_lines where sale_id = $1", [id]);
  eq(`${+l.qty} ${+l.pack_qty} ${l.pack_name} ${+l.line_total}`, "24 1 Carton 210000", "line");
  eq(await lotsOf(can), "2099-01-01:6 2099-06-01:20", "oldest batch first");
});
await ok("VAT inside the price: 10% of 210,000 is 19,090.91", async () => {
  const s = await one(B, "select vat, vat_rate from sales where client_id = 'pack-sale-1'");
  eq(`${+s.vat} ${+s.vat_rate}`, "19090.91 10", "vat");
});
await rejects("staff cannot set an expiring price", () => as(C, "select set_lot_price($1, '2099-06-01', 6000)", [can]));
await rejects("another shop cannot set my price", () => as(A, "select set_lot_price($1, '2099-06-01', 6000)", [can]));
await ok("an expiring price sells that batch first, at that price", async () => {
  await as(B, "select set_lot_price($1, '2099-06-01', 6000)", [can]);
  const id = (await sellC("exp-sale-1", [{ item_id: can, qty: 2, expiry: "2099-06-01" }], C)).id;
  eq((await one(B, "select total from sales where id = $1", [id])).total, 12000, "total");
  eq(await lotsOf(can), "2099-01-01:6 2099-06-01:18", "that batch");
});
await ok("a normal line still sells at the normal price", async () => {
  const id = (await sellC("plain-sale-1", [{ item_id: can, qty: 1 }], C)).id;
  eq((await one(B, "select total from sales where id = $1", [id])).total, 10000, "total");
});
await rejects("staff cannot change the VAT rate", async () => {
  const r = await as(C, "update settings set vat_rate = 0 where shop_id = $1", [shopB]);
  if (!r.affectedRows) throw new Error("no change");
});
await ok("VAT 0: the sale carries none", async () => {
  await as(B, "update settings set vat_rate = 0 where shop_id = $1", [shopB]);
  await sellC("novat-sale-1", [{ item_id: can, qty: 1 }]);
  eq(+(await one(B, "select vat from sales where client_id = 'novat-sale-1'")).vat, 0, "vat");
});
await rejects("a pack from another product is refused", async () => {
  await sellC("bad-pack-1", [{ item_id: tea, qty: 1, pack_id: carton }]);
});
await ok("stock still equals its movements", balanced);

// 010_receive_packs.sql. Shop B: B is the owner, C is staff.
console.log("Receiving boxes");
const waitingOf = async (pack) =>
  +(await one(B, "select coalesce(sum(boxes), 0) n from pack_receipts where pack_id = $1 and size is null", [pack])).n;
let box;
await ok("staff links a box to a product, count not known yet", async () => {
  box = (
    await one(C, "insert into packs (shop_id, item_id, name, barcode) values ($1, $2, 'Box', 'BOX-1') returning id, size", [shopB, can])
  );
  eq(box.size, null, "size");
  box = box.id;
});
await rejects("staff cannot add a pack with a price", () =>
  as(C, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'Tray', 6, 5000)", [shopB, can]));
await rejects("a pack with no count can't have a price", () =>
  as(B, "insert into packs (shop_id, item_id, name, price) values ($1, $2, 'Crate', 5000)", [shopB, can]));
await rejects("the count can't be written directly", () =>
  as(B, "update packs set size = 6 where id = $1", [box]));
let before;
await ok("boxes with no count wait and add nothing to stock", async () => {
  before = await qtyOf(can);
  await as(C, "select receive_pack($1, 5, '2099-09-01', 'rcv-box-0001')", [box]);
  eq(await qtyOf(can), before, "qty");
  eq(await waitingOf(box), 5, "waiting boxes");
});
await ok("the same delivery sent twice is kept once", async () => {
  await as(C, "select receive_pack($1, 5, '2099-09-01', 'rcv-box-0001')", [box]);
  eq(await waitingOf(box), 5, "waiting boxes");
});
await rejects("a box with no count can't be sold", () =>
  sellC("box-sale-1", [{ item_id: can, qty: 1, pack_id: box }]));
await rejects("NaN boxes are refused", () => as(C, "select receive_pack($1, 'NaN', null, 'rcv-box-nan1')", [box]));
await rejects("another shop can't receive into my box", () =>
  as(A, "select receive_pack($1, 1, null, 'rcv-box-oth1')", [box]));
await rejects("another shop can't count my box", () => as(A, "select set_pack_size($1, 12)", [box]));
await ok("staff enters 12 a box: the 5 waiting boxes become 60, at their date", async () => {
  await as(C, "select set_pack_size($1, 12)", [box]);
  eq(await qtyOf(can), before + 60, "qty");
  eq(await waitingOf(box), 0, "waiting boxes");
  eq((await lotsOf(can)).includes("2099-09-01:60"), true, "lot " + (await lotsOf(can)));
  await balanced();
});
await ok("once counted, a box received adds its count at once", async () => {
  await as(C, "select receive_pack($1, 2, null, 'rcv-box-0002')", [box]);
  eq(await qtyOf(can), before + 84, "qty");
});
await ok("a carton with its own count goes in the same way (24 each)", async () => {
  await as(C, "select receive_pack($1, 1, null, 'rcv-ctn-0001')", [carton]);
  eq(await qtyOf(can), before + 108, "qty");
});
await ok("a wrong count is fixed with one visible movement (7 boxes, 12 -> 10)", async () => {
  await as(C, "select set_pack_size($1, 10, 7)", [box]);
  eq(await qtyOf(can), before + 94, "qty");
  // Out of each batch it comes from, like any stock leaving (stock_move).
  const m = await one(B, "select string_agg(distinct type, ',') t, sum(qty) q from movements where item_id = $1 and note = 'box count fixed'", [can]);
  eq(`${m.t} ${+m.q}`, "out 14", "movement");
  eq(+(await one(B, "select size from packs where id = $1", [box])).size, 10, "size");
  await balanced();
});
await rejects("a count must be more than 1", () => as(C, "select set_pack_size($1, 1)", [box]));
await ok("the owner prices the box", async () => {
  await as(B, "update packs set price = 95000 where id = $1", [box]);
});
await rejects("staff can't recount a priced box", () => as(C, "select set_pack_size($1, 12)", [box]));
await rejects("staff can't rename or reprice a priced box", () =>
  as(C, "update packs set name = 'Cheap', price = 1 where id = $1", [box]));
await rejects("staff can't delete a pack", async () => {
  const r = await as(C, "delete from packs where id = $1", [box]);
  if (!r.affectedRows) throw new Error("no change");
});
await ok("stock still equals its movements", balanced);

console.log("Customers and import");
let cust;
await ok("staff adds a customer", async () => {
  cust = (await one(C, "insert into customers (shop_id, name, phone) values ($1, 'Mr Somchai', '020 5555 1234') returning id", [shopB])).id;
});
await rejects("two customers can't share a phone", () =>
  as(B, "insert into customers (shop_id, name, phone) values ($1, 'Other', '020 5555 1234')", [shopB]));
await ok("another shop can't see my customers", async () =>
  eq((await one(A, "select count(*) n from customers")).n, 0, "rows"));
await rejects("staff cannot delete a customer", async () => {
  const r = await as(C, "delete from customers where id = $1", [cust]);
  if (!r.affectedRows) throw new Error("no change");
});
await ok("a sale can name the customer", async () => {
  await one(C, "select create_sale($1, 'cust-sale-1', $2::jsonb, 0, 'cash', 1e9, null, 'C', null, false, $3) id",
    [shopB, JSON.stringify([{ item_id: can, qty: 1 }]), cust]);
  eq((await one(B, "select customer_id from sales where client_id = 'cust-sale-1'")).customer_id, cust, "customer");
});
await ok("a customer from another shop is ignored, the sale still counts", async () => {
  const other = (await one(A, "insert into customers (shop_id, name) values ($1, 'Elsewhere') returning id", [shopA])).id;
  await one(C, "select create_sale($1, 'cust-sale-2', $2::jsonb, 0, 'cash', 1e9, null, 'C', null, false, $3) id",
    [shopB, JSON.stringify([{ item_id: can, qty: 1 }]), other]);
  eq((await one(B, "select customer_id from sales where client_id = 'cust-sale-2'")).customer_id, null, "customer");
});
await ok("the 10-argument create_sale still works", async () => {
  await sellC("old-client-1", [{ item_id: can, qty: 1 }]);
});
await rejects("create_sale_core can't be called directly", () =>
  as(B, "select create_sale_core($1, 'core-1', $2::jsonb, 0, 'cash', 1e9, null, 'C', null, false)",
    [shopB, JSON.stringify([{ item_id: can, qty: 1 }])]));
await ok("customer totals count the sales", async () => {
  const r = await one(B, "select visits, total from customer_totals($1) where customer_id = $2", [shopB, cust]);
  eq(`${r.visits} ${+r.total}`, "1 10000", "totals");
});
await ok("another shop gets no totals", async () =>
  eq((await as(A, "select * from customer_totals($1)", [shopB])).rows.length, 0, "rows"));

const past = [
  { ref: "R-1001", at: "2026-01-05T10:00:00+07:00", method: "cash", customer: { name: "Mr Somchai", phone: "020 5555 1234" },
    lines: [{ sku: "can", qty: 3, price: 9000 }, { name: "Old product", qty: 1, price: 5000 }] },
  { ref: "R-1002", at: "2026-01-06T11:00:00+07:00", method: "transfer", discount: 1000, customer: { name: "New Lady" },
    lines: [{ sku: "CAN", qty: 1, price: 10000 }] },
];
const stockBefore = await qtyOf(can);
await ok("the owner imports past sales", async () => {
  const r = (await one(B, "select import_sales($1, $2::jsonb) r", [shopB, JSON.stringify(past)])).r;
  eq(`${r.added} ${r.skipped}`, "2 0", "added");
  const s = await one(B, "select total, method, till, flags, customer_id, created_at from sales where client_id = 'import:R-1001'");
  eq(`${+s.total} ${s.method} ${s.till} ${s.flags}`, "32000 cash IMP imported", "sale");
  eq(s.customer_id, cust, "matched by phone");
  const l = await as(B, "select item_id, sku, name from sale_lines where sale_id = (select id from sales where client_id = 'import:R-1001') order by name");
  eq(l.rows.map((x) => `${x.item_id ? "item" : "none"}:${x.sku}:${x.name}`).join(" "), "none:-:Old product item:CAN:Soda", "lines");
  eq(+(await one(B, "select total from sales where client_id = 'import:R-1002'")).total, 9000, "discounted");
});
await ok("importing past sales moves no stock", async () => eq(await qtyOf(can), stockBefore, "stock"));
await ok("importing the same file again adds nothing", async () => {
  const r = (await one(B, "select import_sales($1, $2::jsonb) r", [shopB, JSON.stringify(past)])).r;
  eq(`${r.added} ${r.skipped}`, "0 2", "added");
  eq((await one(B, "select count(*) n from customers where shop_id = $1", [shopB])).n, 2, "customers");
});
await rejects("staff cannot import sales", () =>
  as(C, "select import_sales($1, $2::jsonb)", [shopB, JSON.stringify([{ ...past[0], ref: "S-1" }])]));
await rejects("another shop cannot import into mine", () =>
  as(A, "select import_sales($1, $2::jsonb)", [shopB, JSON.stringify([{ ...past[0], ref: "S-2" }])]));
await rejects("a sale dated in the future is refused", () =>
  as(B, "select import_sales($1, $2::jsonb)", [shopB, JSON.stringify([{ ...past[0], ref: "F-1", at: "2099-01-01" }])]));
await rejects("a bad file imports nothing at all", async () => {
  await as(B, "select import_sales($1, $2::jsonb)", [shopB, JSON.stringify([{ ...past[0], ref: "G-1" }, { ...past[0], ref: "G-2", lines: [{ sku: "CAN", qty: -1, price: 1 }] }])]);
});
await ok("...and the good half of it was rolled back", async () =>
  eq((await one(B, "select count(*) n from sales where client_id = 'import:G-1'")).n, 0, "rows"));
await ok("voiding an imported sale moves no stock", async () => {
  const before = await qtyOf(can);
  await as(B, "select void_sale_by_client($1, 'import:R-1002', null)", [shopB]);
  eq(await qtyOf(can), before, "stock");
});
await ok("the owner deletes a customer; their sales stay", async () => {
  await as(B, "delete from customers where id = $1", [cust]);
  eq((await one(B, "select count(*) n from sales where client_id in ('cust-sale-1', 'import:R-1001')")).n, 2, "sales");
});
await ok("stock still equals its movements", balanced);

console.log("Staff invites");
// D is a new cashier with no shop. A owns shop A; C is staff in shop B.
const D = "00000000-0000-0000-0000-00000000000d";
await db.exec(`insert into auth.users values ('${D}', 'cashier@example.com')`);
let code;
await ok("the owner makes an 8-character code", async () => {
  code = (await one(A, "select create_invite($1) c", [shopA])).c;
  if (!/^[A-HJKMNP-Z2-9]{8}$/.test(code)) throw new Error("bad code " + code);
});
await rejects("staff cannot make a code", () => as(C, "select create_invite($1)", [shopB]));
await rejects("another shop cannot make a code for my shop", () => as(B, "select create_invite($1)", [shopA]));
await rejects("the invites table can't be read directly", () => as(A, "select * from invites"));
await rejects("a wrong code joins nothing", () => as(D, "select join_shop('ABCD-EFGH')"));
await ok("the cashier joins as staff (dash and small letters forgiven)", async () => {
  const typed = (code.slice(0, 4) + "-" + code.slice(4)).toLowerCase();
  eq((await one(D, "select join_shop($1) s", [typed])).s, shopA, "shop");
  eq((await one(D, "select role from members where shop_id = $1 and user_id = $2", [shopA, D])).role, "staff", "role");
  eq((await one(D, "select count(*) n from items")).n, 1, "sees the shop's products");
});
await rejects("a code works only once", async () => {
  await db.exec(`insert into auth.users values ('00000000-0000-0000-0000-0000000000e1')`);
  return as("00000000-0000-0000-0000-0000000002a1", "select join_shop($1)", [code]);
});
await rejects("the new staff member cannot delete products", async () => {
  const r = await as(D, "delete from items where shop_id = $1", [shopA]);
  if (!r.affectedRows) throw new Error("nothing deleted");
});
await rejects("an expired code is refused", async () => {
  const c2 = (await one(A, "select create_invite($1) c", [shopA])).c;
  await db.exec(`update invites set expires_at = now() - interval '1 minute' where code = '${c2}'`);
  return as("00000000-0000-0000-0000-0000000002a1", "select join_shop($1)", [c2]);
});
await ok("the owner sees staff with emails and the open codes", async () => {
  const c3 = (await one(A, "select create_invite($1) c", [shopA])).c;
  const p = (await one(A, "select shop_people($1) p", [shopA])).p;
  eq(p.members.length, 2, "members");
  eq(p.members.find((m) => m.role == "staff").email, "cashier@example.com", "email");
  eq(p.invites.map((i) => i.code).join(), c3, "only the open code");
  await as(A, "select cancel_invite($1, $2)", [shopA, c3]);
  eq((await one(A, "select shop_people($1) p", [shopA])).p.invites.length, 0, "cancelled");
});
await rejects("staff cannot see the staff list", () => as(D, "select shop_people($1)", [shopA]));
await rejects("at most 10 open codes", async () => {
  for (let i = 0; i < 11; i++) await as(A, "select create_invite($1)", [shopA]);
});
await rejects("the owner cannot be removed", () => as(A, "select remove_member($1, $2)", [shopA, A]));
await rejects("staff cannot remove staff", () => as(D, "select remove_member($1, $2)", [shopA, D]));
await ok("the owner removes a cashier, who then sees nothing", async () => {
  await as(A, "select remove_member($1, $2)", [shopA, D]);
  eq((await one(D, "select count(*) n from items")).n, 0, "rows");
});

// 008_hardening.sql. Shop B again: B is the owner, C is staff.
console.log("Hardening");
const gin = (
  await one(B, "insert into items (shop_id, sku, name, price, cost) values ($1, 'GIN', 'Gin', 500000, 400000) returning id", [shopB])
).id;
await as(B, "select adjust_stock($1, 10)", [gin]);
await rejects("staff cannot change a price", () => as(C, "update items set price = 1 where id = $1", [gin]));
await rejects("staff cannot change a wholesale price", () =>
  as(C, "update items set price_wholesale = 1, wholesale_min_qty = 1 where id = $1", [gin]));
await rejects("staff cannot change a cost", () => as(C, "update items set cost = 0 where id = $1", [gin]));
await ok("staff can still rename a product and set its unit", async () =>
  eq((await one(C, "update items set name = 'Gin 70cl', unit = 'bottle' where id = $1 returning name", [gin])).name, "Gin 70cl", "name"));
await ok("staff can still add a product with a price", async () =>
  eq((await one(C, "insert into items (shop_id, sku, name, price) values ($1, 'TONIC', 'Tonic', 9000) returning price", [shopB])).price, 9000, "price"));
await ok("the owner changes a price", async () =>
  eq((await one(B, "update items set price = 450000 where id = $1 returning price", [gin])).price, 450000, "price"));
await rejects("stock cannot become NaN", () => as(C, "select adjust_stock($1, 'NaN'::numeric)", [gin]));
await rejects("stock cannot become Infinity", () => as(C, "select adjust_stock($1, 'Infinity'::numeric)", [gin]));
await rejects("a sale line cannot be NaN units", () =>
  as(C, "select create_sale($1, 'nan-sale-1', $2::jsonb, 0, 'transfer', 0, null, 'A', 900)",
    [shopB, JSON.stringify([{ item_id: gin, qty: "NaN" }])]));
await rejects("an offline sale cannot carry an Infinity price", () =>
  as(C, "select create_sale($1, 'inf-sale-1', $2::jsonb, 0, 'transfer', 0, now(), 'A', 901, true)",
    [shopB, JSON.stringify([{ item_id: gin, qty: 1, price: "Infinity" }])]));
await rejects("the owner cannot set an Infinity price either", () =>
  as(B, "update items set price = 'Infinity' where id = $1", [gin]));
await ok("the gin's stock is untouched by all of that", async () => eq(await qtyOf(gin), 10, "qty"));

// 009_pay_qr.sql. Shop B: B is the owner, C is staff.
console.log("QR payment");
await ok("the owner saves the shop's bank QR; the amount is on by default", async () => {
  const r = await one(B, "update settings set pay_qr = '000201SHOPQR' where shop_id = $1 returning pay_qr, pay_qr_amount", [shopB]);
  eq(`${r.pay_qr} ${r.pay_qr_amount}`, "000201SHOPQR true", "settings");
});
await ok("a cashier's till can read it", async () =>
  eq((await one(C, "select pay_qr from settings where shop_id = $1", [shopB])).pay_qr, "000201SHOPQR", "qr"));
await ok("a cashier cannot swap in their own QR (0 rows)", async () => {
  const r = await as(C, "update settings set pay_qr = 'CASHIER-OWN-ACCOUNT' where shop_id = $1 returning 1", [shopB]);
  eq(r.rows.length, 0, "rows");
  eq((await one(B, "select pay_qr from settings where shop_id = $1", [shopB])).pay_qr, "000201SHOPQR", "unchanged");
});
await rejects("another shop cannot read or change it", async () => {
  const r = await as(A, "update settings set pay_qr = 'X' where shop_id = $1 returning 1", [shopB]);
  if (!r.rows.length) throw new Error("no rows");
});
await rejects("an empty or oversized QR is refused", () =>
  as(B, "update settings set pay_qr = repeat('x', 513) where shop_id = $1", [shopB]));
await ok("the owner turns the amount off and removes the QR", async () => {
  await as(B, "update settings set pay_qr_amount = false, pay_qr = null where shop_id = $1", [shopB]);
  const r = await one(B, "select pay_qr, pay_qr_amount from settings where shop_id = $1", [shopB]);
  eq(`${r.pay_qr} ${r.pay_qr_amount}`, "null false", "settings");
});

console.log("Billing");
await rejects("owner cannot extend own plan", () =>
  as(A, "update shops set plan_until = now() + interval '10 years' where id = $1", [shopA]));
await db.exec(`update shops set plan_until = now() - interval '1 day' where id = '${shopA}'`);
await ok("expired shop is still readable", async () =>
  eq((await as(A, "select count(*) n from items")).rows[0].n, 1, "rows"));
await rejects("expired shop cannot add items", () =>
  as(A, "insert into items (shop_id, sku, name) values ($1, 'N', 'N')", [shopA]));
await rejects("expired shop cannot adjust stock", () => as(A, "select adjust_stock($1, 1)", [item]));

console.log("Subscription payments");
// 011_billing.sql. Z is a Rapide admin. Shop A has just expired; B owns shop B, C is staff there.
const Z = "00000000-0000-0000-0000-0000000000ad";
await db.exec(`insert into auth.users values ('${Z}', 'admin@rapide.test'); insert into platform_admins (user_id) values ('${Z}')`);
// Read as the database itself: an admin sees shops only through admin_payments().
const raw = async (sql, params) => (await db.query(sql, params)).rows[0];
const days = async (shop) =>
  Math.round(+(await raw("select extract(epoch from plan_until - now()) / 86400 d from shops where id = $1", [shop])).d);
let payA;
await ok("every signed-in user sees the plans and prices", async () => {
  const r = (await as(C, "select code, price_kip, max_tills from plans order by sort")).rows;
  eq(r.map((p) => `${p.code}:${p.price_kip}:${p.max_tills}`).join(), "small:150000:1,mini:250000:4", "plans");
});
await ok("the owner of an expired shop can ask to pay; the server sets amount and reference", async () => {
  payA = await one(A, "select * from request_payment($1, 'mini', 3)", [shopA]);
  eq(`${payA.status} ${payA.amount_kip} ${payA.months}`, "pending 750000 3", "payment");
  if (!/^RP-[0-9A-Z]{8}$/.test(payA.reference)) throw new Error("bad reference " + payA.reference);
});
await rejects("staff cannot start a payment", () => as(C, "select request_payment($1, 'small', 1)", [shopB]));
await rejects("an owner cannot pay for another shop", () => as(B, "select request_payment($1, 'small', 1)", [shopA]));
await rejects("an unknown plan is refused", () => as(A, "select request_payment($1, 'free', 1)", [shopA]));
await rejects("more than 12 months is refused", () => as(A, "select request_payment($1, 'small', 13)", [shopA]));
await rejects("a payment can't be written directly", () =>
  as(A, "insert into payments (shop_id, plan, months, amount_kip, reference) values ($1, 'mini', 1, 1, 'RP-00000000')", [shopA]));
await rejects("an owner can't mark their own payment approved", () =>
  as(A, "update payments set status = 'approved' where id = $1", [payA.id]).then((r) => {
    if (!(r.affectedRows > 0)) throw new Error("no rows");
  }));
await ok("another shop doesn't see the payment; the admin does", async () => {
  eq((await one(B, "select count(*) n from payments")).n, 0, "other shop");
  eq((await one(Z, "select count(*) n from payments")).n, 1, "admin");
});
await ok("asking again replaces the waiting payment, so only one waits", async () => {
  const again = await one(A, "select * from request_payment($1, 'mini', 1)", [shopA]);
  const r = await as(Z, "select status from payments where shop_id = $1 order by created_at", [shopA]);
  eq(r.rows.map((x) => x.status).join(), "cancelled,pending", "statuses");
  payA = again;
});
await ok("'I've paid' marks it for the admin", async () => {
  eq(!!(await one(A, "select claimed_at from claim_payment($1)", [payA.id])).claimed_at, true, "claimed");
});
await rejects("a screenshot path from another shop or payment is refused", () =>
  as(A, "select claim_payment($1, $2)", [payA.id, `${shopB}/${payA.id}.jpg`]));
await ok("the screenshot of the transfer is kept with the payment", async () => {
  const path = `${shopA}/${payA.id}.jpg`;
  eq((await one(A, "select proof_path from claim_payment($1, $2)", [payA.id, path])).proof_path, path, "own row");
  eq((await one(Z, "select proof_path from admin_payments() where id = $1", [payA.id])).proof_path, path, "admin sees it");
});
await rejects("a non-admin cannot approve, even the shop's owner", () => as(A, "select approve_payment($1)", [payA.id]));
await rejects("a non-admin cannot list every payment", () => as(B, "select * from admin_payments()"));
await ok("the admin's list shows the shop, owner and amount, waiting ones first", async () => {
  const r = await one(Z, "select shop_name, plan, amount_kip, status from admin_payments() limit 1");
  eq(`${r.shop_name} ${r.plan} ${r.amount_kip} ${r.status}`, "Shop A mini 250000 pending", "row");
});
await ok("approving reopens an expired shop for a month from today, with the plan's tills", async () => {
  await as(Z, "select approve_payment($1, 'BCEL 18/11')", [payA.id]);
  const s = await raw("select plan, max_tills from shops where id = $1", [shopA]);
  eq(`${s.plan} ${s.max_tills}`, "paid 4", "shop");
  const d = await days(shopA);
  if (d < 28 || d > 31) throw new Error("expected about a month, got " + d + " days");
  eq(
    (await as(A, "insert into items (shop_id, sku, name) values ($1, 'PAID-1', 'Paid') returning 1", [shopA])).rows.length,
    1,
    "can write again",
  );
});
await rejects("a payment can't be approved twice", () => as(Z, "select approve_payment($1)", [payA.id]));
await ok("paying early adds the months after the current plan ends, so no days are lost", async () => {
  const before = await days(shopB); // shop B is still on its trial
  const p = await one(B, "select id from request_payment($1, 'small', 2)", [shopB]);
  await as(Z, "select approve_payment($1)", [p.id]);
  const gained = (await days(shopB)) - before;
  if (gained < 58 || gained > 62) throw new Error("expected about two months added, got " + gained + " days");
  eq((await raw("select max_tills m from shops where id = $1", [shopB])).m, 1, "small plan tills");
});
await ok("a rejected payment changes nothing", async () => {
  const before = await days(shopB);
  const p = await one(B, "select id from request_payment($1, 'mini', 1)", [shopB]);
  await as(Z, "select reject_payment($1, 'no money arrived')", [p.id]);
  eq(await days(shopB), before, "days");
  eq((await one(Z, "select status, note from payments where id = $1", [p.id])).note, "no money arrived", "note");
});
await ok("the owner can cancel a waiting payment", async () => {
  const p = await one(B, "select id from request_payment($1, 'mini', 1)", [shopB]);
  await as(B, "select cancel_payment($1)", [p.id]);
  eq((await one(B, "select status from payments where id = $1", [p.id])).status, "cancelled", "status");
});
await rejects("only an admin sets Rapide's bank QR", () => as(B, "select set_billing_qr('000201')"));
await ok("the admin sets Rapide's bank QR and every user can read it", async () => {
  await as(Z, "select set_billing_qr('000201010211')");
  eq((await one(C, "select pay_qr from billing")).pay_qr, "000201010211", "qr");
});

console.log("Batch numbers on sales");
await ok("a sale's stock records which batch it left from, even one it empties; a void puts it back (017)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind, price) values ($1, 'COKE-R', 'Coke', 'consumable', 10) returning id", [shopA])).rows[0].id;
  try {
  await as(A, "select adjust_stock($1, 2, 't', $2)", [it, "2099-01-01"]);
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2099-01-01", "L100"]);
  await as(A, "select adjust_stock($1, 3, 't', $2)", [it, "2099-06-01"]);
  await as(A, "select set_lot_batch($1, $2, $3)", [it, "2099-06-01", "L200"]);
  await as(A, "select write_off_expiry($1, $2, 1, 'damaged', 'wo-017-batch')", [it, "2099-06-01"]);
  eq((await as(A, "select batch from movements where item_id = $1 and note = 'damaged'", [it])).rows[0].batch, "L200", "write-off keeps the number");
  const till = (await as(A, "select register_till($1, 'Batch test') c", [shopA])).rows[0].c;
  const sale = (await as(A, "select create_sale($1, 'c-017-batch', $2::jsonb, 0, 'cash', 1e9, null, $3) id", [shopA, JSON.stringify([{ item_id: it, qty: 4 }]), till])).rows[0].id;
  const out = (await as(A, "select expiry::text as d, batch from movements where sale_id = $1 and type = 'out' order by expiry", [sale])).rows;
  eq(out.map((r) => r.d + "=" + r.batch).join(","), "2099-01-01=L100,2099-06-01=L200", "batch of an emptied lot kept");
  eq((await as(A, "select count(*)::int as n from lots where item_id = $1", [it])).rows[0].n, 0, "both batches sold out");
  await as(A, "select void_sale_by_client($1, 'c-017-batch')", [shopA]);
  const back = (await as(A, "select expiry::text as d, batch from lots where item_id = $1 order by expiry", [it])).rows;
  eq(back.map((r) => r.d + "=" + r.batch).join(","), "2099-01-01=L100,2099-06-01=L200", "void puts the numbers back");
  } finally {
    await as(A, "delete from items where id = $1", [it]);
  }
});
await ok("no-date deliveries each become a batch with its own qty; sold oldest first; a void puts them back (019)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind, price) values ($1, 'TIGER-W', 'Tigerhead water', 'durable', 5) returning id", [shopA])).rows[0].id;
  try {
    const nd = async () =>
      (await as(A, "select batch || '=' || qty::int as b from lots where item_id = $1 and expiry is null order by created_at, id", [it])).rows.map((r) => r.b).join(",");
    await as(A, "select adjust_stock($1, 2, 'old stock')", [it]); // no date, no number: free stock
    await as(A, "select adjust_stock($1, 4, 'scan')", [it]);
    await as(A, "select set_lot_batch($1, null, 'TH-01')", [it]);
    await as(A, "select adjust_stock($1, 6, 'scan')", [it]);
    await as(A, "select set_lot_batch($1, null, 'TH-02')", [it]);
    eq(await nd(), "TH-01=4,TH-02=6", "two batches, each its own qty");
    await as(A, "select set_lot_batch($1, null, 'TH-02B')", [it]);
    eq(await nd(), "TH-01=4,TH-02, TH-02B=6", "a second number for the same delivery joins its batch");
    const till = (await as(A, "select register_till($1, 'Water test') c", [shopA])).rows[0].c;
    const sale = (await as(A, "select create_sale($1, 'c-019-water', $2::jsonb, 0, 'cash', 1e9, null, $3) id", [shopA, JSON.stringify([{ item_id: it, qty: 7 }]), till])).rows[0].id;
    const out = (await as(A, "select coalesce(batch, '-') || '=' || qty::int as b from movements where sale_id = $1 and type = 'out' order by batch nulls first", [sale])).rows.map((r) => r.b).join(",");
    eq(out, "-=2,TH-01=4,TH-02, TH-02B=1", "free stock first, then the oldest batch");
    eq(await nd(), "TH-02, TH-02B=5", "TH-01 sold out");
    await as(A, "select void_sale_by_client($1, 'c-019-water')", [shopA]);
    eq((await as(A, "select string_agg(batch || '=' || qty::int, ',' order by batch, qty) b from lots where item_id = $1 and expiry is null", [it])).rows[0].b, "TH-01=4,TH-02, TH-02B=6", "void: batches back as they left, into the batch still there (020)");
    eq(+(await as(A, "select qty from items where id = $1", [it])).rows[0].qty, 12, "stock back");
    const lot = (await as(A, "select id from lots where item_id = $1 and batch = 'TH-01'", [it])).rows[0].id;
    await as(A, "select set_undated_lot_batch($1, 'TH-01X')", [lot]);
    eq((await as(A, "select batch from lots where id = $1", [lot])).rows[0].batch, "TH-01X", "number corrected");
    await as(A, "select change_lot_expiry($1, $2)", [lot, "2030-01-01"]);
    eq((await as(A, "select expiry::text as d, batch from lots where id = $1", [lot])).rows.map((r) => r.d + "=" + r.batch).join(), "2030-01-01=TH-01X", "a no-date batch gets a date");
  } finally {
    await as(A, "delete from items where id = $1", [it]);
  }
});
await rejects("another shop cannot change a no-date batch's number (019)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'TIGER-X', 'Water', 'durable') returning id", [shopA])).rows[0].id;
  try {
    await as(A, "select adjust_stock($1, 3, 'scan')", [it]);
    await as(A, "select set_lot_batch($1, null, 'Z1')", [it]);
    const lot = (await as(A, "select id from lots where item_id = $1", [it])).rows[0].id;
    await as(B, "select set_undated_lot_batch($1, 'HACK')", [lot]);
  } finally {
    await as(A, "delete from items where id = $1", [it]);
  }
});

await ok("scanning one batch no. again and again keeps one batch; a resend adds nothing (020)", async () => {
  const it = (await as(A, "insert into items (shop_id, sku, name, kind) values ($1, 'TIGER-020', 'Water', 'durable') returning id", [shopA])).rows[0].id;
  try {
    const nd = async () =>
      (await as(A, "select batch || '=' || qty::int as b from lots where item_id = $1 and expiry is null order by created_at, id", [it])).rows.map((r) => r.b).join(",");
    for (let i = 0; i < 3; i++) {
      await as(A, "select adjust_stock($1, 1, 'scan')", [it]);
      await as(A, "select set_lot_batch($1, null, 'TH123')", [it]);
    }
    eq(await nd(), "TH123=3", "three scans, one batch");
    await as(A, "select set_lot_batch($1, null, 'th123')", [it]);
    eq(await nd(), "TH123=3", "the same call sent twice adds nothing");
    await as(A, "select adjust_stock($1, 2, 'scan')", [it]);
    await as(A, "select set_lot_batch($1, null, 'TH999')", [it]);
    eq(await nd(), "TH123=3,TH999=2", "another number is its own batch");
    eq((await as(A, "select count(*)::int n from movements where item_id = $1 and type = 'in' and batch = 'TH123'", [it])).rows[0].n, 3, "each delivery carries its number");
  } finally {
    await as(A, "delete from items where id = $1", [it]);
  }
});

console.log("Cashier role (021)");
// Shop K of its own (shop B is read-only by now): owner O, manager M, cashier F.
const O = "00000000-0000-0000-0000-0000000000a1",
  M = "00000000-0000-0000-0000-0000000000a2",
  F = "00000000-0000-0000-0000-0000000000a3";
await db.exec(`insert into auth.users values ('${O}', 'owner-k@example.com'), ('${M}', 'manager-k@example.com'), ('${F}', 'till-k@example.com')`);
const shopK = (await one(O, "select create_shop('Shop K') id")).id;
const kQty = async (id) => +(await one(O, "select qty from items where id = $1", [id])).qty;
const kMilk = (await one(O, "insert into items (shop_id, sku, name, kind, price) values ($1, 'K-MILK', 'Milk', 'consumable', 10000) returning id", [shopK])).id;
const kSoap = (await one(O, "insert into items (shop_id, sku, name, price) values ($1, 'K-SOAP', 'Soap', 5000) returning id", [shopK])).id;
const kBox = (await one(O, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Box', 6, 'K-BOX') returning id", [shopK, kSoap])).id;
await as(O, "select adjust_stock($1, 20, 'in', '2099-07-01')", [kMilk]);
await as(O, "select adjust_stock($1, 10)", [kSoap]);
const kTill = (await one(O, "select register_till($1, 'K counter') c", [shopK])).c;
await ok("codes for a manager and a cashier give those roles", async () => {
  const cm = (await one(O, "select create_invite($1) c", [shopK])).c,
    cc = (await one(O, "select create_invite($1, 'cashier') c", [shopK])).c;
  eq((await one(O, "select shop_people($1) p", [shopK])).p.invites.find((i) => i.code == cc).role, "cashier", "invite role");
  await as(M, "select join_shop($1)", [cm]);
  await as(F, "select join_shop($1)", [cc]);
  eq((await one(O, "select string_agg(role, ',' order by role) r from members where shop_id = $1", [shopK])).r, "cashier,owner,staff", "roles");
});
await rejects("a code can't be made for the owner role", () => as(O, "select create_invite($1, 'owner')", [shopK]));
await ok("the cashier sells, and stock goes down", async () => {
  const m = await kQty(kMilk),
    s = await kQty(kSoap);
  const { id } = await one(F, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, $4) id", [
    shopK,
    "till-cashier-0001",
    JSON.stringify([{ item_id: kMilk, qty: 2 }, { item_id: kSoap, qty: 1 }]),
    kTill,
  ]);
  eq(await kQty(kMilk), m - 2, "milk");
  eq(await kQty(kSoap), s - 1, "soap");
  // The sale keeps who made it: the Sales report and Home show the cashier.
  eq((await one(F, "select cashier from sales where id = $1", [id])).cashier, F, "cashier saved");
});
await ok("the cashier adds a customer", () =>
  as(F, "insert into customers (shop_id, name, phone) values ($1, 'Walk-in Noy', '020 1111 2222')", [shopK]));
await ok("the cashier sees products and stock", async () =>
  eq((await one(F, "select count(*)::int n from items where shop_id = $1", [shopK])).n, 2, "items"));
const kLot = async () => (await one(O, "select id from lots where item_id = $1 and expiry is not null order by expiry limit 1", [kMilk])).id;
for (const [name, fn] of [
  ["add stock", () => as(F, "select adjust_stock($1, 5)", [kSoap])],
  ["take stock out", () => as(F, "select adjust_stock($1, -1)", [kSoap])],
  ["count stock", () => as(F, "select set_stock($1, 99)", [kSoap])],
  ["write a batch off", async () => as(F, "select write_off_lot($1)", [await kLot()])],
  ["change a batch's date", async () => as(F, "select change_lot_expiry($1, $2)", [await kLot(), "2099-12-31"])],
  ["set a batch no.", () => as(F, "select set_lot_batch($1, $2, $3)", [kMilk, "2099-07-01", "X1"])],
  ["receive boxes", () => as(F, "select receive_pack($1, 1, '2099-09-01', 'rcv-cashier-01')", [kBox])],
  ["add a product", () => as(F, "insert into items (shop_id, sku, name) values ($1, 'NEW', 'New')", [shopK])],
  ["rename a product", async () => {
    const r = await as(F, "update items set name = 'Renamed' where id = $1", [kSoap]);
    if (!r.affectedRows) throw new Error("nothing changed");
  }],
  ["delete a product", async () => {
    const r = await as(F, "delete from items where id = $1", [kSoap]);
    if (!r.affectedRows) throw new Error("nothing deleted");
  }],
  ["make an order", () => as(F, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'out', 1)", [shopK, kSoap])],
  ["ship an order", async () => {
    const o = (await one(O, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'out', 1) returning id", [shopK, kSoap])).id;
    try {
      await as(F, "select complete_order($1)", [o]);
    } finally {
      await as(O, "delete from orders where id = $1", [o]);
    }
  }],
  ["add a pack", () => as(F, "insert into packs (shop_id, item_id, name, barcode) values ($1, $2, 'Six', 'K-SIX')", [shopK, kSoap])],
  ["change a selling price", async () => {
    const r = await as(F, "update items set price = 1 where id = $1", [kSoap]);
    if (!r.affectedRows) throw new Error("nothing changed");
  }],
  ["change a cost price", async () => {
    const r = await as(F, "update items set cost = 1 where id = $1", [kSoap]);
    if (!r.affectedRows) throw new Error("nothing changed");
  }],
  ["change a box price", async () => {
    const r = await as(F, "update packs set price = 1 where id = $1", [kBox]);
    if (!r.affectedRows) throw new Error("nothing changed");
  }],
  ["set an expiring price on a batch", async () => as(F, "select set_lot_price($1, 1)", [await kLot()])],
  ["set a quantity directly", async () => {
    const r = await as(F, "update items set qty = 999 where id = $1", [kSoap]);
    if (!r.affectedRows) throw new Error("nothing changed");
  }],
])
  await rejects("the cashier cannot " + name, fn);
await ok("the manager still adds stock and receives boxes", async () => {
  const s = await kQty(kSoap);
  await as(M, "select adjust_stock($1, 2)", [kSoap]);
  await as(M, "select receive_pack($1, 1, null, 'rcv-manager-01')", [kBox]);
  eq(await kQty(kSoap), s + 8, "qty");
});
await rejects("a manager cannot change roles", () => as(M, "select set_member_role($1, $2, 'staff')", [shopK, F]));
await rejects("the owner's role can't be changed", () => as(O, "select set_member_role($1, $2, 'cashier')", [shopK, O]));
await ok("the owner makes the cashier a manager and back", async () => {
  await as(O, "select set_member_role($1, $2, 'staff')", [shopK, F]);
  await as(F, "select adjust_stock($1, 1)", [kSoap]);
  await as(O, "select set_member_role($1, $2, 'cashier')", [shopK, F]);
  let threw = false;
  await as(F, "select adjust_stock($1, 1)", [kSoap]).catch(() => (threw = true));
  eq(threw, true, "cashier again");
});
await ok("the owner can remove a cashier", async () => {
  await as(O, "select remove_member($1, $2)", [shopK, F]);
  eq((await one(F, "select count(*)::int n from items where shop_id = $1", [shopK])).n, 0, "sees nothing now");
});
await ok("Shop K's stock still equals its movements", async () => {
  const bad = await as(O, `select i.sku from items i where i.shop_id = $1 and i.qty <> coalesce((select sum(case when m.type = 'in' then m.qty else -m.qty end) from movements m where m.item_id = i.id), 0)`, [shopK]);
  eq(bad.rows.map((r) => r.sku).join(), "", "out of step");
});

console.log("Only what changed (022)");
const changes = async (user, since) => (await one(user, "select sync_changes($1, $2) c", [shopK, since])).c;
await rejects("another shop's owner can't read the changes", () => as(B, "select sync_changes($1, now())", [shopK]));
await ok("with no 'since' only the server clock comes back", async () => {
  const c = await changes(O, null);
  eq(Object.keys(c).join(), "now", "keys");
});
let cur;
await ok("a sale since the cursor brings its rows and the changed stock", async () => {
  cur = (await changes(O, null)).now;
  await db.exec("select pg_sleep(0)");
  await one(O, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, $4) id", [
    shopK, "till-delta-0001", JSON.stringify([{ item_id: kSoap, qty: 1 }]), kTill,
  ]);
  const c = await changes(O, cur);
  eq(c.sales.some((s) => s.client_id == "till-delta-0001"), true, "the sale");
  eq(c.sale_lines.length >= 1, true, "its line");
  eq(c.movements.some((m) => m.item_id == kSoap && m.type == "out"), true, "its movement");
  eq(c.items.find((i) => i.id == kSoap)?.qty, await kQty(kSoap), "the product's new stock");
});
await ok("a deleted row is reported, so devices drop it", async () => {
  const p = (await one(O, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Tmp', 3, 'K-TMP') returning id", [shopK, kSoap])).id;
  await as(O, "delete from packs where id = $1", [p]);
  const c = await changes(O, cur);
  eq(c.deleted.some((d) => d.t == "packs" && d.id == p), true, "tombstone");
});
await ok("a manager gets the changes too", async () => {
  const c = await changes(M, cur);
  eq(Array.isArray(c.items), true, "items");
});
await ok("an old cursor still gets only rows changed after it", async () => {
  const c = await changes(O, new Date(Date.now() + 3600e3).toISOString());
  eq(c.items.length + c.sales.length + c.movements.length, 0, "nothing newer than an hour ahead");
});
await ok("too much at once tells the device to download the whole shop", async () => {
  await db.exec(`update shops set max_items = 10000 where id = '${shopK}'`); // past the trial limit (023)
  await as(O, "insert into items (shop_id, sku, name) select $1, 'BULK-' || g, 'Bulk' from generate_series(1, 5001) g", [shopK]);
  try {
    eq((await changes(O, cur)).too_many, true, "too_many");
  } finally {
    await as(O, "delete from items where shop_id = $1 and sku like 'BULK-%'", [shopK]);
    await db.exec(`update shops set max_items = 2000 where id = '${shopK}'`);
  }
});
await ok("every synced table stamps updated_at on change", async () => {
  const before = (await one(O, "select updated_at from customers where shop_id = $1 limit 1", [shopK])).updated_at;
  await db.exec("select pg_sleep(0.01)");
  await as(O, "update customers set note = 'x' where shop_id = $1", [shopK]);
  const after = (await one(O, "select updated_at from customers where shop_id = $1 limit 1", [shopK])).updated_at;
  eq(new Date(after) > new Date(before), true, "newer");
});

console.log("Plan limits (023)");
await ok("plans and new shops carry the limits", async () => {
  eq((await one(O, "select max_items, max_staff, max_photos from plans where code = 'mini'")).max_items, 10000, "Minimart products");
  const k = await one(O, "select max_items, max_staff, max_photos from shops where id = $1", [shopK]);
  eq([k.max_items, k.max_staff, k.max_photos].join(), "2000,3,500", "trial defaults");
});
const kItems = async () => (await one(O, "select count(*)::int n from items where shop_id = $1", [shopK])).n;
await ok("adding products stops at the limit, selling does not", async () => {
  const n = await kItems();
  await db.exec(`update shops set max_items = ${n + 1} where id = '${shopK}'`);
  await as(O, "insert into items (shop_id, sku, name) values ($1, 'LIM-1', 'One more')", [shopK]);
  let threw = "";
  await as(O, "insert into items (shop_id, sku, name) values ($1, 'LIM-2', 'Too many')", [shopK]).catch((e) => (threw = e.message));
  eq(/plan limit: products/.test(threw), true, "refused: " + threw);
  const before = await kQty(kSoap);
  await one(O, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, $4) id", [
    shopK, "till-limit-0001", JSON.stringify([{ item_id: kSoap, qty: 1 }]), kTill,
  ]);
  eq(await kQty(kSoap), before - 1, "a sale still goes through");
  await as(O, "update items set name = 'Edited' where shop_id = $1 and sku = 'LIM-1'", [shopK]);
});
await ok("an import over the limit is refused as a whole", async () => {
  const n = await kItems();
  let threw = false;
  await as(O, "insert into items (shop_id, sku, name) select $1, 'IMP-' || g, 'x' from generate_series(1, 3) g", [shopK]).catch(() => (threw = true));
  eq(threw, true, "refused");
  eq(await kItems(), n, "nothing half-added");
  await db.exec(`update shops set max_items = 2000 where id = '${shopK}'`);
});
await ok("photos stop at the limit; existing ones stay", async () => {
  await db.exec(`update shops set max_photos = 1 where id = '${shopK}'`);
  await as(O, "update items set photo = $2 where id = $1", [kMilk, shopK + "/" + kMilk + "-a1.jpg"]);
  let threw = "";
  await as(O, "update items set photo = $2 where id = $1", [kSoap, shopK + "/" + kSoap + "-a1.jpg"]).catch((e) => (threw = e.message));
  eq(/plan limit: photos/.test(threw), true, "refused: " + threw);
  await as(O, "update items set photo = $2 where id = $1", [kMilk, null]); // taking one away is fine
  await db.exec(`update shops set max_photos = 500 where id = '${shopK}'; update items set photo = null where shop_id = '${shopK}'`);
});
await ok("staff stop at the limit (the owner doesn't count)", async () => {
  await db.exec(`update shops set max_staff = 1 where id = '${shopK}'`); // M is already staff
  const c = (await one(O, "select create_invite($1, 'cashier') c", [shopK])).c;
  let threw = "";
  await as(F, "select join_shop($1)", [c]).catch((e) => (threw = e.message));
  eq(/plan limit: staff/.test(threw), true, "refused: " + threw);
  await db.exec(`update shops set max_staff = 3 where id = '${shopK}'`);
});
await ok("devices get the limits with the shop's changes", async () => {
  const c = await changes(O, new Date(Date.now() - 60e3).toISOString());
  eq(c.shop.max_items, 2000, "max_items");
});

console.log("\nAdvisor lints (024)");
await rejects("signed-out visitors cannot call is_member", () => as(null, "select is_member($1)", [shopK]));
await ok("every policy is for signed-in users", async () =>
  eq((await db.query("select count(*)::int n from pg_policies where schemaname = 'public' and roles = '{public}'")).rows[0].n, 0, "policies"));
await ok("device_time and proof_shop have a fixed search_path", async () =>
  eq((await db.query("select count(*)::int n from pg_proc where proname in ('device_time','proof_shop') and proconfig is not null")).rows[0].n, 2, "functions"));

// ---------- 025: reasons, expired stock at the till, one barcode per product ----------
console.log("\nReasons, expired stock, barcodes (025)");
const R1 = "00000000-0000-0000-0000-0000000003b1",
  R2 = "00000000-0000-0000-0000-0000000003b2";
await db.exec(`insert into auth.users values ('${R1}'), ('${R2}')`);
const shopR = (await one(R1, "select create_shop('Shop R') id")).id;
await db.exec(`insert into members values ('${shopR}', '${R2}', 'cashier')`);
const tillR = (await one(R1, "select register_till($1, 'Front') c", [shopR])).c;
const rItem = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'R-1', 'Rice', 5000) returning id", [shopR])).id;
await as(R1, "select adjust_stock($1, 20::numeric, 'manual', null::date, 'r-in-0001', null::timestamptz, false, null::text)", [rItem]);
const remove = (user, code, text, cid) =>
  as(user, "select adjust_stock($1, -1::numeric, 'manual', null::date, $2::text, null::timestamptz, false, $3::text, $4::text) q", [
    rItem,
    cid,
    code,
    text,
  ]);
await rejects("taking stock out by hand needs a reason", () => remove(R1, null, null, "r-out-0001"));
await rejects("an empty reason is no reason", () => remove(R1, "  ", null, "r-out-0002"));
await rejects("'other' needs words", () => remove(R1, "other", "", "r-out-0003"));
await rejects("an unknown reason is refused", () => remove(R1, "lunch", null, "r-out-0004"));
await ok("with a reason it is taken out, and the movement says why and who", async () => {
  eq((await remove(R1, "damaged", null, "r-out-0005")).rows[0].q, 19, "qty");
  const m = await one(R1, "select reason_code, reason_text, created_by from movements where item_id = $1 and type = 'out'", [rItem]);
  eq(m.reason_code, "damaged", "reason");
  eq(m.created_by, R1, "who");
  await remove(R1, "other", "  fell off the van  ", "r-out-0006");
  const o = await one(R1, "select reason_text from movements where item_id = $1 and reason_code = 'other'", [rItem]);
  eq(o.reason_text, "fell off the van", "text");
});
await ok("the reason does not stick to the next stock change", async () => {
  await as(R1, "select adjust_stock($1, 5::numeric, 'manual', null::date, 'r-in-0002', null::timestamptz, false, null::text)", [rItem]);
  const m = await one(R1, "select reason_code from movements where item_id = $1 order by created_at desc, type limit 1", [rItem]);
  eq(m.reason_code, null, "no reason on the delivery");
});
await ok("the old adjust_stock (app on phones not yet updated) still works", async () =>
  eq((await one(R1, "select adjust_stock($1, -1::numeric, 'manual', null::date, 'r-old-0001', null::timestamptz, false) q", [rItem])).q, 22, "qty"));

const sellR = (user, cid, lines, offline = false) =>
  one(user, "select create_sale($1, $2, $3::jsonb, 0, 'transfer', 0, null, $4, null, $5) id", [
    shopR,
    cid,
    JSON.stringify(lines),
    tillR,
    offline,
  ]);
await ok("a sale to void", async () => sellR(R1, "r-sale-1", [{ item_id: rItem, qty: 2 }]));
const voidR = (user, code, text) =>
  as(user, "select void_sale_by_client($1, 'r-sale-1', null::timestamptz, $2::text, $3::text)", [shopR, code, text]);
await rejects("a void needs a reason", () => voidR(R1, null, null));
await rejects("a void reason must be one for voids", () => voidR(R1, "damaged", null));
await rejects("a cashier cannot void, even with a reason", () => voidR(R2, "wrong_item", null));
await ok("the owner voids with a reason: kept on the sale and its movements", async () => {
  await voidR(R1, "changed_mind", null);
  const s = await one(R1, "select status, void_reason, voided_by from sales where client_id = 'r-sale-1'");
  eq(s.status, "void", "status");
  eq(s.void_reason, "changed_mind", "reason");
  eq(s.voided_by, R1, "who");
  const m = await one(R1, "select reason_code from movements where note = 'void' and item_id = $1", [rItem]);
  eq(m.reason_code, "changed_mind", "movement reason");
});

const eItem = (await one(R1, "insert into items (shop_id, sku, name, price, kind) values ($1, 'R-2', 'Yoghurt', 8000, 'consumable') returning id", [shopR])).id;
await as(R1, "select adjust_stock($1, 3::numeric, 'manual', (now() - interval '3 days')::date, 'r-e-0001', null::timestamptz, false, null::text)", [eItem]);
await as(R1, "select adjust_stock($1, 2::numeric, 'manual', (now() + interval '30 days')::date, 'r-e-0002', null::timestamptz, false, null::text)", [eItem]);
await ok("in-date units sell, expired ones stay", async () => {
  await sellR(R1, "r-sale-2", [{ item_id: eItem, qty: 2 }]);
  const f = await one(R1, "select flags from sales where client_id = 'r-sale-2'");
  eq(f.flags.length, 0, "no flags");
  eq((await one(R1, "select count(*)::int n from lots where item_id = $1 and expiry < now()", [eItem])).n, 1, "expired lot still there");
});
await ok("selling an expired unit is refused at the till", async () => {
  let threw = "";
  await sellR(R1, "r-sale-3", [{ item_id: eItem, qty: 1 }]).catch((e) => (threw = e.message));
  eq(/expired stock: R-2 has 0 in date/.test(threw), true, "refused: " + threw);
});
await ok("a sale made offline still goes through, flagged", async () => {
  await sellR(R1, "r-sale-4", [{ item_id: eItem, qty: 1 }], true);
  eq((await one(R1, "select flags from sales where client_id = 'r-sale-4'")).flags.join(), "expired", "flag");
});
await ok("with 'sell expired stock' on, it sells, flagged", async () => {
  await as(R1, "update settings set sell_expired = true where shop_id = $1", [shopR]);
  await sellR(R1, "r-sale-5", [{ item_id: eItem, qty: 1 }]);
  eq((await one(R1, "select flags from sales where client_id = 'r-sale-5'")).flags.join(), "expired", "flag");
  await as(R1, "update settings set sell_expired = false where shop_id = $1", [shopR]);
});
await rejects("staff cannot turn 'sell expired stock' on", async () => {
  const r = await as(R2, "update settings set sell_expired = true where shop_id = $1 returning 1", [shopR]);
  if (!r.rows.length) throw new Error("no rows");
});
await ok("a write-off needs a reason, and keeps it", async () => {
  const exp = (await one(R1, "select to_char(expiry, 'YYYY-MM-DD') e from lots where item_id = $1", [eItem])).e;
  const wo = (code, cid) =>
    as(R1, "select write_off_expiry($1, $2::date, null::numeric, 'expired', $3::text, null::timestamptz, $4::text)", [eItem, exp, cid, code]);
  let threw = false;
  await wo(null, "r-wo-0001").catch(() => (threw = true));
  eq(threw, true, "refused without a reason");
  await wo("expired", "r-wo-0002");
  eq((await one(R1, "select reason_code from movements where item_id = $1 and note = 'expired'", [eItem])).reason_code, "expired", "reason");
});

const bA = (await one(R1, "insert into items (shop_id, sku, name, barcode) values ($1, 'BA', 'Coke', '555') returning id", [shopR])).id;
await rejects("a second product with the same barcode is refused", () =>
  as(R1, "insert into items (shop_id, sku, name, barcode) values ($1, 'BB', 'Pepsi', '555')", [shopR]));
await rejects("a barcode equal to another product's code is refused", () =>
  as(R1, "insert into items (shop_id, sku, name, barcode) values ($1, 'BC', 'Fanta', 'r-1')", [shopR]));
await ok("a product's own box may carry its barcode", async () =>
  as(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Carton', 24, '555')", [shopR, bA]));
await rejects("a box of another product may not", () =>
  as(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Carton', 24, '555')", [shopR, rItem]));
await ok("the message names the product", async () => {
  let threw = "";
  await as(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Box', 6, '555')", [shopR, eItem]).catch(
    (e) => (threw = e.message),
  );
  eq(/barcode taken: Coke/.test(threw), true, threw);
});
await ok("editing a product without touching its barcode is not checked", async () =>
  as(R1, "update items set name = 'Coca-Cola' where id = $1", [bA]));

// ---------- 026: receiving at a cost averages the product's cost ----------
console.log("\nCost of stock received (026)");
const R3 = "00000000-0000-0000-0000-0000000003b3";
await db.exec(`insert into auth.users values ('${R3}')`);
await db.exec(`insert into members values ('${shopR}', '${R3}', 'staff')`);
const cItem = (await one(R1, "insert into items (shop_id, sku, name, price, cost) values ($1, 'C-1', 'Beer', 5000, 2000) returning id", [shopR])).id;
const recv = (user, delta, cost, cid) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, 'manual', null::date, $3::text, null::timestamptz, false, null::text, null::text, $4::numeric) q",
    [cItem, delta, cid, cost],
  );
const costOf = async (id = cItem) => +(await one(R1, "select cost from items where id = $1", [id])).cost;
await ok("receiving onto no stock: the delivery's cost is the cost", async () => {
  await recv(R1, 10, 1800, "c-in-0001");
  eq(await costOf(), 1800, "cost");
});
await ok("10 at 2,000 + 10 at 3,000 = 2,500; the movement keeps 3,000", async () => {
  await as(R1, "update items set cost = 2000 where id = $1", [cItem]);
  eq((await recv(R1, 10, 3000, "c-in-0002")).q, 20, "qty");
  eq(await costOf(), 2500, "averaged");
  const m = await one(R1, "select unit_cost from movements where item_id = $1 order by created_at desc, id limit 1", [cItem]);
  eq(+m.unit_cost, 3000, "movement cost");
});
await ok("the same record sent twice (offline queue) moves the cost once", async () => {
  await recv(R1, 10, 3000, "c-in-0002");
  eq(await costOf(), 2500, "unchanged");
  eq(+(await one(R1, "select qty from items where id = $1", [cItem])).qty, 20, "stock unchanged");
});
await ok("rounded to 2 decimals", async () => {
  await recv(R1, 1, 3000, "c-in-0003"); // (20 x 2,500 + 3,000) / 21
  eq(await costOf(), 2523.81, "cost");
});
await ok("without a cost (the old call), the cost stays", async () => {
  await as(R1, "select adjust_stock($1, 5::numeric, 'manual', null::date, 'c-in-0004', null::timestamptz, false, null::text)", [cItem]);
  eq(await costOf(), 2523.81, "cost");
  const m = await one(R1, "select unit_cost from movements where item_id = $1 order by created_at desc, id limit 1", [cItem]);
  eq(m.unit_cost, null, "no cost on that movement");
});
await ok("the usual cost again leaves a cost typed in baht as it is", async () => {
  await as(R1, "update items set cost = 2523.81, cost_orig = 2.5, cost_currency = 'THB' where id = $1", [cItem]);
  await recv(R1, 4, 2523.81, "c-in-0005");
  const r = await one(R1, "select cost, cost_currency from items where id = $1", [cItem]);
  eq(+r.cost + " " + r.cost_currency, "2523.81 THB", "kept");
  await recv(R1, 4, 4000, "c-in-0006");
  const r2 = await one(R1, "select cost_currency, cost_orig from items where id = $1", [cItem]);
  eq(r2.cost_currency + " " + r2.cost_orig, "LAK null", "a new cost is in kip");
});
await rejects("staff cannot receive at a cost (costs are the owner's)", () => recv(R3, 1, 1, "c-in-0007"));
await rejects("a cost below zero is refused", () => recv(R1, 1, -5, "c-in-0008"));
await ok("staff still receive without a cost", async () =>
  as(R3, "select adjust_stock($1, 1::numeric, 'scan', null::date, 'c-in-0009', null::timestamptz, false)", [cItem]));
await ok("boxes: a carton of 24 at 2,000 a unit onto 24 at 1,000", async () => {
  const it = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'C-2', 'Water', 1000) returning id", [shopR])).id;
  const pk = (await one(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Carton', 24, 'C2-CTN') returning id", [shopR, it])).id;
  await as(R1, "select adjust_stock($1, 24::numeric, 'manual', null::date, 'c-in-0010', null::timestamptz, false, null::text)", [it]);
  await as(R1, "select receive_pack($1, 1::numeric, null::date, 'c-box-0001', null::timestamptz, false, 2000::numeric)", [pk]);
  eq(await costOf(it), 1500, "averaged");
  eq(+(await one(R1, "select unit_cost from movements where item_id = $1 and note = 'box'", [it])).unit_cost, 2000, "movement");
});
await ok("an inbound order received at a cost averages the same way", async () => {
  const it = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'C-3', 'Salt', 2000) returning id", [shopR])).id;
  await as(R1, "select adjust_stock($1, 10::numeric, 'manual', null::date, 'c-in-0011', null::timestamptz, false, null::text)", [it]);
  const o = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 10) returning id", [shopR, it])).id;
  await as(R1, "select complete_order($1, null::date, 3000::numeric)", [o]);
  eq(await costOf(it), 2500, "averaged");
  eq((await one(R1, "select status from orders where id = $1", [o])).status, "done", "done");
  let threw = false;
  await as(R1, "select complete_order($1, null::date, 9000::numeric)", [o]).catch(() => (threw = true));
  eq(threw && (await costOf(it)) == 2500, true, "a second time: refused, cost unchanged");
  const o2 = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 1) returning id", [shopR, it])).id;
  await as(R1, "select complete_order($1)", [o2]);
  eq(await costOf(it), 2500, "the old call: cost unchanged");
});

// ---------- 027: a delivery's cost in baht, dollars or yuan ----------
console.log("\nDelivery cost in another currency (027)");
const fxItem = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'FX-1', 'Thai snack', 2000) returning id", [shopR])).id;
await as(R1, "select adjust_stock($1, 10::numeric, 'manual', null::date, 'fx-in-0001', null::timestamptz, false, null::text)", [fxItem]);
const recvFx = (user, id, delta, cur, orig, rate, cid, kip = null) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, 'manual', null::date, $3::text, null::timestamptz, false, null::text, null::text, $4::numeric, $5::text, $6::numeric, $7::numeric) q",
    [id, delta, cid, kip, cur, orig, rate],
  );
const itemRow = (id) => one(R1, "select cost, cost_orig, cost_currency from items where id = $1", [id]);
const lastIn = (id) => one(R1, "select unit_cost, cost_currency, cost_orig, cost_rate from movements where item_id = $1 and type = 'in' order by created_at desc, id desc limit 1", [id]);
await ok("10 at ₭2,000 + 10 at ฿4 × 750: the cost is ₭2,500, kept in baht", async () => {
  eq((await recvFx(R1, fxItem, 10, "THB", 4, 750, "fx-in-0002")).q, 20, "qty");
  const r = await itemRow(fxItem);
  eq(+r.cost + " " + r.cost_currency + " " + +r.cost_orig, "2500 THB 3.33", "product: ₭2,500 = ฿3.33 at 750");
  const m = await lastIn(fxItem);
  eq([+m.unit_cost, m.cost_currency, +m.cost_orig, +m.cost_rate].join(), "3000,THB,4,750", "movement");
});
await ok("received in baht again: the baht cost is averaged too", async () => {
  await recvFx(R1, fxItem, 20, "THB", 5, 700, "fx-in-0003"); // 20 @ ฿3.33/₭2,500 + 20 @ ฿5/₭3,500
  const r = await itemRow(fxItem);
  eq(+r.cost + " " + r.cost_currency + " " + +r.cost_orig, "3000 THB 4.17", "kip and baht averaged");
});
await ok("the server works out the kip, not the device", async () => {
  await recvFx(R1, fxItem, 1, "THB", 10, 700, "fx-in-0004", 1);
  eq(+(await lastIn(fxItem)).unit_cost, 7000, "10 x 700, the kip sent ignored");
});
await ok("a delivery in kip on a baht product: kip, as in 026", async () => {
  const id = (await one(R1, "insert into items (shop_id, sku, name, cost, cost_orig, cost_currency) values ($1, 'FX-2', 'Noodles', 1500, 2, 'THB') returning id", [shopR])).id;
  await as(R1, "select adjust_stock($1, 10::numeric, 'manual', null::date, 'fx-in-0005', null::timestamptz, false, null::text)", [id]);
  await one(R1, "select adjust_stock($1, 10::numeric, 'manual', null::date, 'fx-in-0006', null::timestamptz, false, null::text, null::text, 2500::numeric) q", [id]);
  const r = await itemRow(id);
  eq(+r.cost + " " + r.cost_currency + " " + r.cost_orig, "2000 LAK null", "kip");
  eq((await lastIn(id)).cost_currency, null, "no currency on a kip delivery");
});
await ok("a kip product receiving in dollars switches to dollars", async () => {
  const id = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'FX-3', 'Charger', 20000) returning id", [shopR])).id;
  await as(R1, "select adjust_stock($1, 2::numeric, 'manual', null::date, 'fx-in-0007', null::timestamptz, false, null::text)", [id]);
  await recvFx(R1, id, 2, "USD", 1, 22690, "fx-in-0008"); // (2 x 20,000 + 2 x 22,690) / 4
  const r = await itemRow(id);
  eq(+r.cost + " " + r.cost_currency + " " + +r.cost_orig, "21345 USD 0.94", "dollars");
});
await ok("nothing on hand: the delivery's own amount", async () => {
  const id = (await one(R1, "insert into items (shop_id, sku, name) values ($1, 'FX-4', 'Tea') returning id", [shopR])).id;
  await recvFx(R1, id, 5, "CNY", 3, 3414, "fx-in-0009");
  const r = await itemRow(id);
  eq(+r.cost + " " + r.cost_currency + " " + +r.cost_orig, "10242 CNY 3", "yuan");
});
await rejects("a rate of zero is refused", () => recvFx(R1, fxItem, 1, "THB", 4, 0, "fx-in-0010"));
await rejects("an unknown currency is refused", () => recvFx(R1, fxItem, 1, "EUR", 4, 800, "fx-in-0011"));
await rejects("staff cannot receive at a cost in baht either", () => recvFx(R3, fxItem, 1, "THB", 4, 750, "fx-in-0012"));
await ok("the same record sent twice moves the cost once", async () => {
  const before = await itemRow(fxItem);
  await recvFx(R1, fxItem, 1, "THB", 10, 700, "fx-in-0004");
  const r = await itemRow(fxItem);
  eq(+r.cost, +before.cost, "unchanged");
});
await ok("boxes and orders in baht", async () => {
  const id = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'FX-5', 'Fish sauce', 1000) returning id", [shopR])).id;
  const pk = (await one(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Carton', 12, 'FX5-CTN') returning id", [shopR, id])).id;
  await as(R1, "select adjust_stock($1, 12::numeric, 'manual', null::date, 'fx-in-0013', null::timestamptz, false, null::text)", [id]);
  await as(R1, "select receive_pack($1, 1::numeric, null::date, 'fx-box-0001', null::timestamptz, false, null::numeric, 'THB', 4::numeric, 750::numeric)", [pk]);
  eq(+(await itemRow(id)).cost, 2000, "carton: (12 x 1,000 + 12 x 3,000) / 24");
  const o = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 24) returning id", [shopR, id])).id;
  await as(R1, "select complete_order($1, null::date, null::numeric, 'THB', 8::numeric, 750::numeric)", [o]);
  const r = await itemRow(id);
  eq(+r.cost + " " + r.cost_currency, "4000 THB", "order: (24 x 2,000 + 24 x 6,000) / 48");
});
await ok("an app updated with 026 (kip only) still works", async () => {
  const r = await one(R1, "select adjust_stock($1, 1::numeric, 'manual', null::date, 'fx-in-0014', null::timestamptz, false, null::text, null::text, 3000::numeric) q", [cItem]);
  eq(r.q > 0, true, "qty");
  eq(+(await lastIn(cItem)).unit_cost, 3000, "kip cost kept");
});

// ---------- 028: only the newest versions are callable ----------
console.log("\nOld versions closed (028)");
await applyMigration(db, "028_old_signatures.sql");
const denied = (name, fn) =>
  ok(name, async () => {
    let msg = "";
    try {
      await fn();
    } catch (e) {
      msg = e.message;
    }
    if (!/permission denied/i.test(msg)) throw new Error("expected permission denied, got " + (msg || "success"));
  });
const OLD = [
  ["adjust_stock 4 args (002)", "select adjust_stock($1, -1::numeric, 'manual', null::date)"],
  ["adjust_stock 7 args (003)", "select adjust_stock($1, -1::numeric, 'manual', null::date, 'old-0001', null::timestamptz, false)"],
  ["adjust_stock 9 args (025)", "select adjust_stock($1, -1::numeric, 'manual', null::date, 'old-0002', null::timestamptz, false, 'other'::text, 'x'::text)"],
  ["write_off_expiry 6 args (003)", "select write_off_expiry($1, null::date, 1::numeric, 'expired', 'old-0003', null::timestamptz)"],
];
for (const [name, sql] of OLD) await denied(`${name} is refused`, () => as(R1, sql, [fxItem]));
await denied("void_sale_by_client without a reason (003) is refused", () =>
  as(B, "select void_sale_by_client($1, 'cust-sale-2', null::timestamptz)", [shopB]));
await denied("void_sale(uuid) (002) is refused", () =>
  as(B, "select void_sale(id) from sales where client_id = 'cust-sale-2'"));
await denied("write_off_lot (002) is refused", () => as(R1, "select write_off_lot(id) from lots where item_id = $1 limit 1", [fxItem]));
await denied("receive_pack 6 args (010) is refused", () =>
  as(R1, "select receive_pack(id, 1::numeric, null::date, 'old-box-1', null::timestamptz, false) from packs where shop_id = $1 limit 1", [shopR]));
await denied("complete_order 2 args (013) is refused", () =>
  as(R1, "select complete_order(gen_random_uuid(), null::date)"));

// What the app sends now (remote.js SEND): every argument, null when unused.
const newAdjust = (user, id, delta, note, cid, reason = null) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, $3::text, null::date, $4::text, null::timestamptz, false, $5::text, null::text, null::numeric, null::text, null::numeric, null::numeric) q",
    [id, delta, note, cid, reason],
  );
await ok("stock in, no reason, no cost: newest adjust_stock", async () => {
  const before = +(await one(R1, "select qty from items where id = $1", [fxItem])).qty;
  eq(+(await newAdjust(R3, fxItem, 2, "scan", "new-0001")).q, before + 2, "qty");
});
await rejects("stock out by hand without a reason is still refused", () => newAdjust(R1, fxItem, -1, "manual", "new-0002"));
await ok("stock out by hand with a reason", async () => {
  const before = +(await one(R1, "select qty from items where id = $1", [fxItem])).qty;
  eq(+(await newAdjust(R1, fxItem, -1, "manual", "new-0003", "damaged")).q, before - 1, "qty");
});
await ok("set_stock (count) still works through the old version inside", async () =>
  eq(+(await one(R1, "select set_stock($1, 5) q", [fxItem])).q, 5, "qty"));
await ok("an order completes with every argument null", async () => {
  const o = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 3) returning id", [shopR, fxItem])).id;
  await as(R1, "select complete_order($1, null::date, null::numeric, null::text, null::numeric, null::numeric)", [o]);
  eq((await one(R1, "select status from orders where id = $1", [o])).status, "done", "done");
});
await ok("a void with a reason: newest void_sale_by_client", async () => {
  await as(B, "select void_sale_by_client($1, 'cust-sale-2', null::timestamptz, 'other', 'test 028')", [shopB]);
  eq((await one(B, "select status from sales where client_id = 'cust-sale-2'")).status, "void", "void");
});

// ---------- 029: orders with several lines, received in parts ----------
console.log("\nOrders with several lines (029)");
const oItem1 = (await one(R1, "insert into items (shop_id, sku, name, cost, min_qty) values ($1, 'OL-1', 'Beerlao', 1000, 5) returning id", [shopR])).id,
  oItem2 = (await one(R1, "insert into items (shop_id, sku, name, cost) values ($1, 'OL-2', 'Pepsi', 2000) returning id", [shopR])).id,
  oItem3 = (await one(R1, "insert into items (shop_id, sku, name) values ($1, 'OL-3', 'Water') returning id", [shopR])).id;
// Made before 029, the old way: one waiting, one done.
const legacyWait = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 4) returning id", [shopR, oItem3])).id;
const legacyDone = (await one(R1, "select id from orders where shop_id = $1 and status = 'done' limit 1", [shopR])).id;
await applyMigration(db, "029_order_lines.sql");

const stockOf = async (id) => +(await one(R1, "select qty from items where id = $1", [id])).qty;
const lineOf = (order, id) => one(R1, "select * from order_lines where order_id = $1 and item_id = $2", [order, id]);
const statusOf = async (order) => (await one(R1, "select status from orders where id = $1", [order])).status;
const createOrder = (user, type, lines, party = "Lao Brewery", id = crypto.randomUUID(), at = null) =>
  one(user, "select create_order($1, $2::uuid, $3, $4, $5::jsonb, $6::timestamptz) id", [shopR, id, type, party, JSON.stringify(lines), at]).then((r) => r.id);
let nCid = 0;
const recvLine = (user, line, qty, { expiry = null, batch = null, cost = null, cur = null, orig = null, rate = null, cid, at = null, offline = false } = {}) =>
  as(
    user,
    "select receive_order_line($1, $2::numeric, $3::date, $4::text, $5::numeric, $6::text, $7::numeric, $8::numeric, $9::text, $10::timestamptz, $11::boolean)",
    [line, qty, expiry, batch, cost, cur, orig, rate, cid || `ol-rcv-${String(++nCid).padStart(4, "0")}`, at, offline],
  );

await ok("orders from before became one line each", async () => {
  const w = await one(R1, "select qty, received from order_lines where order_id = $1", [legacyWait]);
  eq(+w.qty + "/" + +w.received, "4/0", "waiting");
  const d = await one(R1, "select qty = received ok from order_lines where order_id = $1", [legacyDone]);
  eq(d.ok, true, "done one fully received");
});
let mOrd;
await ok("an order with three products", async () => {
  mOrd = await createOrder(R1, "in", [
    { item_id: oItem1, qty: 50, unit_cost: 1200 },
    { item_id: oItem2, qty: 20, cost_currency: "THB", cost_orig: 4, cost_rate: 700 },
    { item_id: oItem3, qty: 10 },
  ]);
  eq((await one(R1, "select count(*) n from order_lines where order_id = $1", [mOrd])).n, 3, "lines");
  const o = await one(R1, "select party, status, item_id from orders where id = $1", [mOrd]);
  eq(o.party + " " + o.status + " " + o.item_id, "Lao Brewery pending null", "header");
  const l2 = await lineOf(mOrd, oItem2);
  eq(+l2.unit_cost + " " + l2.cost_currency + " " + +l2.cost_orig, "2800 THB 4", "planned cost in baht");
  eq((await lineOf(mOrd, oItem3)).unit_cost, null, "no cost");
});
await rejects("an order with no products is refused", () => createOrder(R1, "in", []));
await rejects("a line of zero is refused", () => createOrder(R1, "in", [{ item_id: oItem1, qty: 0 }]));
await rejects("another shop's product is refused", () => createOrder(R1, "in", [{ item_id: item, qty: 1 }]));
await rejects("staff cannot put a cost on an order", () => createOrder(R3, "in", [{ item_id: oItem1, qty: 1, unit_cost: 5 }]));
await ok("staff can make an order without costs", async () => {
  const o = await createOrder(R3, "in", [{ item_id: oItem3, qty: 2 }]);
  await as(R1, "select delete_order($1)", [o]);
});
await rejects("a cashier cannot make an order", () => createOrder(R2, "in", [{ item_id: oItem3, qty: 2 }]));
await rejects("the lines cannot be written directly", () =>
  as(R1, "update order_lines set received = 50 where order_id = $1", [mOrd]).then((r) => {
    if (!r.affectedRows) throw new Error("0 rows");
  }).then(() => { throw new Error("updated"); }, (e) => { if (e.message == "updated") return; throw e; }));
await ok("30 of 50 arrive: stock, cost over 30, and 20 still to come", async () => {
  const l = await lineOf(mOrd, oItem1);
  await recvLine(R1, l.id, 30, { cost: 1200, expiry: "2099-05-01", batch: "LB-7" });
  eq(await stockOf(oItem1), 30, "stock");
  eq(+(await one(R1, "select cost from items where id = $1", [oItem1])).cost, 1200, "cost (no stock before)");
  const after = await lineOf(mOrd, oItem1);
  eq(+after.qty - +after.received, 20, "still to come");
  eq(await statusOf(mOrd), "pending", "still waiting");
  eq((await one(R1, "select batch from lots where item_id = $1 and expiry = '2099-05-01'", [oItem1])).batch, "LB-7", "batch set");
});
await ok("the same receive sent twice counts once", async () => {
  const l = await lineOf(mOrd, oItem1);
  await recvLine(R1, l.id, 5, { cid: "ol-dup-0001" });
  await recvLine(R1, l.id, 5, { cid: "ol-dup-0001" });
  eq(+(await lineOf(mOrd, oItem1)).received, 35, "received once");
  eq(await stockOf(oItem1), 35, "stock once");
});
await ok("the rest at a new cost averages over what came", async () => {
  const l = await lineOf(mOrd, oItem1);
  await recvLine(R1, l.id, 15, { cost: 2600 });
  eq(+(await one(R1, "select cost from items where id = $1", [oItem1])).cost, 1620, "(35 x 1,200 + 15 x 2,600) / 50");
});
await ok("a line in baht, and staff receiving without a cost", async () => {
  await recvLine(R1, (await lineOf(mOrd, oItem2)).id, 20, { cur: "THB", orig: 4, rate: 700 });
  const r = await one(R1, "select cost, cost_currency from items where id = $1", [oItem2]);
  eq(+r.cost + " " + r.cost_currency, "2800 THB", "baht");
  await recvLine(R3, (await lineOf(mOrd, oItem3)).id, 4);
  eq(await statusOf(mOrd), "pending", "water still to come");
});
await rejects("staff cannot receive at a cost", async () => recvLine(R3, (await lineOf(mOrd, oItem3)).id, 1, { cost: 1 }));
await rejects("a cashier cannot receive", async () => recvLine(R2, (await lineOf(mOrd, oItem3)).id, 1));
await rejects("receiving zero is refused", async () => recvLine(R1, (await lineOf(mOrd, oItem3)).id, 0));
await rejects("a received order cannot be deleted", () => as(R1, "select delete_order($1)", [mOrd]));
await ok("more than ordered is recorded, and the order is done", async () => {
  await recvLine(R1, (await lineOf(mOrd, oItem3)).id, 7);
  eq(+(await lineOf(mOrd, oItem3)).received, 11, "11 of 10");
  eq(await statusOf(mOrd), "done", "done");
});
await rejects("a done order takes no more", async () => recvLine(R1, (await lineOf(mOrd, oItem3)).id, 1));
let early;
await ok("closing early: what never came stays unreceived", async () => {
  early = await createOrder(R1, "in", [{ item_id: oItem3, qty: 10 }]);
  await recvLine(R1, (await lineOf(early, oItem3)).id, 6);
  await as(R3, "select close_order($1)", [early]);
  eq(await statusOf(early), "closed", "closed");
  eq(+(await lineOf(early, oItem3)).received, 6, "6 received");
});
await rejects("a closed order takes no more", async () => recvLine(R1, (await lineOf(early, oItem3)).id, 1));
await ok("closing it again (sent twice) changes nothing", async () => {
  await as(R1, "select close_order($1)", [early]);
  eq(await statusOf(early), "closed", "still closed");
});
await ok("offline, a delivery on an order closed meanwhile is still recorded", async () => {
  const before = await stockOf(oItem3);
  await recvLine(R1, (await lineOf(early, oItem3)).id, 2, { offline: true });
  eq(await stockOf(oItem3), before + 2, "stock in");
  eq(+(await lineOf(early, oItem3)).received + " " + (await statusOf(early)), "8 closed", "recorded, still closed");
});
await ok("an outbound order ships in parts", async () => {
  const before = await stockOf(oItem1);
  const out = await createOrder(R1, "out", [{ item_id: oItem1, qty: 8, unit_cost: 99 }], "Shop 2");
  eq((await lineOf(out, oItem1)).unit_cost, null, "no cost on outbound");
  await recvLine(R1, (await lineOf(out, oItem1)).id, 3);
  eq(await stockOf(oItem1), before - 3, "shipped 3");
  await recvLine(R1, (await lineOf(out, oItem1)).id, 5);
  eq(await statusOf(out), "done", "done");
});
await ok("an order made offline: sent twice it is made once, at the device's time, and its lines keep their ids", async () => {
  const id = crypto.randomUUID(), line = crypto.randomUUID(), at = new Date(Date.now() - 3600e3).toISOString();
  const lines = [{ id: line, item_id: oItem3, qty: 5 }];
  await createOrder(R1, "in", lines, "Offline supplier", id, at);
  await createOrder(R1, "in", lines, "Offline supplier", id, at);
  eq((await one(R1, "select count(*) n from orders where id = $1", [id])).n, 1, "one order");
  eq((await one(R1, "select count(*) n from order_lines where order_id = $1", [id])).n, 1, "one line");
  eq(Math.abs(new Date((await one(R1, "select created_at from orders where id = $1", [id])).created_at) - new Date(at)) < 1000, true, "device time");
  await recvLine(R1, line, 5, { offline: true, at, cid: "ol-off-0001" });
  eq(await statusOf(id), "done", "received offline by its own line id");
});
await rejects("another shop cannot reuse an order id", async () => {
  const id = crypto.randomUUID();
  await createOrder(R1, "in", [{ id: crypto.randomUUID(), item_id: oItem3, qty: 1 }], "x", id);
  await as(B, "select create_order($1, $2::uuid, 'in', 'x', '[]'::jsonb, null::timestamptz)", [shopB, id]);
});
await ok("offline, a shipment with too little stock shown still goes out", async () => {
  const out = await createOrder(R1, "out", [{ item_id: oItem3, qty: 1000 }]);
  const before = await stockOf(oItem3);
  await recvLine(R1, (await lineOf(out, oItem3)).id, before + 3, { offline: true });
  eq(await stockOf(oItem3), -3, "short by 3");
});
await rejects("shipping more than in stock is refused", async () => {
  const out = await createOrder(R1, "out", [{ item_id: oItem3, qty: 1000 }]);
  await recvLine(R1, (await lineOf(out, oItem3)).id, 1000);
});
await rejects("staff cannot delete an order", async () =>
  as(R3, "select delete_order($1)", [await createOrder(R1, "in", [{ item_id: oItem3, qty: 1 }])]));
await ok("the owner deletes an order made by mistake", async () => {
  const o = await createOrder(R1, "in", [{ item_id: oItem3, qty: 1 }]);
  await as(R1, "select delete_order($1)", [o]);
  eq((await one(R1, "select count(*) n from order_lines where order_id = $1", [o])).n, 0, "lines gone");
});
await ok("auto reorder puts low products on one auto order, also during a cashier's sale", async () => {
  await as(R1, "update settings set auto_reorder = true where shop_id = $1", [shopR]);
  const pA = (await one(R1, "insert into items (shop_id, sku, name, price, min_qty) values ($1, 'AU-1', 'Noodles', 100, 10) returning id", [shopR])).id,
    pB = (await one(R1, "insert into items (shop_id, sku, name, price, min_qty) values ($1, 'AU-2', 'Eggs', 100, 10) returning id", [shopR])).id;
  for (const [p, cid] of [[pA, "au-in-0001"], [pB, "au-in-0002"]])
    await newAdjust(R1, p, 12, "manual", cid);
  const sell = (p, cid) =>
    one(R2, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, $4) id", [shopR, cid, JSON.stringify([{ item_id: p, qty: 4 }]), tillR]);
  await sell(pA, "au-sale-0001"); // 8 < 10
  await sell(pB, "au-sale-0002");
  await sell(pA, "au-sale-0003"); // still low: no second line
  const r = (await as(R1, "select o.id, l.item_id, l.qty from orders o join order_lines l on l.order_id = o.id where o.shop_id = $1 and o.auto and o.status = 'pending' and o.item_id is null", [shopR])).rows;
  eq(new Set(r.map((x) => x.id)).size, 1, "one auto order");
  eq(r.map((x) => +x.qty).join(","), "12,12", "one line each (2 x 10 - 8), none added by the second sale");
});
await ok("the app from before: an order made and completed the old way", async () => {
  const o = (await one(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 3) returning id", [shopR, oItem3])).id;
  eq(+(await lineOf(o, oItem3)).qty, 3, "line made");
  await as(R1, "select complete_order($1, null::date, null::numeric, null::text, null::numeric, null::numeric)", [o]);
  eq(+(await lineOf(o, oItem3)).received, 3, "line received");
});
await ok("devices download the lines", async () => {
  const c = (await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR])).c;
  eq(c.order_lines.some((l) => l.order_id == mOrd), true, "lines in sync_changes");
});
await ok("another shop sees no lines", async () =>
  eq((await one(B, "select count(*) n from order_lines")).n, 0, "rows"));
await ok("what the app queues for orders (remote.js SEND) names exactly the functions' arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  const SPREAD = { "...costParams(a)": ["p_unit_cost", "p_cost_currency", "p_cost_orig", "p_cost_rate"] };
  // recv: the newest receive_order_line is 033's, checked there.
  for (const [op, fn] of [["order", "create_order"], ["close", "close_order"]]) {
    const m = new RegExp(String.raw`\n  ${op}: \(r, a\) =>\s*rpc\("${fn}", \{([\s\S]*?)\}\)`).exec(send);
    if (!m) throw new Error(`SEND.${op} not found`);
    const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
    for (const [s, ks] of Object.entries(SPREAD)) if (m[1].includes(s)) keys.push(...ks);
    const args = (await one(R1, "select proargnames from pg_proc where proname = $1 and has_function_privilege('authenticated', oid, 'execute')", [fn])).proargnames;
    eq(keys.sort().join(","), [...args].sort().join(","), fn);
  }
});

// ---------- 030: the old one-product order way is closed ----------
console.log("\nOld order way closed (030)");
await applyMigration(db, "030_close_old_orders.sql");
await rejects("the old complete_order is closed", async () => {
  const o = await createOrder(R1, "in", [{ item_id: oItem3, qty: 1 }]);
  await as(R1, "select complete_order($1, null::date, null::numeric, null::text, null::numeric, null::numeric)", [o]);
});
await rejects("an order cannot be made directly", async () =>
  as(R1, "insert into orders (shop_id, item_id, type, qty) values ($1, $2, 'in', 3)", [shopR, oItem3]));
await rejects("an order cannot be deleted directly", async () =>
  as(R1, "delete from orders where id = $1", [await createOrder(R1, "in", [{ item_id: oItem3, qty: 1 }])]));
await ok("the bridges are gone", async () => {
  eq((await one(R1, "select count(*) n from pg_trigger where tgname in ('orders_bridge_insert', 'orders_bridge_done')")).n, 0, "triggers");
  eq((await one(R1, "select count(*) n from pg_proc where proname in ('order_bridge_insert', 'order_bridge_done')")).n, 0, "functions");
});
await ok("orders still work: make, receive part, close, delete", async () => {
  const o = await createOrder(R1, "in", [{ item_id: oItem3, qty: 5 }]);
  const before = await stockOf(oItem3);
  await recvLine(R1, (await lineOf(o, oItem3)).id, 2);
  eq(await stockOf(oItem3), before + 2, "received 2");
  eq(await statusOf(o), "pending", "partly received, still waiting");
  await as(R1, "select close_order($1)", [o]);
  eq(await statusOf(o), "closed", "closed");
  const d = await createOrder(R1, "in", [{ item_id: oItem3, qty: 1 }]);
  await as(R1, "select delete_order($1)", [d]);
  eq((await one(R1, "select count(*) n from orders where id = $1", [d])).n, 0, "deleted");
});
await ok("orders from before keep their lines", async () =>
  eq((await one(R1, "select count(*) n from orders o where o.shop_id = $1 and not exists (select 1 from order_lines l where l.order_id = o.id)", [shopR])).n, 0, "orders without a line"));
await ok("auto reorder still fills the auto order", async () => {
  const p = (await one(R1, "insert into items (shop_id, sku, name, price, min_qty) values ($1, 'AU-3', 'Rice', 100, 10) returning id", [shopR])).id;
  await newAdjust(R1, p, 12, "manual", "au-in-0003");
  await one(R2, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, null, $4) id", [shopR, "au-sale-0004", JSON.stringify([{ item_id: p, qty: 4 }]), tillR]);
  const r = await one(R1, "select count(*) n from order_lines l join orders o on o.id = l.order_id where l.item_id = $1 and o.auto and o.status = 'pending'", [p]);
  eq(r.n, 1, "line on the auto order");
});

// ---------- 031: who a movement came from or went to ----------
console.log("\nSupplier / customer on movements (031)");
await applyMigration(db, "031_movement_party.sql");
const pItem = (await one(R1, "insert into items (shop_id, sku, name) values ($1, 'PY-1', 'Sugar') returning id", [shopR])).id;
const partyAdjust = (user, delta, cid, party) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, 'scan', null::date, $3::text, null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, $4::text) q",
    [pItem, delta, cid, party],
  );
const partyOf = async (cid) => (await one(R1, "select party from movements where item_id = $1 order by created_at desc, id desc limit 1", [pItem])).party;
await ok("stock in with a supplier: the movement keeps the name, trimmed", async () => {
  await partyAdjust(R1, 10, "py-in-0001", "  Lao Brewery  ");
  eq(await partyOf(), "Lao Brewery", "party");
});
await ok("stock out with a customer", async () => {
  await partyAdjust(R1, -2, "py-out-0001", "Khamla Shop");
  eq(await partyOf(), "Khamla Shop", "party");
});
await ok("with no name the movement has none, nothing left over from before", async () => {
  await partyAdjust(R1, 1, "py-in-0002", "");
  eq(await partyOf(), "", "party");
});
await ok("a name longer than 200 characters is cut to 200", async () => {
  await partyAdjust(R1, 1, "py-in-0003", "x".repeat(250));
  eq((await partyOf()).length, 200, "length");
});
await ok("the app from before 031 (13 arguments) still works, with no name", async () => {
  await one(R1, "select adjust_stock($1, 1::numeric, 'scan', null::date, 'py-old-0001', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric) q", [pItem]);
  eq(await partyOf(), "", "party");
});
await ok("a product saved or imported with stock: every argument, a fresh client id", async () => {
  const before = await stockOf(pItem);
  await one(R1, "select adjust_stock($1, 3::numeric, 'edit', null::date, $2::text, null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text) q", [pItem, crypto.randomUUID()]);
  eq(await stockOf(pItem), before + 3, "qty");
});
await ok("boxes received with a supplier", async () => {
  const pk = (await one(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Sack', 10, 'PY-SACK') returning id", [shopR, pItem])).id;
  await as(R1, "select receive_pack($1, 2::numeric, null::date, 'py-box-0001', null::timestamptz, false, null::numeric, null::text, null::numeric, null::numeric, 'Mitr Phol')", [pk]);
  const m = await one(R1, "select qty, party, note from movements where item_id = $1 and note = 'box' order by created_at desc limit 1", [pItem]);
  eq(`${+m.qty} ${m.party}`, "20 Mitr Phol", "20 units from Mitr Phol");
});
await rejects("a cashier still cannot change stock", async () => partyAdjust(R2, 1, "py-in-0004", "x"));

// ---------- stock count: the app sends each difference with reason 'count' ----------
const countAdjust = (user, delta, cid) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, 'count', null::date, $3::text, null::timestamptz, false, 'count'::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text) q",
    [pItem, delta, cid],
  );
const lastReason = async () =>
  (await one(R1, "select qty, type, reason_code r from movements where item_id = $1 order by created_at desc, id desc limit 1", [pItem]));
await ok("a stock count: missing and extra stock, each with reason count, sent twice applied once", async () => {
  const before = await stockOf(pItem);
  await countAdjust(R1, -2, "cnt-0001");
  let m = await lastReason();
  eq(`${m.type} ${+m.qty} ${m.r}`, "out 2 count", "missing");
  await countAdjust(R1, 5, "cnt-0002");
  await countAdjust(R1, 5, "cnt-0002"); // the offline queue sends it again
  m = await lastReason();
  eq(`${m.type} ${+m.qty} ${m.r}`, "in 5 count", "extra");
  eq(await stockOf(pItem), before + 3, "qty");
});
await rejects("a cashier cannot apply a stock count", async () => countAdjust(R2, -1, "cnt-0003"));

// ---------- 032: places that hold stock ----------
console.log("\nPlaces that hold stock (032)");
await applyMigration(db, "032_locations.sql");
const mainOf = async (shop) => (await db.query("select id from locations where shop_id = $1 and code = 'MAIN'", [shop])).rows[0].id;
const saveLoc = (user, kind, parent, code, name = "", id = null) =>
  one(user, "select save_location($1, $2::uuid, $3, $4::uuid, $5, $6) id", [shopR, id, kind, parent, code, name]).then((r) => r.id);
const lItem = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'LC-1', 'Beer', 9000) returning id", [shopR])).id;
const placeAdjust = (user, delta, cid, loc, offline = false, reason = null) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, 'scan', null::date, $3::text, null::timestamptz, $4, $5::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, $6::uuid) q",
    [lItem, delta, cid, offline, reason, loc],
  );
const placesOf = async () =>
  (await as(R1, "select l.code, p.qty from item_places p join locations l on l.id = p.location_id where p.item_id = $1 order by l.code", [lItem])).rows
    .map((r) => `${r.code}=${+r.qty}`)
    .join(",");
let siteW, binA, binB;
await ok("every shop has a site Main, old shops and new ones", async () => {
  await mainOf(shopR);
  const s = (await one(B, "select create_shop('Shop L') id")).id;
  eq((await one(B, "select count(*) n from locations where shop_id = $1 and code = 'MAIN' and kind = 'site'", [s])).n, 1, "new shop");
});
await ok("the owner adds a site and shelf spots in it", async () => {
  siteW = await saveLoc(R1, "site", null, "W2", "Warehouse 2");
  binA = await saveLoc(R1, "bin", siteW, "A-01");
  binB = await saveLoc(R1, "bin", siteW, "B-01");
});
await rejects("a code is used once per shop, whatever the case", () => saveLoc(R1, "bin", siteW, "a-01"));
await rejects("a shelf spot needs a site", () => saveLoc(R1, "bin", null, "C-01"));
await rejects("a cashier cannot make places", () => saveLoc(R2, "bin", siteW, "C-02"));
await ok("another shop cannot see the places", async () =>
  eq((await as(B, "select count(*) n from locations where shop_id = $1", [shopR])).rows[0].n, 0, "seen"));
await rejects("places cannot be written directly", () =>
  as(R1, "insert into item_places (shop_id, item_id, location_id, qty) values ($1, $2, $3, 1)", [shopR, lItem, binA]));
await ok("receiving into a shelf spot: the place holds it, and the movement names it", async () => {
  await placeAdjust(R1, 10, "lc-in-0001", binA);
  await placeAdjust(R1, 10, "lc-in-0001", binA); // sent again by the offline queue
  await placeAdjust(R1, 6, "lc-in-0002", binB);
  await placeAdjust(R1, 4, "lc-in-0003", null); // no place: Not placed
  eq(await stockOf(lItem), 20, "qty");
  eq(await placesOf(), "A-01=10,B-01=6", "places");
  const m = await one(R1, "select l.code from movements m join locations l on l.id = m.location_id where m.item_id = $1 order by m.created_at, m.id limit 1", [lItem]);
  eq(m.code, "A-01", "movement place");
  eq((await one(R1, "select count(*) n from movements where item_id = $1 and location_id is null", [lItem])).n, 1, "no place, no name");
});
await ok("out with no place leaves Not placed first, then the fullest place", async () => {
  await placeAdjust(R1, -5, "lc-out-0001", null, false, "damaged");
  eq(await stockOf(lItem), 15, "qty");
  eq(await placesOf(), "A-01=9,B-01=6", "4 not placed, then 1 from A-01");
});
await ok("out from a named place comes off that place", async () => {
  await placeAdjust(R1, -7, "lc-out-0002", binB, false, "damaged");
  await placeAdjust(R1, -7, "lc-out-0002", binB, false, "damaged"); // sent again
  eq(await stockOf(lItem), 8, "qty");
  eq(await placesOf(), "A-01=8", "6 from B-01, then 1 from A-01");
});
await ok("a sale trims the places too", async () => {
  await sellR(R1, "lc-sale-0001", [{ item_id: lItem, qty: 3 }]);
  eq(await placesOf(), "A-01=5", "places");
});
await ok("an offline sale below zero empties the places", async () => {
  await placeAdjust(R1, -9, "lc-out-0003", null, true, "damaged");
  eq(await stockOf(lItem), -4, "qty");
  eq(await placesOf(), "", "places");
});
await ok("receiving into a place is capped by the stock there is", async () => {
  await placeAdjust(R1, 6, "lc-in-0004", binA); // -4 + 6 = 2
  eq(await placesOf(), "A-01=2", "places");
});
await ok("a write-off trims the places", async () => {
  const exp = "2020-01-01";
  await one(
    R1,
    "select adjust_stock($1, 3::numeric, 'scan', $2::date, 'lc-in-0005', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, $3::uuid) q",
    [lItem, exp, binB],
  );
  eq(await placesOf(), "A-01=2,B-01=3", "before");
  await one(R1, "select write_off_expiry($1, $2::date, null::numeric, 'expired', 'lc-wo-0001', null::timestamptz, 'expired'::text, null::text) q", [lItem, exp]);
  eq(await stockOf(lItem), 2, "qty");
  eq(await placesOf(), "A-01=2", "3 written off, taken from the fullest place");
});
await rejects("a place of another shop is refused", async () => placeAdjust(R1, 1, "lc-in-0006", await mainOf(shopA)));
await rejects("a place holding stock cannot be retired", () => as(R1, "select retire_location($1)", [binA]));
await rejects("a site with shelf spots cannot be retired", () => as(R1, "select retire_location($1)", [siteW]));
await ok("an empty place is retired, and its code is free again", async () => {
  await as(R1, "select retire_location($1)", [binB]);
  await saveLoc(R1, "bin", siteW, "B-01");
});
await ok("the app from before 032 (14 arguments) still works, and its stock out still trims places", async () => {
  await one(R1, "select adjust_stock($1, -1::numeric, 'scan', null::date, 'lc-old-0001', null::timestamptz, false, 'damaged'::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text) q", [lItem]);
  eq(await placesOf(), "A-01=1", "places");
});
await ok("boxes received into a place", async () => {
  const pk = (await one(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Crate', 12, 'LC-CRATE') returning id", [shopR, lItem])).id;
  await as(R1, "select receive_pack($1, 2::numeric, null::date, 'lc-box-0001', null::timestamptz, false, null::numeric, null::text, null::numeric, null::numeric, ''::text, $2::uuid)", [pk, binA]);
  eq(await placesOf(), "A-01=25", "24 more in A-01");
});
await ok("devices download places with the other changes", async () => {
  const c = await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR]);
  eq(c.c.locations.length >= 4, true, "locations");
  eq(c.c.item_places.length, 1, "item_places");
});
await ok("erasing the shop's data keeps a site Main", async () => {
  const s = (await one(B, "select create_shop('Shop E') id")).id;
  await one(B, "select save_location($1, null, 'site', null, 'X', '') id", [s]);
  await as(B, "select erase_shop_data($1)", [s]);
  eq((await one(B, "select string_agg(code, ',') c from locations where shop_id = $1", [s])).c, "MAIN", "codes");
});
await ok("what the app queues for stock (remote.js SEND) names exactly the newest functions' arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  const SPREAD = {
    "...costParams(a)": ["p_unit_cost", "p_cost_currency", "p_cost_orig", "p_cost_rate"],
    "...reasonParams(a)": ["p_reason", "p_reason_text"],
  };
  for (const [op, fn] of [["adjust", "adjust_stock"], ["box", "receive_pack"]]) {
    const m = new RegExp(String.raw`\n  ${op}: \(r, a\) =>\s*rpc\("${fn}", \{([\s\S]*?)\}\)`).exec(send);
    if (!m) throw new Error(`SEND.${op} not found`);
    const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
    for (const [s, ks] of Object.entries(SPREAD)) if (m[1].includes(s)) keys.push(...ks);
    const args = (await one(R1, "select proargnames from pg_proc where proname = $1 and has_function_privilege('authenticated', oid, 'execute') order by pronargs desc limit 1", [fn])).proargnames;
    eq(keys.sort().join(","), [...args].sort().join(","), fn);
  }
});

// ---------- 033: moving stock between places, orders through a place ----------
console.log("\nMoving stock between places, orders through a place (033)");
await applyMigration(db, "033_places_moves.sql");
const move = (user, from, to, qty, cid, it = lItem) =>
  as(user, "select move_stock($1, $2::uuid, $3::uuid, $4::numeric, $5::text, null::timestamptz)", [it, from, to, qty, cid]);
const binB2 = (await one(R1, "select id from locations where shop_id = $1 and code = 'B-01' and retired_at is null", [shopR])).id;
await ok("a move between shelf spots keeps the total, and is kept once", async () => {
  const before = await stockOf(lItem),
    moves = (await one(R1, "select count(*) n from movements where item_id = $1", [lItem])).n;
  await move(R1, binA, binB2, 10, "lc-mv-0001");
  await move(R1, binA, binB2, 10, "lc-mv-0001"); // sent again by the offline queue
  eq(await stockOf(lItem), before, "total");
  eq(await placesOf(), "A-01=15,B-01=10", "places");
  eq((await one(R1, "select count(*) n from movements where item_id = $1", [lItem])).n, moves, "no movement");
  const t = await one(R1, "select count(*) n, sum(qty) q from transfers where item_id = $1", [lItem]);
  eq(`${t.n}/${+t.q}`, "1/10", "one transfer");
});
await ok("a move to Not placed and back", async () => {
  await move(R1, binB2, null, 4, "lc-mv-0002");
  eq(await placesOf(), "A-01=15,B-01=6", "out of B-01");
  await move(R1, null, binB2, 4, "lc-mv-0003");
  eq(await placesOf(), "A-01=15,B-01=10", "back in");
});
await rejects("more than the place holds is refused", () => move(R1, binA, binB2, 16, "lc-mv-0004"));
await rejects("more than is Not placed is refused", () => move(R1, null, binA, 1, "lc-mv-0005"));
await rejects("the same place twice is refused", () => move(R1, binA, binA, 1, "lc-mv-0006"));
await rejects("a cashier cannot move stock", () => move(R2, binA, binB2, 1, "lc-mv-0007"));
await rejects("a place of another shop is refused for a move", async () => move(R1, binA, await mainOf(shopA), 1, "lc-mv-0008"));
await rejects("another shop cannot move this shop's stock", () => move(B, binA, binB2, 1, "lc-mv-0009"));
await ok("another shop cannot see the moves", async () =>
  eq((await as(B, "select count(*) n from transfers where shop_id = $1", [shopR])).rows[0].n, 0, "seen"));
await rejects("moves cannot be written directly", () =>
  as(R1, "insert into transfers (shop_id, item_id, qty) values ($1, $2, 1)", [shopR, lItem]));
const recvAt = (user, line, qty, loc, cid) =>
  as(
    user,
    "select receive_order_line($1, $2::numeric, null::date, null::text, null::numeric, null::text, null::numeric, null::numeric, $3::text, null::timestamptz, false, $4::uuid)",
    [line, qty, cid, loc],
  );
await ok("an order received into a place, and the movement names it", async () => {
  const o = await createOrder(R1, "in", [{ item_id: lItem, qty: 12 }]),
    line = (await lineOf(o, lItem)).id,
    before = await stockOf(lItem);
  await recvAt(R1, line, 12, binB2, "lc-or-0001");
  await recvAt(R1, line, 12, binB2, "lc-or-0001"); // sent again
  eq(await stockOf(lItem), before + 12, "qty");
  eq(await placesOf(), "A-01=15,B-01=22", "into B-01");
  eq((await one(R1, "select l.code from movements m join locations l on l.id = m.location_id where m.item_id = $1 and m.note = 'order' order by m.created_at desc limit 1", [lItem])).code, "B-01", "movement place");
});
await ok("an order shipped from a place leaves it first", async () => {
  const o = await createOrder(R1, "out", [{ item_id: lItem, qty: 5 }], "Customer"),
    line = (await lineOf(o, lItem)).id;
  await recvAt(R1, line, 5, binA, "lc-or-0002");
  eq(await placesOf(), "A-01=10,B-01=22", "out of A-01");
});
await ok("the app from before 033 (11 arguments) still receives orders", async () => {
  const o = await createOrder(R1, "in", [{ item_id: lItem, qty: 2 }]),
    before = await stockOf(lItem);
  await recvLine(R1, (await lineOf(o, lItem)).id, 2);
  eq(await stockOf(lItem), before + 2, "qty");
  eq(await placesOf(), "A-01=10,B-01=22", "Not placed");
});
await ok("devices download the moves", async () => {
  const c = (await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR])).c;
  eq(c.transfers.length, 3, "transfers");
});
await ok("what the app queues for moves and orders (remote.js SEND) names exactly the newest functions' arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  const SPREAD = { "...costParams(a)": ["p_unit_cost", "p_cost_currency", "p_cost_orig", "p_cost_rate"] };
  for (const [op, fn] of [["move", "move_stock"], ["recv", "receive_order_line"]]) {
    const m = new RegExp(String.raw`\n  ${op}: \(r, a\) =>\s*rpc\("${fn}", \{([\s\S]*?)\}\)`).exec(send);
    if (!m) throw new Error(`SEND.${op} not found`);
    const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
    for (const [s, ks] of Object.entries(SPREAD)) if (m[1].includes(s)) keys.push(...ks);
    const args = (await one(R1, "select proargnames from pg_proc where proname = $1 and has_function_privilege('authenticated', oid, 'execute') order by pronargs desc limit 1", [fn])).proargnames;
    eq(keys.sort().join(","), [...args].sort().join(","), fn);
  }
});

// ---------- 034: blocked batches ----------
console.log("\nBlocked batches (034)");
await applyMigration(db, "034_blocked_batches.sql");
const kItem = (await one(R1, "insert into items (shop_id, sku, name, price, kind) values ($1, 'BK-1', 'Milk', 6000, 'consumable') returning id", [shopR])).id;
const kAdjust = (user, delta, cid, { expiry = null, note = "scan", offline = false, reason = null } = {}) =>
  one(
    user,
    "select adjust_stock($1, $2::numeric, $3::text, $4::date, $5::text, null::timestamptz, $6, $7::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid) q",
    [kItem, delta, note, expiry, cid, offline, reason],
  );
const kLots = async () =>
  (await one(R1, "select string_agg(coalesce(expiry::text, batch) || '=' || qty::numeric::text || case when blocked_at is not null then '!' || block_reason else '' end, ',' order by expiry nulls last) s from lots where item_id = $1", [kItem])).s;
const block = (user, expiry, lot, reason, note = null) =>
  as(user, "select block_lot($1, $2::date, $3::uuid, $4::text, $5::text)", [kItem, expiry, lot, reason, note]);
const unblock = (user, expiry, lot) => as(user, "select unblock_lot($1, $2::date, $3::uuid)", [kItem, expiry, lot]);
await kAdjust(R1, 10, "bk-in-0001", { expiry: "2099-01-01" });
await kAdjust(R1, 5, "bk-in-0002", { expiry: "2099-06-01" });
await rejects("a cashier cannot block a batch", () => block(R2, "2099-01-01", null, "recalled"));
await rejects("another shop cannot block this shop's batch", () => block(B, "2099-01-01", null, "recalled"));
await rejects("an unknown block reason is refused", () => block(R1, "2099-01-01", null, "lunch"));
await rejects("'other' needs a note to block", () => block(R1, "2099-01-01", null, "other", "  "));
await rejects("anonymous cannot block", () => block(null, "2099-01-01", null, "recalled"));
await ok("the owner blocks one batch; the other is untouched", async () => {
  await block(R1, "2099-01-01", null, "recalled", " recall notice 12 ");
  eq(await kLots(), "2099-01-01=10!recalled,2099-06-01=5", "lots");
  const l = await one(R1, "select block_note, blocked_by from lots where item_id = $1 and expiry = '2099-01-01'", [kItem]);
  eq(`${l.block_note}/${l.blocked_by}`, `recall notice 12/${R1}`, "note and who");
});
await ok("a sale takes the good batch, even though the blocked one expires sooner", async () => {
  await sellR(R2, "bk-sale-0001", [{ item_id: kItem, qty: 4 }]);
  eq(await kLots(), "2099-01-01=10!recalled,2099-06-01=1", "lots");
});
await rejects("an online sale that needs the blocked batch is refused", () => sellR(R2, "bk-sale-0002", [{ item_id: kItem, qty: 3 }]));
await ok("the refusal says how many can be sold", async () => {
  const e = await sellR(R2, "bk-sale-0003", [{ item_id: kItem, qty: 3 }]).catch((x) => x);
  eq(/blocked stock: BK-1 has 1 that can be sold/.test(e.message), true, e.message);
});
await rejects("a sale of that batch by date is refused too", () => sellR(R2, "bk-sale-0004", [{ item_id: kItem, qty: 1, expiry: "2099-01-01" }]));
await ok("shipping out takes the good stock first", async () => eq((await kAdjust(R1, -1, "bk-out-0001", { note: "ship" })).q, 10, "qty"));
await rejects("shipping out the blocked batch is refused", () => kAdjust(R1, -1, "bk-out-0002", { note: "ship" }));
await rejects("'sell expired stock' does not unlock a blocked batch", async () => {
  await db.query("update settings set sell_expired = true where shop_id = $1", [shopR]);
  try {
    await sellR(R2, "bk-sale-0005", [{ item_id: kItem, qty: 1 }]);
  } finally {
    await db.query("update settings set sell_expired = false where shop_id = $1", [shopR]);
  }
});
await ok("a sale made offline goes through, flagged 'blocked'", async () => {
  const id = (await sellR(R2, "bk-sale-0006", [{ item_id: kItem, qty: 2 }], true)).id;
  eq(await kLots(), "2099-01-01=8!recalled", "lots");
  eq((await one(R1, "select flags from sales where id = $1", [id])).flags.includes("blocked"), true, "flag");
});
await ok("a count correction may reach the blocked batch", async () => {
  await kAdjust(R1, -1, "bk-cnt-0001", { note: "count", reason: "count" });
  eq(await kLots(), "2099-01-01=7!recalled", "lots");
});
await ok("unblocked, it sells again", async () => {
  await unblock(R1, "2099-01-01", null);
  await sellR(R2, "bk-sale-0007", [{ item_id: kItem, qty: 1 }]);
  eq(await kLots(), "2099-01-01=6", "lots");
});
await ok("a dated blocked batch is written off with 025's write-off", async () => {
  await block(R1, "2099-01-01", null, "damaged");
  await as(R1, "select write_off_expiry($1, '2099-01-01'::date, 6::numeric, 'written off', 'bk-wo-0001', null::timestamptz, 'damaged'::text)", [kItem]);
  eq(await kLots(), null, "no lots");
  eq(await stockOf(kItem), 0, "qty");
});
await ok("a no-date batch: blocked by id, then written off by id", async () => {
  await kAdjust(R1, 4, "bk-in-0003");
  const lot = (await db.query("insert into lots (shop_id, item_id, expiry, qty, batch) values ($1, $2, null, 4, 'L77') returning id", [shopR, kItem])).rows[0].id;
  await block(R1, null, lot, "hold");
  eq(await kLots(), "L77=4!hold", "blocked");
  const e = await sellR(R2, "bk-sale-0008", [{ item_id: kItem, qty: 1 }]).catch((x) => x);
  eq(/blocked stock/.test(e?.message), true, "the till refuses it");
  await as(R1, "select write_off_batch($1::uuid, 3::numeric, 'written off', 'bk-wo-0002', null::timestamptz, 'returned'::text)", [lot]);
  await as(R1, "select write_off_batch($1::uuid, 3::numeric, 'written off', 'bk-wo-0002', null::timestamptz, 'returned'::text)", [lot]); // sent again
  eq(await kLots(), "L77=1!hold", "one left");
  eq(await stockOf(kItem), 1, "qty");
  const m = await one(R1, "select batch, reason_code from movements where item_id = $1 order by created_at desc limit 1", [kItem]);
  eq(`${m.batch}/${m.reason_code}`, "L77/returned", "movement");
});
await rejects("a cashier cannot write off a batch without a reason", async () => {
  const lot = (await one(R1, "select id from lots where item_id = $1", [kItem])).id;
  await as(R2, "select write_off_batch($1::uuid, 1::numeric, 'written off', 'bk-wo-0003', null::timestamptz, null::text)", [lot]);
});
await ok("what the app queues for blocks and batch write-offs (remote.js SEND) names exactly the functions' arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  for (const [op, fn] of [["block", "block_lot"], ["unblock", "unblock_lot"], ["writeoffBatch", "write_off_batch"]]) {
    const m = new RegExp(String.raw`\n  ${op}: \(r, a\) =>\s*rpc\("${fn}", \{([\s\S]*?)\}\)`).exec(send);
    if (!m) throw new Error(`SEND.${op} not found`);
    const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
    if (m[1].includes("...reasonParams(a)")) keys.push("p_reason", "p_reason_text");
    const args = (await one(R1, "select proargnames from pg_proc where proname = $1 and has_function_privilege('authenticated', oid, 'execute')", [fn])).proargnames;
    eq(keys.sort().join(","), [...args].sort().join(","), fn);
  }
});
await ok("devices download the block with the batch", async () => {
  const c = (await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR])).c;
  const l = c.lots.find((x) => x.item_id == kItem);
  eq(`${l.block_reason}/${!!l.blocked_at}`, "hold/true", "lot");
});

// ---------- 035: customer returns ----------
console.log("\nCustomer returns (035)");
await applyMigration(db, "035_customer_returns.sql");
const tItem = (await one(R1, "insert into items (shop_id, sku, name, price, kind) values ($1, 'RT-1', 'Juice', 10000, 'consumable') returning id", [shopR])).id;
const tLots = async (id = tItem) =>
  (await one(R1, "select string_agg(coalesce(expiry::text, '-') || ':' || coalesce(batch, '') || '=' || qty::numeric::text, ',' order by expiry nulls last, batch) s from lots where item_id = $1", [id])).s;
await as(R1, "select adjust_stock($1, 3::numeric, 'scan', '2099-01-01'::date, 'rt-in-0001', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [tItem]);
await as(R1, "select set_lot_batch($1, '2099-01-01'::date, 'A1')", [tItem]);
await as(R1, "select adjust_stock($1, 10::numeric, 'scan', '2099-06-01'::date, 'rt-in-0002', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [tItem]);
// 5 juices at 10,000 with 5,000 off the receipt: 45,000 paid, 9,000 each
const sellT = (cid, lines, discount = 0, at = null, offline = false) =>
  one(R2, "select create_sale($1, $2, $3::jsonb, $4::numeric, 'cash', 1e6::numeric, $5::timestamptz, $6, null, $7) id", [
    shopR, cid, JSON.stringify(lines), discount, at, tillR, offline,
  ]);
await sellT("rt-sale-01", [{ item_id: tItem, qty: 5 }], 5000);
const ret = (user, sale, cid, lines, { method = "cash", reason = "changed_mind", text = null, at = null } = {}) =>
  one(user, "select return_sale($1, $2::text, $3::text, $4::jsonb, $5::text, $6::timestamptz, $7::text, $8::text) r", [
    shopR, sale, cid, JSON.stringify(lines), method, at, reason, text,
  ]);
await rejects("a cashier cannot take a return", () => ret(R2, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }]));
await rejects("another shop cannot take a return", () => ret(B, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }]));
await rejects("anonymous cannot take a return", () => ret(null, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }]));
await rejects("a return needs a reason", () => ret(R1, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }], { reason: null }));
await rejects("a void reason is not a return reason", () => ret(R1, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }], { reason: "duplicate" }));
await rejects("a product not on the sale is refused", () => ret(R1, "rt-sale-01", "rt-ret-0001", [{ item_id: rItem, qty: 1, restock: true }]));
await rejects("no receipt, no return", () => ret(R1, "rt-no-such-sale", "rt-ret-0001", [{ item_id: tItem, qty: 1, restock: true }]));
await ok("a manager takes back 2 of 5, back on the shelf: 18,000 given back", async () => {
  eq((await ret(R3, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 2, restock: true }])).r, 18000, "refund");
  eq(await stockOf(tItem), 10, "stock 8 + 2");
  // the sale took the 3 of batch A1 (sooner) and 2 of the later one: 2 go back to A1
  eq(await tLots(), "2099-01-01:A1=2,2099-06-01:=8", "lots");
  const m = await one(R1, "select note, type, qty::numeric::text q, batch, reason_code, sale_id from movements where item_id = $1 order by created_at desc, type limit 1", [tItem]);
  eq(`${m.note}/${m.type}/${m.q}/${m.batch}/${m.reason_code}/${m.sale_id}`, "return/in/2/A1/changed_mind/null", "movement");
  const r = await one(R1, "select count(*) n, sum(refund) s, bool_and(restock) k, min(created_by::text) who from returns where client_id = 'rt-ret-0001'");
  eq(`${r.n}/${r.s}/${r.k}/${r.who}`, `1/18000/true/${R3}`, "rows");
});
await ok("sent twice, it is done once", async () => {
  eq((await ret(R3, "rt-sale-01", "rt-ret-0001", [{ item_id: tItem, qty: 2, restock: true }])).r, 18000, "refund");
  eq(await stockOf(tItem), 10, "stock");
});
await rejects("never more than is left on the sale", () => ret(R1, "rt-sale-01", "rt-ret-0002", [{ item_id: tItem, qty: 4, restock: true }]));
await ok("the refusal says how many are left", async () => {
  const e = await ret(R1, "rt-sale-01", "rt-ret-0002", [{ item_id: tItem, qty: 4, restock: true }]).catch((x) => x);
  eq(/return more than sold: RT-1 has 3/.test(e.message), true, e.message);
});
await rejects("a sale with a return cannot be voided", () =>
  as(R1, "select void_sale_by_client($1, 'rt-sale-01', null::timestamptz, 'changed_mind'::text, null::text)", [shopR]));
await ok("the last 3, damaged (not back on the shelf): what is left of the 45,000, by transfer", async () => {
  eq((await ret(R1, "rt-sale-01", "rt-ret-0003", [{ item_id: tItem, qty: 3, restock: false }], { method: "transfer", reason: "damaged" })).r, 27000, "refund");
  eq(await stockOf(tItem), 10, "no stock back");
  eq(await tLots(), "2099-01-01:A1=2,2099-06-01:=8", "lots");
  const r = await one(R1, "select sum(qty)::numeric::text q, sum(refund) s, min(method) m from returns where client_id = 'rt-ret-0003'");
  eq(`${r.q}/${r.s}/${r.m}`, "3/27000/transfer", "rows");
  // they left from the later batch (the 1 left of A1, then 2 more): the rows say which
  eq((await one(R1, "select string_agg(coalesce(batch, expiry::text) || '=' || qty::numeric::text, ',' order by expiry) s from returns where client_id = 'rt-ret-0003'")).s, "A1=1,2099-06-01=2", "batches");
});
await rejects("nothing left to return", () => ret(R1, "rt-sale-01", "rt-ret-0004", [{ item_id: tItem, qty: 1, restock: true }]));
await ok("a refund split over batches still adds up", async () => {
  await sellT("rt-sale-02", [{ item_id: tItem, qty: 3 }], 1000); // 29,000: 9,666.67 each
  eq((await ret(R1, "rt-sale-02", "rt-ret-0005", [{ item_id: tItem, qty: 1, restock: true }])).r, 9667, "one");
  eq((await ret(R1, "rt-sale-02", "rt-ret-0006", [{ item_id: tItem, qty: 2, restock: true }])).r, 19333, "the rest");
});
await rejects("a voided sale cannot be returned", async () => {
  await sellT("rt-sale-03", [{ item_id: tItem, qty: 1 }]);
  await as(R1, "select void_sale_by_client($1, 'rt-sale-03', null::timestamptz, 'changed_mind'::text, null::text)", [shopR]);
  await ret(R1, "rt-sale-03", "rt-ret-0007", [{ item_id: tItem, qty: 1, restock: true }]);
});
await ok("a sale without returns can still be voided", async () =>
  eq((await one(R1, "select status from sales where client_id = 'rt-sale-03'")).status, "void", "status"));
await rejects("more than 7 days after the sale is too late", async () => {
  await sellT("rt-sale-04", [{ item_id: tItem, qty: 1 }], 0, new Date(Date.now() - 8 * 864e5).toISOString(), true);
  await ret(R1, "rt-sale-04", "rt-ret-0008", [{ item_id: tItem, qty: 1, restock: true }]);
});
await ok("6 days after is fine", async () => {
  await sellT("rt-sale-05", [{ item_id: tItem, qty: 1 }], 0, new Date(Date.now() - 6 * 864e5).toISOString(), true);
  eq((await ret(R1, "rt-sale-05", "rt-ret-0009", [{ item_id: tItem, qty: 1, restock: true }])).r, 10000, "refund");
});
await ok("a no-date batch comes back into a batch with its number", async () => {
  const u = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'RT-2', 'Soap', 4000) returning id", [shopR])).id;
  await as(R1, "select adjust_stock($1, 4::numeric, 'scan', null::date, 'rt-in-0003', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [u]);
  await db.query("insert into lots (shop_id, item_id, expiry, qty, batch) values ($1, $2, null, 4, 'L9')", [shopR, u]);
  await sellT("rt-sale-06", [{ item_id: u, qty: 4 }]);
  eq(await tLots(u), null, "all sold");
  await ret(R1, "rt-sale-06", "rt-ret-0010", [{ item_id: u, qty: 1, restock: true }]);
  eq(await tLots(u), "-:L9=1", "batch back");
  eq(await stockOf(u), 1, "stock");
});
await ok("what the app queues for a return (remote.js SEND) names exactly the function's arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  const m = /\n  return: \(r, a\) =>\s*rpc\("return_sale", \{([\s\S]*?)\}\)/.exec(send);
  if (!m) throw new Error("SEND.return not found");
  const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
  if (m[1].includes("...reasonParams(a)")) keys.push("p_reason", "p_reason_text");
  const args = (await one(R1, "select proargnames from pg_proc where proname = 'return_sale'")).proargnames;
  eq(keys.sort().join(","), [...args].sort().join(","), "return_sale");
});
await ok("devices download returns", async () => {
  const c = (await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR])).c;
  eq(c.returns.filter((x) => x.client_id == "rt-ret-0003").length, 2, "rows");
});
await ok("a member of another shop sees no returns", async () =>
  eq((await one(B, "select count(*) n from returns")).n, 0, "rows"));

// ---------- 036: check deliveries before they go into stock ----------
console.log("\nCheck deliveries (036)");
await applyMigration(db, "036_check_deliveries.sql");
const wItem = (await one(R1, "insert into items (shop_id, sku, name, price, kind, cost) values ($1, 'WT-1', 'Yogurt', 8000, 'consumable', 3000) returning id", [shopR])).id;
const hold = (user, cid, qty, { expiry = "2099-03-01", batch = "Y1", cost = null, party = "Dairy Co" } = {}) =>
  as(user, "select hold_delivery($1, $2::numeric, $3::date, $4::text, $5::numeric, null::text, null::numeric, null::numeric, $6::text, null::uuid, $7::text, null::timestamptz)", [
    wItem, qty, expiry, batch, cost, party, cid,
  ]);
const approve = (user, cid, good, reason = null, text = null) =>
  as(user, "select approve_delivery($1, $2::text, $3::numeric, $4::text, $5::text)", [shopR, cid, good, reason, text]);
const wRow = (cid) => one(R1, "select status, good::numeric::text g, reason, checked_by, unit_cost::numeric::text c, created_by from deliveries_waiting where client_id = $1", [cid]);
await ok("the setting is off by default and the owner can turn it on", async () => {
  eq((await one(R1, "select check_deliveries c from settings where shop_id = $1", [shopR])).c, false, "default");
  await as(R1, "update settings set check_deliveries = true where shop_id = $1", [shopR]);
  eq((await one(R1, "select check_deliveries c from settings where shop_id = $1", [shopR])).c, true, "on");
});
await ok("a cashier scans 24 onto the list: no stock yet, no cost kept", async () => {
  await hold(R2, "wt-hold-0001", 24, { cost: 2500 });
  await hold(R2, "wt-hold-0001", 24, { cost: 2500 }); // sent twice
  eq(await stockOf(wItem), 0, "stock");
  eq((await one(R1, "select count(*) n from deliveries_waiting where item_id = $1", [wItem])).n, 1, "one row");
  const r = await wRow("wt-hold-0001");
  eq(`${r.status}/${r.c}/${r.created_by}`, `waiting/null/${R2}`, "row");
});
await rejects("another shop cannot put goods on this shop's list", () => hold(B, "wt-hold-0002", 5));
await rejects("anonymous cannot put goods on the list", () => hold(null, "wt-hold-0002", 5));
await rejects("a list entry needs a quantity above zero", () => hold(R1, "wt-hold-0002", 0));
await rejects("a cashier cannot approve", () => approve(R2, "wt-hold-0001", 24));
await rejects("approving fewer than arrived needs a reason", () => approve(R1, "wt-hold-0001", 22));
await rejects("never more good than arrived", () => approve(R1, "wt-hold-0001", 25));
await ok("a manager approves 22 good, 2 damaged: 22 go into stock with their date and batch", async () => {
  await approve(R3, "wt-hold-0001", 22, "damaged");
  eq(await stockOf(wItem), 22, "stock");
  eq((await one(R1, "select batch, qty::numeric::text q from lots where item_id = $1 and expiry = '2099-03-01'", [wItem])).batch, "Y1", "batch");
  const m = await one(R1, "select note, qty::numeric::text q, party, created_by from movements where item_id = $1 and type = 'in'", [wItem]);
  eq(`${m.note}/${m.q}/${m.party}/${m.created_by}`, `scan/22/Dairy Co/${R3}`, "movement");
  const r = await wRow("wt-hold-0001");
  eq(`${r.status}/${r.g}/${r.reason}/${r.checked_by}`, `done/22/damaged/${R3}`, "row");
});
await ok("approved twice, it goes in once", async () => {
  await approve(R1, "wt-hold-0001", 22, "damaged");
  eq(await stockOf(wItem), 22, "stock");
});
await ok("the owner's delivery keeps its cost, which the approval averages in", async () => {
  await hold(R1, "wt-hold-0003", 10, { cost: 2000, batch: null, expiry: "2099-04-01" });
  eq((await wRow("wt-hold-0003")).c, "2000", "kept");
  await approve(R1, "wt-hold-0003", 10);
  eq(await stockOf(wItem), 32, "stock");
  eq((await wRow("wt-hold-0003")).reason, null, "all good: no reason");
});
await ok("all rejected: nothing goes into stock", async () => {
  await hold(R1, "wt-hold-0004", 6);
  await approve(R1, "wt-hold-0004", 0, "other", "smelled off");
  eq(await stockOf(wItem), 32, "stock");
  eq((await one(R1, "select reason_text from deliveries_waiting where client_id = 'wt-hold-0004'")).reason_text, "smelled off", "why");
});
await ok("what the app queues (remote.js SEND) names exactly the functions' arguments", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/data/remote.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const send = src.slice(src.indexOf("const SEND = {"), src.indexOf("\n};", src.indexOf("const SEND = {")));
  for (const [op, fn] of [["hold", "hold_delivery"], ["approve", "approve_delivery"]]) {
    const m = new RegExp(String.raw`\n  ${op}: \(r, a\) =>\s*rpc\("${fn}", \{([\s\S]*?)\}\)`).exec(send);
    if (!m) throw new Error(`SEND.${op} not found`);
    const keys = [...m[1].matchAll(/(p_\w+):/g)].map((x) => x[1]);
    if (m[1].includes("...reasonParams(a)")) keys.push("p_reason", "p_reason_text");
    if (m[1].includes("...costParams(a)")) keys.push("p_unit_cost", "p_cost_currency", "p_cost_orig", "p_cost_rate");
    const args = (await one(R1, "select proargnames from pg_proc where proname = $1", [fn])).proargnames;
    eq(keys.sort().join(","), [...args].sort().join(","), fn);
  }
});
await ok("devices download the list", async () => {
  const c = (await one(R1, "select sync_changes($1, now() - interval '1 hour') c", [shopR])).c;
  eq(c.deliveries_waiting.filter((x) => x.item_id == wItem).length, 3, "rows");
});
await ok("a member of another shop sees nothing on the list", async () =>
  eq((await one(B, "select count(*) n from deliveries_waiting")).n, 0, "rows"));


// ---------- 037: staff names for the reports, deliveries checked lately ----------
console.log("\nStaff names, deliveries checked lately (037)");
await db.exec(`update auth.users set email = 'owner@r.la' where id = '${R1}'; update auth.users set email = 'cash@r.la' where id = '${R2}'; update auth.users set email = 'boss2@r.la' where id = '${R3}'`);
// someone who scanned a delivery and has left the shop since, before 037
const G = "00000000-0000-0000-0000-0000000003c7";
await db.exec(`insert into auth.users values ('${G}', 'gone@r.la'); insert into members values ('${shopR}', '${G}', 'cashier')`);
await hold(G, "wt-gone-0001", 1);
await db.exec(`delete from members where user_id = '${G}'`);
await applyMigration(db, "037_staff_names.sql");
const names = async (user, shop = shopR) => (await one(user, "select staff_names($1) n", [shop])).n;
await ok("the owner and a manager get every name, with the role", async () => {
  const o = await names(R1);
  eq(o.filter((x) => !x.left_at).map((x) => x.email + ":" + x.role).sort().join(","), "boss2@r.la:staff,cash@r.la:cashier,owner@r.la:owner", "owner sees");
  eq((await names(R3)).length, o.length, "manager sees the same");
});
await rejects("a cashier can't read the names", () => names(R2));
await rejects("another shop can't read them", () => names(B));
await rejects("nobody reads the table itself", () => as(R1, "select * from staff_names"));
await ok("someone who leaves keeps their name, marked as left; coming back clears it", async () => {
  await as(R1, "select remove_member($1, $2)", [shopR, R2]);
  const g = (await names(R1)).find((x) => x.user_id == R2);
  eq(g?.email, "cash@r.la", "name kept");
  eq(!!g?.left_at, true, "left");
  await db.exec(`insert into members values ('${shopR}', '${R2}', 'cashier')`);
  eq((await names(R1)).find((x) => x.user_id == R2).left_at, null, "back");
});
await ok("a new shop's owner is named at once", async () => {
  const s2 = (await one(R3, "select create_shop('Shop R3') id")).id;
  eq((await names(R3, s2)).map((x) => x.email).join(), "boss2@r.la", "owner");
});
await ok("someone found only in the shop's records is named, marked as left", async () => {
  const g = (await names(R1)).find((x) => x.user_id == G);
  eq(g?.email + " " + !!g?.left_at, "gone@r.la true", "former");
});
await ok("a delivery scanned 40 days ago and checked now comes down to the other devices", async () => {
  await hold(R1, "wt-old-0001", 2);
  await db.exec("update deliveries_waiting set created_at = now() - interval '40 days' where client_id = 'wt-old-0001'");
  const before = (await one(R1, "select now() - interval '1 second' t")).t;
  await approve(R1, "wt-old-0001", 2);
  const c = (await one(R1, "select sync_changes($1, $2) c", [shopR, before])).c;
  eq(c.deliveries_waiting.filter((x) => x.client_id == "wt-old-0001").map((x) => x.status).join(), "done", "in the delta");
});

// ---------- 038: the plans become Plus, Pro and Max ----------
console.log("\nPlus, Pro and Max (038)");
// a request made before 038, at the old Minimart price, still waiting
const oldPay = await one(R1, "select * from request_payment($1, 'mini', 1)", [shopR]);
await applyMigration(db, "038_plus_pro_max.sql");
await ok("the plans on sale are Plus, Pro and Max, with their prices and limits", async () => {
  const r = (await as(R2, "select code, price_kip, max_tills, max_items, max_staff, max_photos from plans where active order by sort")).rows;
  eq(
    r.map((p) => [p.code, p.price_kip, p.max_tills, p.max_items, p.max_staff, p.max_photos].join(":")).join(),
    "plus:350000:1:2000:3:500,pro:450000:4:10000:10:3000,max:500000:10:25000:30:10000",
    "plans",
  );
});
await rejects("Small shop can no longer be bought", () => as(R1, "select request_payment($1, 'small', 1)", [shopR]));
await rejects("Minimart can no longer be bought", () => as(R1, "select request_payment($1, 'mini', 1)", [shopR]));
await ok("a request made before 038 at the old price can still be approved", async () => {
  eq(oldPay.amount_kip, 250000, "old price");
  await as(Z, "select approve_payment($1)", [oldPay.id]);
  eq((await raw("select max_tills m from shops where id = $1", [shopR])).m, 4, "Minimart tills");
});
await ok("paying for Max charges its price and gives the shop Max's limits", async () => {
  const p = await one(R1, "select * from request_payment($1, 'max', 2)", [shopR]);
  eq(p.amount_kip, 1000000, "two months");
  await as(Z, "select approve_payment($1)", [p.id]);
  const s = await raw("select max_tills, max_items, max_staff, max_photos from shops where id = $1", [shopR]);
  eq([s.max_tills, s.max_items, s.max_staff, s.max_photos].join(), "10,25000,30,10000", "limits");
});

console.log("\nManager PIN (039)");
await applyMigration(db, "039_manager_pin.sql");
// shop R: R1 owner, R2 cashier; P2 a manager there. Passwords as Supabase keeps them (bcrypt).
const P2 = "00000000-0000-0000-0000-0000000003c2";
await db.exec(`insert into auth.users values ('${P2}')`);
await db.exec(`insert into members values ('${shopR}', '${P2}', 'staff')`);
await db.exec(`update auth.users set encrypted_password = extensions.crypt('owner-pass-1', extensions.gen_salt('bf')) where id = '${R1}'`);
await db.exec(`update auth.users set encrypted_password = extensions.crypt('manager-pass-1', extensions.gen_salt('bf')) where id = '${P2}'`);
const setPin = async (user, password, salt = "s") =>
  (await one(user, "select set_my_pin($1, $2, $3, 200000) r", [password, salt.padEnd(24, "s"), "h".repeat(44)])).r;
await ok("the setting is off by default, with no amount", async () => {
  const s = await raw("select pin_on, pin_over from settings where shop_id = $1", [shopR]);
  eq(`${s.pin_on} ${s.pin_over}`, "false null", "defaults");
});
await ok("the owner switches it on and sets the amount", async () => {
  await as(R1, "update settings set pin_on = true, pin_over = 500000 where shop_id = $1", [shopR]);
  const s = await raw("select pin_on, pin_over from settings where shop_id = $1", [shopR]);
  eq(`${s.pin_on} ${s.pin_over}`, "true 500000", "saved");
});
await ok("a manager can't switch it off", async () => {
  await as(P2, "update settings set pin_on = false where shop_id = $1", [shopR]).catch(() => {});
  eq((await raw("select pin_on from settings where shop_id = $1", [shopR])).pin_on, true, "still on");
});
await rejects("a negative amount is refused", () => as(R1, "update settings set pin_over = -1 where shop_id = $1", [shopR]));
await ok("a PIN is set only with the right account password", async () => {
  eq(await setPin(P2, "not-my-password"), "wrong", "wrong password");
  eq((await raw("select count(*) n from user_pins where user_id = $1", [P2])).n, 0, "nothing saved");
  eq(await setPin(P2, "manager-pass-1", "manager"), "ok", "right password");
  eq(await setPin(R1, "owner-pass-1", "owner"), "ok", "the owner too");
  eq((await as(P2, "select count(*) n from user_pins")).rows[0].n, 1, "each reads only their own");
  eq((await as(R2, "select count(*) n from user_pins")).rows[0].n, 0, "the cashier sees none");
});
await rejects("nobody writes a PIN directly, even their own", () =>
  as(P2, "insert into user_pins (user_id, salt, hash, iterations) values ($1, $2, $3, 200000)", [P2, "x".repeat(24), "h".repeat(44)]));
await rejects("nor changes it directly", () => as(P2, "update user_pins set hash = $1 where user_id = $2", ["z".repeat(44), P2]));
await rejects("nor deletes it directly", () => as(P2, "delete from user_pins where user_id = $1", [P2]));
await ok("set_my_pin changes only the caller's own PIN", async () => {
  // R2 (no password at all) can't set anything, and never touches P2's row
  eq(await setPin(R2, "manager-pass-1"), "wrong", "R2 refused");
  eq((await raw("select salt from user_pins where user_id = $1", [P2])).salt.startsWith("manager"), true, "P2 unchanged");
});
await rejects("visitors can't read PINs", () => as(null, "select * from user_pins"));
await rejects("visitors can't set a PIN", () => as(null, "select set_my_pin('x', $1, $2, 200000)", ["s".repeat(24), "h".repeat(44)]));
await ok("5 wrong passwords lock it for 15 minutes, even the right one", async () => {
  const L = "00000000-0000-0000-0000-0000000003c3";
  await db.exec(`insert into auth.users values ('${L}', null, extensions.crypt('lock-pass-1', extensions.gen_salt('bf')))`);
  for (let i = 1; i <= 4; i++) eq(await setPin(L, "guess" + i), "wrong", "try " + i);
  eq(await setPin(L, "guess5"), "locked", "the 5th locks");
  eq(await setPin(L, "lock-pass-1"), "locked", "the right one waits too");
  await db.exec(`update pin_password_tries set locked_until = now() - interval '1 second' where user_id = '${L}'`);
  eq(await setPin(L, "lock-pass-1"), "ok", "after the wait");
});
await rejects("nobody reads the wrong-try counts", () => as(P2, "select * from pin_password_tries"));
await ok("the owner sees when each member's PIN was set", async () => {
  const r = (await as(R1, "select user_id, set_at from shop_pins($1) order by user_id", [shopR])).rows;
  eq(r.map((x) => x.user_id).sort().join(), [R1, P2].sort().join(), "owner and manager");
  eq(r.every((x) => x.set_at), true, "with the time");
});
await rejects("a manager can't see them", () => as(P2, "select * from shop_pins($1)", [shopR]));
await rejects("a cashier can't see them", () => as(R2, "select * from shop_pins($1)", [shopR]));
await rejects("another shop's owner can't see them", () => as(B, "select * from shop_pins($1)", [shopR]));
await rejects("a cashier can't reset a PIN", () => as(R2, "select reset_pin($1, $2)", [shopR, P2]));
await rejects("a manager can't reset the owner's PIN", () => as(P2, "select reset_pin($1, $2)", [shopR, R1]));
await rejects("another shop's owner can't reset it", () => as(B, "select reset_pin($1, $2)", [shopB, P2]));
await ok("the owner resets a manager's PIN", async () => {
  await as(R1, "select reset_pin($1, $2)", [shopR, P2]);
  eq((await raw("select count(*) n from user_pins where user_id = $1", [P2])).n, 0, "gone");
  eq((await raw("select count(*) n from user_pins where user_id = $1", [R1])).n, 1, "the owner's own PIN kept");
});

// ---------- 040: the 027, 029 and 031 versions are closed ----------
console.log("\nOld versions closed (040)");
await applyMigration(db, "040_close_old_versions.sql");
const cPack = (await one(R1, "insert into packs (shop_id, item_id, name, size, barcode) values ($1, $2, 'Case', 6, 'LC-CASE') returning id", [shopR, lItem])).id;
const OLD40 = [
  ["adjust_stock 13 args (027)", "select adjust_stock($1, 1::numeric, 'scan', null::date, 'o40-0001', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric)", [lItem]],
  ["adjust_stock 14 args (031)", "select adjust_stock($1, 1::numeric, 'scan', null::date, 'o40-0002', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text)", [lItem]],
  ["receive_pack 10 args (027)", "select receive_pack($1, 1::numeric, null::date, 'o40-0003', null::timestamptz, false, null::numeric, null::text, null::numeric, null::numeric)", [cPack]],
  ["receive_pack 11 args (031)", "select receive_pack($1, 1::numeric, null::date, 'o40-0004', null::timestamptz, false, null::numeric, null::text, null::numeric, null::numeric, ''::text)", [cPack]],
];
for (const [name, sql, args] of OLD40) await denied(`${name} is refused`, () => as(R1, sql, args));
{
  const o = await createOrder(R1, "in", [{ item_id: lItem, qty: 4 }]),
    line = (await lineOf(o, lItem)).id;
  await denied("receive_order_line 11 args (029) is refused", () => recvLine(R1, line, 4, { cid: "o40-0005" }));
  await ok("the newest versions still work", async () => {
    const before = await stockOf(lItem);
    await placeAdjust(R1, 2, "n40-0001", binA);
    await placeAdjust(R1, -1, "n40-0002", null, false, "damaged");
    await as(R1, "select receive_pack($1, 1::numeric, null::date, 'n40-0003', null::timestamptz, false, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [cPack]);
    await recvAt(R1, line, 4, null, "n40-0004");
    eq(await stockOf(lItem), before + 2 - 1 + 6 + 4, "qty");
    eq(await statusOf(o), "done", "order received");
  });
}
await ok("an approved delivery still adds stock (it calls adjust_stock inside)", async () => {
  const before = await stockOf(wItem);
  await hold(R1, "wt-hold-0040", 3);
  await approve(R1, "wt-hold-0040", 3);
  eq(await stockOf(wItem), before + 3, "qty");
});
await ok("a count still works", async () => eq(+(await one(R1, "select set_stock($1, 7) q", [lItem])).q, 7, "qty"));

console.log("\nReview fixes (041)");
await applyMigration(db, "041_review_fixes.sql");
await denied("set_stock is closed: lowering stock needs a reason (adjust_stock)", () => as(R1, "select set_stock($1, 5)", [lItem]));
await denied("a manager can't use set_stock either", () => as(R3, "select set_stock($1, 5)", [lItem]));
const itemCost = async (id) => +(await one(R1, "select cost from items where id = $1", [id])).cost;
await ok("a manager approves the owner's costed delivery: stock in, cost averaged", async () => {
  const before = await stockOf(wItem),
    c0 = await itemCost(wItem);
  await hold(R1, "r41-hold-0001", 5, { cost: c0 + 1000, batch: null, expiry: "2099-06-01" });
  await approve(R3, "r41-hold-0001", 5);
  eq(await stockOf(wItem), before + 5, "stock");
  if (!((await itemCost(wItem)) > c0)) throw new Error("cost not averaged in");
});
await ok("a manager's own cost is dropped: stock in, cost unchanged", async () => {
  const before = await stockOf(wItem),
    c0 = await itemCost(wItem);
  await hold(R3, "r41-hold-0002", 4, { cost: 1, batch: null, expiry: "2099-06-01" });
  await approve(R3, "r41-hold-0002", 4);
  eq(await stockOf(wItem), before + 4, "stock");
  eq(await itemCost(wItem), c0, "cost");
});
await rejects("a manager still can't receive at a cost directly", () =>
  as(R3, "select adjust_stock($1, 1::numeric, 'scan', null::date, 'r41-0003', null::timestamptz, false, null::text, null::text, 500::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [wItem]));
{
  const tea = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'TEA-41', 'Tea', 8000) returning id", [shopR])).id;
  const offR = (cid, price, no) =>
    one(R2, "select create_sale($1, $2, $3::jsonb, 0, 'cash', 1e9, $4::timestamptz, $5, $6, true) id", [
      shopR, cid, JSON.stringify([{ item_id: tea, qty: 1, price }]), new Date(Date.now() - 5 * 60e3).toISOString(), tillR, no,
    ]);
  await rejects("an offline sale at a made-up price (1 kip) is refused", () => offR("r41-off-0001", 1, 9001));
  await ok("an offline sale at the price it has now goes through", () => offR("r41-off-0002", 8000, 9002));
  await ok("after a price change, an offline sale at the old price still goes through, flagged", async () => {
    await as(R1, "update items set price = 9000 where id = $1", [tea]);
    const s = await offR("r41-off-0003", 8000, 9003);
    const f = (await one(R1, "select flags from sales where id = $1", [s.id])).flags;
    if (!f.includes("price_changed")) throw new Error("not flagged: " + f);
  });
  await rejects("a price it never had is still refused after the change", () => offR("r41-off-0004", 8500, 9004));
  await denied("nobody reads the price history", () => as(R2, "select * from price_history"));
  await ok("a product with a pack and a priced batch can still be deleted", async () => {
    const x = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'DEL-41', 'Gone', 5000) returning id", [shopR])).id;
    await as(R1, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'Box', 6, 27000)", [shopR, x]);
    await as(R1, "select adjust_stock($1, 2::numeric, 'in', '2099-02-01'::date, 'r41-del-0001', null::timestamptz, false, null::text, null::text, null::numeric, null::text, null::numeric, null::numeric, ''::text, null::uuid)", [x]);
    await db.query("update lots set price = 4000 where item_id = $1", [x]); // as the expiring-price function would
    await as(R1, "delete from items where id = $1", [x]);
    eq((await one(R1, "select count(*)::int n from items where id = $1", [x])).n, 0, "deleted");
  });
  await ok("a whole shop with packs can still be erased", async () => {
    const s = (await one(R1, "select create_shop('Shop 41') id")).id;
    const x = (await one(R1, "insert into items (shop_id, sku, name, price) values ($1, 'E-41', 'Erase me', 5000) returning id", [s])).id;
    await as(R1, "insert into packs (shop_id, item_id, name, size, price) values ($1, $2, 'Box', 6, 27000)", [s, x]);
    await db.query("delete from shops where id = $1", [s]);
    eq((await db.query("select count(*)::int n from shops where id = $1", [s])).rows[0].n, 0, "erased");
  });
}

console.log("\nError reports (042)");
await applyMigration(db, "042_client_errors.sql");
{
  const report = (user, shop, msg) =>
    as(user, "select report_error($1, 'v1', '#pos', $2, 'at x (index.js:1)', 'test browser')", [shop, msg]);
  const rowsOf = (msg) => db.query("select shop_id, times from client_errors where message = $1", [msg]).then((r) => r.rows);
  await ok("a member's error is stored with their shop", async () => {
    await report(B, shopB, "e42 boom");
    const r = await rowsOf("e42 boom");
    eq(r.length, 1, "rows");
    eq(r[0].shop_id, shopB, "shop");
  });
  await ok("an error naming a shop they aren't in is stored with no shop", async () => {
    await report(B, shopA, "e42 other shop");
    eq((await rowsOf("e42 other shop"))[0].shop_id, null, "shop");
  });
  await ok("the same message again adds to the count, no new row", async () => {
    await report(B, shopB, "e42 boom");
    const r = await rowsOf("e42 boom");
    eq(r.length, 1, "rows");
    eq(r[0].times, 2, "times");
  });
  await ok("after 50 new messages in a day, more are ignored without an error", async () => {
    for (let i = 0; i < 60; i++) await report(B, shopB, "e42 flood " + i);
    eq((await db.query("select count(*)::int n from client_errors where user_id = $1", [B])).rows[0].n, 50, "rows");
  });
  await ok("rows older than 30 days are cleared", async () => {
    await db.query("update client_errors set at = now() - interval '40 days', last_at = now() - interval '40 days' where message = 'e42 other shop'");
    await report(A, shopA, "e42 trigger cleanup");
    eq((await rowsOf("e42 other shop")).length, 0, "old row");
  });
  await rejects("signed out, nobody can report", () => report(null, null, "e42 anon"));
  await denied("nobody reads the table directly", () => as(B, "select * from client_errors"));
  await denied("nobody writes the table directly", () => as(B, "insert into client_errors (message) values ('x')"));
  await rejects("a shop owner can't list app errors", () => as(B, "select * from admin_errors()"));
  await ok("a Rapide admin sees them, with shop and email", async () => {
    const r = await one(Z, "select shop_name, user_email, times from admin_errors() where message = 'e42 boom'");
    eq(r.shop_name, "Shop B", "shop");
    eq(r.times, 2, "times");
  });
}

console.log("\nPayments for the owner only (043)");
await applyMigration(db, "043_owner_payments.sql");
{
  // Shop K: owner O, manager M, cashier F. B owns another shop; Z is a Rapide admin.
  // F was removed from shop K earlier (021's checks): back in, as a cashier.
  await as(F, "select join_shop($1)", [(await one(O, "select create_invite($1, 'cashier') c", [shopK])).c]);
  const pay = await one(O, "select id from request_payment($1, 'plus', 1)", [shopK]);
  const seen = async (user) => (await one(user, "select count(*)::int n from payments where id = $1", [pay.id])).n;
  await ok("the owner sees the shop's payment", async () => eq(await seen(O), 1, "owner"));
  await ok("a manager doesn't", async () => eq(await seen(M), 0, "manager"));
  await ok("a cashier doesn't", async () => eq(await seen(F), 0, "cashier"));
  await ok("another shop's owner doesn't", async () => eq(await seen(B), 0, "other shop"));
  await ok("a Rapide admin still does, to check it", async () => eq(await seen(Z), 1, "admin"));
}

console.log("\nCosts off cashier phones (044)");
await applyMigration(db, "044_cashier_no_cost.sql");
await ok("044 runs twice without an error", () => applyMigration(db, "044_cashier_no_cost.sql"));
{
  // Shop K: owner O, manager M, cashier F; B is in another shop. Costs set
  // straight in the tables (as the database owner), on rows of all four kinds.
  const READ = ["items", "movements", "order_lines", "deliveries_waiting"];
  const costs = {
    items: "cost = 7000, cost_orig = 200, cost_currency = 'THB'",
    other: "unit_cost = 7000, cost_orig = 200, cost_currency = 'THB', cost_rate = 35",
  };
  await as(O, "select create_order($1, gen_random_uuid(), 'in', 'Supplier K', $2::jsonb, null::timestamptz)", [
    shopK,
    JSON.stringify([{ item_id: kSoap, qty: 5, unit_cost: 4000 }]),
  ]);
  await as(O, "update settings set check_deliveries = true where shop_id = $1", [shopK]);
  await as(O, "select hold_delivery($1, 3::numeric, null::date, null::text, 4000::numeric, null::text, null::numeric, null::numeric, 'Supplier K', null::uuid, 'k-cost-hold-1', null::timestamptz)", [kSoap]);
  await db.exec("reset role; select set_config('request.jwt.claim.sub', '', false)"); // no user: the guards let the owner of the database through
  for (const t of READ) {
    const n = (await db.query(`update ${t} set ${t == "items" ? costs.items : costs.other} where shop_id = $1`, [shopK])).affectedRows;
    if (!n) throw new Error(`shop K has no ${t} to test with`);
  }
  // A row that still shows a cost.
  const costly = (t) =>
    t == "items"
      ? "cost > 0 or cost_orig is not null or cost_currency <> 'LAK'"
      : "unit_cost is not null or cost_orig is not null or cost_currency is not null or cost_rate is not null";
  const count = async (user, sql, params) => (await one(user, sql, params)).n;
  for (const t of READ) {
    await ok(`${t}_read: a cashier gets every row, with no cost`, async () => {
      eq(await count(F, `select count(*)::int n from ${t}_read where shop_id = $1`, [shopK]),
        await count(O, `select count(*)::int n from ${t} where shop_id = $1`, [shopK]), "rows");
      eq(await count(F, `select count(*)::int n from ${t}_read where ${costly(t)}`), 0, "rows with a cost");
    });
    await ok(`${t}_read: the owner and a manager get the real costs`, async () => {
      const all = await count(O, `select count(*)::int n from ${t} where shop_id = $1`, [shopK]);
      eq(await count(O, `select count(*)::int n from ${t}_read where shop_id = $1 and (${costly(t)})`, [shopK]), all, "owner");
      eq(await count(M, `select count(*)::int n from ${t}_read where shop_id = $1 and (${costly(t)})`, [shopK]), all, "manager");
    });
    await ok(`${t}_read: another shop sees none of shop K`, async () =>
      eq(await count(B, `select count(*)::int n from ${t}_read where shop_id = $1`, [shopK]), 0, "rows"));
    await rejects(`${t}_read: not for anonymous`, () => as(null, `select count(*) from ${t}_read`));
    await ok(`${t}_read has the same columns as ${t}`, async () => {
      const cols = async (name) =>
        (await db.query("select string_agg(column_name, ',' order by ordinal_position) c from information_schema.columns where table_schema = 'public' and table_name = $1", [name])).rows[0].c;
      eq(await cols(`${t}_read`), await cols(t), "columns (a new column needs the view made again)");
    });
  }
  await ok("sync_changes: a cashier gets no cost, a manager does", async () => {
    const since = "2000-01-01";
    const got = async (user) => (await one(user, "select sync_changes($1, $2::timestamptz) c", [shopK, since])).c;
    const f = await got(F),
      m = await got(M);
    for (const t of READ) {
      if (!f[t].length) throw new Error(`no ${t} in the answer`);
      const priced = (rows) => rows.filter((r) => +r.cost > 0 || r.cost_orig != null || r.unit_cost != null || r.cost_rate != null).length;
      eq(priced(f[t]), 0, `cashier ${t} with a cost`);
      eq(priced(m[t]), m[t].length, `manager ${t} with a cost`);
    }
    eq(f.items[0].cost_currency, "LAK", "cashier's currency");
  });
  await ok("a change sends one cue per transaction, on cue:<shop>", async () => {
    const before = (await db.query("select count(*)::int n from realtime.messages where topic = $1", ["cue:" + shopK])).rows[0].n;
    await as(O, "update items set price = price + 1 where id in ($1, $2)", [kMilk, kSoap]);
    const after = (await db.query("select count(*)::int n, bool_and(payload = '{}' and event = 'cue' and private) clean from realtime.messages where topic = $1", ["cue:" + shopK])).rows[0];
    eq(after.n - before, 1, "messages for a 2-row change");
    eq(after.clean, true, "empty, private 'cue' messages");
  });
  const hears = async (user, topic) => {
    await db.query("select set_config('realtime.topic', $1, false)", [topic]);
    return count(user, "select count(*)::int n from realtime.messages");
  };
  await ok("the shop's members may hear its cue", async () => {
    if (!(await hears(F, "cue:" + shopK))) throw new Error("the cashier hears nothing");
    if (!(await hears(O, "cue:" + shopK))) throw new Error("the owner hears nothing");
  });
  await ok("another shop's user may not", async () => eq(await hears(B, "cue:" + shopK), 0, "messages"));
  await ok("a bad topic is refused, not an error", async () => eq(await hears(F, "cue:not-an-id"), 0, "messages"));
  await db.query("select set_config('realtime.topic', '', false)");
}

console.log(failures ? `\n${failures} FAILED` : "\nAll database checks passed");
process.exit(failures ? 1 : 0);
