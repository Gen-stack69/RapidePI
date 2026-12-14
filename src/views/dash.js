import { E, fmt, fmtIn, num } from "../lib/util.js";
import { CUR, SIGN, kipPer } from "../lib/rates.js";
import { t, tn, locale, lang } from "../i18n/index.js";
import { status } from "../lib/expiry.js";
import { dt } from "../lib/util.js";
import { saleNo, moveFlow } from "../data/apply.js";
import { reasonLabel, whoShort, whoOf, kinds, writeOffsIn } from "../lib/report.js";
import { errText } from "../i18n/index.js";
import * as store from "../data/store.js";
import { ic } from "../lib/icons.js";
import { waitingBoxes } from "../data/fields.js";

// What needs a person after work done offline: stock that went below zero,
// sales the server flagged, and queued work it refused.
function checks(s) {
  const neg = s.items.filter((i) => +i.qty < 0),
    // "imported" only says where a past sale came from: nothing to check.
    problems = (x) => (x.flags || []).filter((f) => f != "imported"),
    flagged = s.sales.filter((x) => x.status != "void" && problems(x).length),
    failed = s.failed || [];
  if (!neg.length && !flagged.length && !failed.length) return "";
  const what = (r) =>
    r.op == "sale"
      ? t("sync.op.sale", { n: r.args.till ? `${r.args.till}-${String(r.args.till_no).padStart(4, "0")}` : "" })
      : t("sync.op." + r.op, { sku: s.items.find((i) => i.id == r.args.item_id)?.sku ?? "" });
  return `<div class="card ts"><h3>${t("chk.title")}<small>${t("chk.sub")}</small></h3><table class="rt">${[
    ...neg.map(
      (i) =>
        `<tr><td><b>${E(i.sku)}</b> ${E(i.name)}</td><td class="bad">${num(i.qty)}</td><td>${t(
          "chk.below",
        )}</td><td class="act"><button class="g" data-act="countItem" data-id="${E(i.id)}">${t("chk.recount")}</button></td></tr>`,
    ),
    ...flagged.map(
      (x) =>
        `<tr><td><b>#${E(saleNo(x))}</b> ${dt(x.created_at)}</td><td>${fmt(x.total)}</td><td class="warn">${problems(x)
          .map((f) => t("chk.flag." + f))
          .join(", ")}</td><td class="act"><button class="g" data-act="posReceipt" data-id="${E(x.client_id)}">🧾</button></td></tr>`,
    ),
    ...failed.map(
      (r) =>
        `<tr><td><b>${E(what(r))}</b> ${dt(r.at)}</td><td colspan="2" class="bad">${E(
          errText(r.error?.code ? { code: r.error.code, params: r.error.params } : r.error?.message || ""),
        )}</td><td class="act"><button class="g" data-act="retryFailed" data-id="${E(r.id)}">${t(
          "sync.retry",
        )}</button> <button class="g" data-act="discardFailed" data-id="${E(r.id)}">${t("sync.discard")}</button></td></tr>`,
    ),
  ].join("")}</table></div>`;
}

// Boxes received before anyone counted what is inside one: not in stock yet.
// Counting one box puts every waiting box of that kind into stock.
function waiting(s) {
  const packs = s.packs
    .map((p) => ({ p, n: waitingBoxes(s.packReceipts, p.id), it: s.items.find((i) => i.id == p.item_id) }))
    .filter((x) => x.n && x.it);
  if (!packs.length) return "";
  return `<div class="card ts"><h3>${t("box.title")}<small>${t("box.sub")}</small></h3><table class="rt">${packs
    .map(
      ({ p, n, it }) =>
        `<tr><td><b>${E(it.sku)}</b> ${E(it.name)}</td><td class="warn">${t("box.row", { n: num(n), pack: E(p.name) })}</td><td class="act">${
          store.isOwner() || !+p.price ? `<button class="g" data-act="countPack" data-id="${E(p.id)}">${t("box.count")}</button>` : ""
        }</td></tr>`,
    )
    .join("")}</table></div>`;
}

// Which currency the money tiles show (this device only).
export const ui = { cur: "LAK" };
try {
  if (CUR.includes(localStorage.dashCur)) ui.cur = localStorage.dashCur;
} catch {}

// One tile: a link to the screen that deals with it.
const tile = (href, tone, icon, label, value, sub, cl = "") =>
  `<a class="card tile" href="#${href}"><i class="ic ${tone}">${ic(icon)}</i><span><span class="sh">${label}</span><b class="n ${cl}">${value}</b><small>${sub}</small></span></a>`;

// What makes the numbers below wrong until someone fixes it: products with no
// expiry date (counted as Expiry & waiting does: consumables with stock that
// has no date), cost or minimum, and (with a server) a device that can't sell.
// Each links to the screen where it is fixed. Nothing to fix: no box.
function attention(s) {
  const dated = s.lots.reduce((m, l) => m.set(l.item_id, (m.get(l.item_id) || 0) + +l.qty), new Map()),
    I = s.items,
    rows = [
      [I.filter((i) => i.kind == "consumable" && +i.qty > (dated.get(i.id) || 0)).length, "dash.attn.noDate", "dash.attn.addDates", "#exp"],
      [I.filter((i) => !(+i.cost > 0)).length, "dash.attn.noCost", "dash.attn.addCosts", "#inv"],
      [I.filter((i) => !(+i.min_qty > 0)).length, "dash.attn.noMin", "dash.attn.setMins", "#inv"],
      [store.configured && !store.myTill() ? 1 : 0, "dash.attn.noTill", "dash.attn.setTill", "#sys"],
    ].filter(([n]) => n);
  if (!rows.length) return "";
  return `<div class="card attn"><h3>${ic("alert")} ${t("dash.attn")}</h3><p>${t("dash.attn.sub")}</p><div class="grid">${rows
    .map(([n, what, fix, href]) => `<a href="${href}"><b>${num(n)}</b><span>${t(what)}</span><em>${t(fix)} →</em></a>`)
    .join("")}</div></div>`;
}

// Chrome has no Lao day names (it falls back to English).
const LO_DAYS = ["ອາທິດ", "ຈັນ", "ອັງຄານ", "ພຸດ", "ພະຫັດ", "ສຸກ", "ເສົາ"];

// Money for a chart axis: 2.5M, 300K (in the chosen currency).
const short = (kip) =>
  ((+kip || 0) / kipPer(ui.cur)).toLocaleString(locale(), { notation: "compact", maximumFractionDigits: 1 });

// Takings per day for the last 7 days, today last.
function week(sales, returns = []) {
  const days = [...Array(7)].map((_, j) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 6 + j);
    return { d, key: d.toDateString(), total: 0 };
  });
  const by = new Map(days.map((x) => [x.key, x]));
  for (const x of sales) {
    if (x.status == "void") continue;
    const day = by.get(new Date(x.created_at).toDateString());
    if (day) day.total += +x.total;
  }
  // money given back (035) comes off the day it was given back
  for (const r of returns) {
    const day = by.get(new Date(r.created_at).toDateString());
    if (day) day.total -= +r.refund;
  }
  return days;
}

function salesChart(s) {
  const days = week(s.sales, s.returns),
    sum = days.reduce((a, x) => a + x.total, 0),
    top = Math.max(0, ...days.map((x) => x.total)),
    // A day's refunds (035) can be more than its sales: the chart then goes below zero.
    low = Math.min(0, ...days.map((x) => x.total)),
    // A round line: 1, 2 or 5 times a power of ten.
    round = (v) => {
      const p = 10 ** Math.floor(Math.log10(v));
      return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v);
    },
    max = top ? round(top) : low ? 0 : 1,
    min = low ? -round(-low) : 0,
    W = 360,
    H = 190,
    L = 40,
    B = 24,
    x = (j) => L + (j * (W - L - 18)) / 6,
    y = (v) => 10 + (1 - (v - min) / (max - min)) * (H - B - 10),
    pts = days.map((d, j) => [x(j), y(d.total)]),
    line = pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" "),
    wd = (d) => (lang() == "lo" ? LO_DAYS[d.getDay()] : d.toLocaleDateString("en", { weekday: "short" }));
  // Lines at the bottom, middle and top, and at zero when the chart goes below it.
  const grid = [...new Set([min, (min + max) / 2, max, 0])]
    .map(
      (v) =>
        `<line x1="${L}" x2="${W - 10}" y1="${y(v)}" y2="${y(v)}" class="gl"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${
          top || low ? short(v) : v ? "" : "0"
        }</text>`,
    )
    .join("");
  return `<div class="card"><h3>${t("dash.week")}<small>${fmtIn(sum, ui.cur)}</small></h3><svg class="line" viewBox="0 0 ${W} ${H}" role="img" aria-label="${E(
    t("dash.week"),
  )}">${grid}<polygon points="${x(0)},${y(0)} ${line} ${x(6)},${y(0)}" class="area"/><polyline points="${line}" class="stroke"/>${pts
    .map(([a, b], j) => `<circle cx="${a}" cy="${b}" r="4"><title>${E(wd(days[j].d))}: ${E(fmtIn(days[j].total, ui.cur))}</title></circle>`)
    .join("")}${days
    .map((d, j) => `<text x="${x(j)}" y="${H - 6}" text-anchor="middle">${E(wd(d.d))}</text>`)
    .join("")}</svg></div>`;
}

function flowChart(s) {
  const [inb, ob] = moveFlow(s.movements, s.sales),
    mx = Math.max(1, inb, ob),
    bar = (v, cls) => `<i${cls}><i style="width:${(v / mx) * 100}%"></i></i>`;
  return `<div class="card"><h3>${t("dash.move")}<small>${t("dash.last30")}</small></h3><div class="flow"><p>${t("dash.received", { n: num(inb) })}<b class="in">+${num(
    inb,
  )}</b></p>${bar(inb, "")}<p>${t("dash.shipped", { n: num(ob) })}<b class="out">−${num(ob)}</b></p>${bar(ob, ' class="o"')}</div></div>`;
}

// The latest sales and stock changes: a short record of what happened.
// A sale's own stock lines are left out: the sale row stands for them.
function activity(s) {
  const kind = kinds(s),
    sale = new Map(s.sales.map((x) => [x.id, x])),
    refunds = new Map();
  for (const r of s.returns || []) (refunds.get(r.client_id) || refunds.set(r.client_id, []).get(r.client_id)).push(r);
  const name = new Map(s.items.map((i) => [i.sku, i.name])),
    rows = [
      ...s.sales.map((x) => ({
        at: x.created_at,
        ic: "receipt",
        tone: "t-in",
        what:
          t(x.status == "void" ? "act.void" : "act.sale", { n: E(saleNo(x)) }) +
          (x.status == "void" && x.void_reason ? ` · ${E(reasonLabel(x.void_reason, x.void_reason_text))}` : ""),
        amt: fmtIn(x.total, ui.cur),
        // the cashier, or who voided it
        who: whoShort(s, x.status == "void" ? x.voided_by : x.cashier),
      })),
      // Stock changes in plain words, by kind (as the movement report). Sales and
      // their voids are the receipts above; customer returns are the refunds below.
      ...s.movements
        .filter((m) => !m.sale_id && kind.of(m) != "returned")
        .map((m) => {
          const k = kind.of(m);
          return {
            at: m.created_at,
            ic: m.type == "in" ? "down" : "up",
            tone: m.type == "in" ? "t-val" : "t-warn",
            what: t(k == "counted" ? (m.type == "in" ? "act.k.countIn" : "act.k.countOut") : k == "other" ? (m.type == "in" ? "act.in" : "act.out") : "act.k." + k, {
              n: num(Math.abs(+m.qty)),
              name: E(name.get(m.sku) || m.sku || ""),
            }),
            // why (025), else who it came from or went to (031); never the raw note
            amt: E(reasonLabel(m.reason_code, m.reason_text) || m.party || ""),
            who: whoShort(s, m.created_by),
          };
        }),
      // Each customer return (035): the money given back, and for which receipt.
      ...[...refunds.values()].map((list) => ({
        at: list[0].created_at,
        ic: "undo",
        tone: "t-warn",
        what: tn("act.refund", list.reduce((a, r) => a + +r.qty, 0), { no: E(sale.has(list[0].sale_id) ? saleNo(sale.get(list[0].sale_id)) : "…") }),
        amt: "−" + fmtIn(list.reduce((a, r) => a + +r.refund, 0), ui.cur),
        who: whoShort(s, list[0].created_by),
      })),
    ]
      .filter((r) => r.at)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, 8);
  return `<div class="card"><h3>${t("dash.recent")}<a class="more" href="#rep">${t("dash.viewAll")} →</a></h3>${
    rows.length
      ? `<ul class="feed">${rows
          .map(
            (r) =>
              `<li><i class="ic ${r.tone}">${ic(r.ic, 16)}</i><span><b>${r.what}</b><small>${dt(r.at)}${r.who ? " · " + E(t("dash.by", { who: r.who })) : ""}</small></span><em>${r.amt}</em></li>`,
          )
          .join("")}</ul>`
      : s.items.length
        ? `<p class="mut">${t("dash.noActivity")}</p>`
        : // A brand-new shop: point to where the first product is added.
          `<p class="mut">${t("dash.firstProduct")}</p><div class="row mt"><button class="b" data-act="addItem">${t("btn.addItem")}</button></div>`
  }</div>`;
}

// Write-offs by person, the last 7 days against the 7 before (owner only):
// the manager PIN proves who wrote stock off; this shows how much. A value
// more than double the week before is marked ▲. Hidden when nobody wrote
// anything off in either week.
const WEEK = 7 * 864e5;
function writeOffs(s) {
  if (!store.isOwner()) return "";
  const now = Date.now(),
    [cur, last] = writeOffsIn(s, [
      [now - WEEK, Infinity],
      [now - 2 * WEEK, now - WEEK],
    ]),
    before = new Map(last.map((p) => [p.who, p]));
  if (!cur.length && !before.size) return "";
  // someone who wrote off only the week before still shows, with 0 this week
  const rows = [...cur, ...[...before.keys()].filter((w) => !cur.some((p) => p.who == w)).map((who) => ({ who, n: 0, value: 0, reasons: {} }))],
    l = ["wo.c.person", "wo.c.times", "wo.c.value", "wo.c.before", "wo.c.why"].map((k) => E(t(k))),
    td = (j, v, cls) => `<td data-l="${l[j]}"${cls ? ` class="${cls}"` : ""}><span class="v">${v}</span></td>`,
    name = (who) => (who ? whoShort(s, who) || whoOf(s, who) : t("wo.unknown")),
    why = (p) =>
      Object.entries(p.reasons)
        .sort((a, b) => b[1].n - a[1].n || b[1].value - a[1].value)
        .slice(0, 2)
        .map(([c, r]) => `${t("reason." + c)} ${num(r.n)}`)
        .join(" · "),
    total = (list) => list.reduce((a, p) => a + p.value, 0);
  return `<div class="card ts"><h3>${t("wo.card")}<a class="more" href="#rep">${t("wo.export")} →</a></h3><p class="mut">${t(
    "wo.card.sub",
  )}</p><table class="rt"><thead><tr>${l
    .map((h) => `<th>${h}</th>`)
    .join("")}</tr></thead><tbody>${rows
    .map((p) => {
      const was = before.get(p.who)?.value || 0,
        up = p.value > 0 && p.value > 2 * was;
      return `<tr>${td(0, E(name(p.who)))}${td(1, num(p.n))}${td(2, (up ? "▲ " : "") + fmtIn(p.value, ui.cur), up ? "warn" : "")}${td(
        3,
        fmtIn(was, ui.cur),
        "mut",
      )}${td(4, E(why(p)))}</tr>`;
    })
    .join("")}<tr>${td(0, `<b>${t("rp.total")}</b>`)}${td(1, `<b>${num(rows.reduce((a, p) => a + p.n, 0))}</b>`)}${td(2, `<b>${fmtIn(total(cur), ui.cur)}</b>`)}${td(
    3,
    fmtIn(total([...before.values()]), ui.cur),
    "mut",
  )}<td></td></tr></tbody></table></div>`;
}

// Work waiting for someone, as big shortcuts with a count: orders to
// receive and to send, deliveries to check (036) and blocked batches (034,
// still in stock, never sold). A zero is shown dimmed, so the row never moves.
function todo(s) {
  const pending = (type) => s.orders.filter((o) => o.type == type && o.status == "pending").length,
    B = [...s.lots, ...(s.ulots || [])].filter((l) => l.blocked_at),
    go = (n, tone, icon, label, attr) =>
      `<a class="card todo${n ? "" : " zero"}" ${attr}><i class="ic ${n ? tone : ""}">${ic(icon)}</i><b>${num(n)}</b><span>${t(label)}</span></a>`;
  return `<div class="todos">${[
    go(pending("in"), "t-val", "down", "dash.todo.in", 'href="#ord"'),
    go(pending("out"), "t-val", "up", "dash.todo.out", 'href="#ord"'),
    go((s.waiting || []).filter((w) => w.status == "waiting").length, "t-warn", "truck", "dash.todo.check", 'href="#exp" data-act="openWaiting"'),
    go(B.length, "t-bad", "shield", "dash.todo.blocked", 'href="#exp"'),
  ].join("")}</div>`;
}

export default function dash(s) {
  const I = s.items,
    units = I.reduce((a, i) => a + +i.qty, 0),
    lo = I.filter((i) => +i.qty < +i.min_qty).length,
    val = I.reduce((a, i) => a + i.qty * i.cost, 0),
    retail = I.reduce((a, i) => a + i.qty * i.price, 0),
    day = new Date().toDateString(),
    sold = s.sales.filter((x) => x.status != "void" && new Date(x.created_at).toDateString() == day),
    given = (s.returns || []).filter((r) => new Date(r.created_at).toDateString() == day).reduce((a, r) => a + +r.refund, 0),
    dated = s.lots.filter((l) => status(l.expiry) != "ok"),
    wo = writeOffs(s);
  // Which currency the money shows in: a small switch above the tiles.
  const pick = `<div class="curpick"><span class="mut">${t("dash.showIn")}</span><select data-input="dashCur" aria-label="${E(t("dash.showIn"))}">${CUR.map(
    (c) => `<option value="${c}"${c == ui.cur ? " selected" : ""}>${SIGN[c]} ${c}</option>`,
  ).join("")}</select></div>`;
  return `${pick}${attention(s)}<div class="stats">${[
    tile("rep", "t-in", "receipt", t("dash.sales"), fmtIn(sold.reduce((a, x) => a + +x.total, 0) - given, ui.cur), tn("dash.sales.sub", sold.length) + (given ? " · " + t("ret.today", { total: fmtIn(given, ui.cur) }) : ""), "in"),
    tile("inv", "t-warn", "alert", t("dash.low"), num(lo), t("dash.low.of", { n: num(I.length) }), lo ? "warn" : ""),
    tile(
      "exp",
      "t-bad",
      "clock",
      t("dash.expiring"),
      num(dated.reduce((a, l) => a + +l.qty, 0)),
      tn("dash.expiring.sub", dated.length),
      dated.length ? "warn" : "",
    ),
    tile("inv", "t-val", "box", t("dash.value"), fmtIn(val, ui.cur), t("dash.value.more", { retail: fmtIn(retail, ui.cur), n: num(units) })),
  ].join("")}</div>
${todo(s)}
${checks(s)}
${waiting(s)}
<div class="charts">${salesChart(s)}${flowChart(s)}</div>
${
  // the write-offs card beside Recent activity, as on the design (owner only)
  wo ? `<div class="charts">${activity(s)}${wo}</div>` : activity(s)
}`;
}
