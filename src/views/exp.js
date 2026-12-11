// Expiry & waiting. Expiry dates: every dated batch on the shelf, soonest
// first, so staff check the few products the list points at instead of every
// shelf. A search finds a batch by product or batch number (a recall), and
// "Latest arrivals" shows what has just come in, to check its batch number
// and date. Waiting to check (036): deliveries scanned in but not in stock
// yet, which an owner or manager checks and approves (moved here from the
// scanner on 8 Dec, so a big delivery doesn't make the scanner page long).
import { E, num, fmt, dateText, dt } from "../lib/util.js";
import { t, tn } from "../i18n/index.js";
import { isOwner, canWrite, cashierUi } from "../data/store.js";
import { whoShort } from "../lib/report.js";
import { daysLeft, status, SOON_DAYS, lastReceived, undatedBatches } from "../lib/expiry.js";
import { STEP, moreRow } from "../lib/more.js";

// tab: exp | wait. q: search text. view: date | batch | latest | nobatch
// more: rows drawn per list, by its key, when Show more was pressed (a new
// search or view starts again at STEP).
export const ui = { tab: "exp", q: "", view: "date", more: {} };

const COLS = ["th.sku", "th.name", "th.batch", "th.expiry", "th.left", "th.qty", "th.value"];
// "By batch no." puts the batch number first.
const BATCH_FIRST = [2, 0, 1, 3, 4, 5, 6];
const RECENT_DAYS = 30; // how far back "Latest arrivals" looks

const key = (lot) => lot.item_id + "|" + lot.expiry;

// Blocked batches (034): a tag, and Block / Unblock (+ Write off for a no-date
// batch) for owners and managers.
export const blockTag = (lot) => (lot.blocked_at ? ` <span class="tag bad">⛔ ${t("blk.r." + lot.block_reason)}</span>` : "");
export const blockBtns = (lot) =>
  !canWrite() || cashierUi()
    ? ""
    : lot.blocked_at
      ? `<button class="g" data-act="lotUnblock" data-id="${E(lot.id)}">${t("blk.unblock")}</button> ${
          lot.expiry ? "" : `<button class="g" data-act="writeOff" data-id="${E(lot.id)}">${t("exp.writeOff")}</button> `
        }`
      : `<button class="g" data-act="lotBlock" data-id="${E(lot.id)}">${t("blk.block")}</button> `;

// Batches received in the last RECENT_DAYS, newest first.
function recent(lots, rec) {
  const since = new Date(Date.now() - RECENT_DAYS * 864e5).toISOString();
  return lots
    .filter((x) => (rec.get(key(x)) || "") >= since)
    .sort((a, b) => String(rec.get(key(b))).localeCompare(String(rec.get(key(a)))));
}

/** The tables under the search box: re-drawn alone while typing. */
export function lists(s) {
  const byId = new Map(s.items.map((i) => [i.id, i])),
    q = ui.q.trim().toLowerCase(),
    found = (l) => {
      const it = byId.get(l.item_id);
      return it && (!q || [it.sku, it.name, it.barcode, l.batch].join(" ").toLowerCase().includes(q));
    },
    lots = s.lots.filter(found),
    // stock without a date that has a batch no. (018), any kind of product
    undated = undatedBatches(s).filter(found),
    l = [...COLS, "th.received"].map((k) => E(t(k))),
    td = (j, v, cls) => `<td data-l="${l[j]}"${cls ? ` class="${cls}"` : ""}><span class="v">${v}</span></td>`;
  // One batch. order: the column order (COLS indexes); rec: add "Received".
  const row = (lot, rec, order = COLS.map((_, j) => j)) => {
    const it = byId.get(lot.item_id),
      dated = !!lot.expiry,
      d = dated ? daysLeft(lot.expiry) : null,
      st = dated ? status(lot.expiry) : "ok",
      when = rec && rec.get(key(lot));
    // A batch close to its date can sell for less (the till offers that price).
    const cut =
        (lot.price != null ? ` <span class="tag warn">${t("exp.priceTag", { p: fmt(lot.price) })}</span>` : "") + blockTag(lot),
      priceBtn =
        dated && isOwner() && st != "ok"
          ? `<button class="g" data-act="lotPrice" data-item="${E(lot.item_id)}" data-exp="${E(lot.expiry)}">${t("exp.setPrice")}</button> `
          : "";
    const cells = [
      td(0, `<b>${E(it.sku)}</b>`),
      td(1, E(it.name) + cut),
      td(2, lot.batch ? `<b>${E(lot.batch)}</b>` : `<span class="mut">—</span>`),
      td(3, dated ? dateText(lot.expiry) : `<span class="mut">${t("inv.noDate")}</span>`, st == "ok" ? "" : "warn"),
      td(
        4,
        !dated ? "—" : d < 0 ? t("exp.agoN", { n: -d }) : d == 0 ? t("exp.today") : t("exp.inN", { n: d }),
        st == "expired" ? "bad" : st == "soon" ? "warn" : "",
      ),
      td(5, num(lot.qty)),
      td(6, fmt(lot.qty * it.cost)),
    ];
    // A no-date batch: give it a date, or fix its number (no write-off by
    // date; a blocked one can be written off by itself, 034).
    const acts = blockBtns(lot) + (dated
      ? `${priceBtn}<button class="g" data-act="writeOff" data-id="${E(lot.id)}">${t("exp.writeOff")}</button> <button class="g" data-act="lotDate" data-id="${E(
          lot.id,
        )}">${t("exp.changeDate")}</button> <button class="g" data-act="lotBatch" data-id="${E(lot.id)}">`
      : `<button class="g" data-act="lotDate" data-id="${E(lot.id)}">${t("exp.addDate")}</button> <button class="g" data-act="lotBatch" data-id="${E(lot.id)}">`);
    return `<tr>${order.map((j) => cells[j]).join("")}${rec ? td(7, when ? dt(when) : "—") : ""}<td class="act">${acts}${t(
      lot.batch ? "exp.editBatch" : "exp.addBatch",
    )}</button></td></tr>`;
  };
  // k: the list's key for Show more; only its first rows are drawn.
  const table = (k, list, empty, rec, order = COLS.map((_, j) => j)) => {
    const n = ui.more[k] || STEP;
    return `<table class="rt"><thead><tr>${[...order.map((j) => COLS[j]), ...(rec ? ["th.received"] : [])].map((k) => `<th>${t(k)}</th>`).join("")}<th></th></tr></thead><tbody>${
      list.length
        ? list
            .slice(0, n)
            .map((x) => row(x, rec, order))
            .join("") + moreRow(list.length - n, "expMore", rec ? 9 : 8, k)
        : `<tr><td colspan="${rec ? 9 : 8}" class="mut">${q ? t("exp.noMatch") : empty}</td></tr>`
    }</tbody></table>`;
  };

  // Every batch that has a number, the one to expire first on top; undated last.
  if (ui.view == "batch") {
    const L = [...lots.filter((x) => x.batch).sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0)), ...undated];
    return `<div class="card ts"><h3>${t("exp.view.byBatchH")}</h3>${table("batch", L, t("exp.noneBatch"), null, BATCH_FIRST)}</div>`;
  }

  if (ui.view != "date") {
    const rec = lastReceived(s),
      L = recent(lots, rec).filter((x) => ui.view != "nobatch" || !x.batch);
    return `<div class="card ts"><h3>${t(ui.view == "nobatch" ? "exp.view.noBatchH" : "exp.view.latestH", { n: RECENT_DAYS })}</h3>${table(
      ui.view,
      L,
      t(ui.view == "nobatch" ? "exp.noneNoBatch" : "exp.noneLatest", { n: RECENT_DAYS }),
      rec,
    )}</div>`;
  }

  const expired = lots.filter((x) => status(x.expiry) == "expired"),
    soon = lots.filter((x) => status(x.expiry) == "soon");
  // "Soon" split into within a week, a month and two months, as far as the
  // shop's warning reaches (settings.expiry_days).
  const bands = (list) => {
    const out = [];
    let from = -1;
    for (const n of [7, 30, 60]) {
      if (from >= SOON_DAYS) break;
      const to = Math.min(n, SOON_DAYS);
      out.push([t("exp.band." + n), list.filter((x) => daysLeft(x.expiry) > from && daysLeft(x.expiry) <= to)]);
      from = to;
    }
    return out;
  };
  const blocked = [...lots, ...undated].filter((x) => x.blocked_at);
  const parts = [
    // only shown when there is some (034)
    ...(blocked.length ? [["blocked", t("blk.listH"), blocked, ""]] : []),
    ["expired", t("exp.listExpired"), expired, t("exp.noneExpired")],
    ...bands(soon).map(([h, L], j) => ["soon" + j, h, L, t("exp.noneSoon")]),
    ["ok", t("exp.listAll"), lots.filter((x) => status(x.expiry) == "ok"), t("exp.noneDated")],
    // only shown when there is some: most shops have none
    ...(undated.length ? [["undated", t("exp.noDateH"), undated, ""]] : []),
  ]
    // While searching, only the lists with something found.
    .filter(([, , L]) => !q || L.length);
  if (!parts.length) return `<div class="card"><p class="mut">${t("exp.noMatch")}</p></div>`;
  return parts.map(([k, h, L, empty]) => `<div class="card ts"><h3>${h}</h3>${table(k, L, empty)}</div>`).join("\n");
}

// Deliveries waiting to be checked, oldest first: what, how many, from whom,
// who scanned it, and Check for owners and managers.
const waitingOf = (s) => (s.waiting || []).filter((w) => w.status == "waiting");
function waitList(s) {
  const W = waitingOf(s).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  if (!W.length) return `<div class="card"><p class="mut">${t("dlv.none")}</p></div>`;
  const byId = new Map(s.items.map((i) => [i.id, i]));
  return `<div class="card ts" id="waitlist"><h3>${t("dlv.title")}<small>${t("dlv.sub")}</small></h3><table class="rt">${W.map((w) => {
    const it = byId.get(w.item_id),
      who = whoShort(s, w.created_by);
    return `<tr><td class="nm" data-l="${E(t("cnt.product"))}"><span class="v"><b>${E(it?.sku || "?")}</b> ${E(it?.name || "")}${
      w.pending ? ` <span class="tag wait">${t("sync.tag")}</span>` : ""
    }</span></td><td data-l="${E(t("th.qty"))}" class="warn"><b>+${num(w.qty)}</b></td><td data-l="${E(t("dlv.details"))}"><small>${[
      w.expiry ? E(dateText(w.expiry)) : "",
      w.batch ? E(w.batch) : "",
      w.party ? E(w.party) : "",
      dt(w.created_at) + (who ? " · " + E(who) : ""),
    ]
      .filter(Boolean)
      .join(" · ")}</small></td><td class="act">${
      canWrite() ? `<button class="b" data-act="deliveryApprove" data-id="${E(w.client_id)}">${t("dlv.check")}</button>` : ""
    }</td></tr>`;
  }).join("")}</table></div>`;
}

export default function exp(s) {
  // The two tabs show once the shop checks deliveries, or something still waits.
  const nw = waitingOf(s).length,
    tabs = !!s.settings.check_deliveries || nw > 0;
  if (!tabs) ui.tab = "exp";
  const bar = tabs
    ? `<div class="row seg" role="group">${[
        ["exp", "⏳ " + t("exp.tab.exp")],
        ["wait", "📦 " + t("exp.tab.wait") + (nw ? ` (${num(nw)})` : "")],
      ]
        .map(([v, label]) => `<button type="button" class="g${v == ui.tab ? " on" : ""}" data-act="expTab" data-v="${v}" aria-pressed="${v == ui.tab}">${label}</button>`)
        .join("")}</div>`
    : "";
  if (ui.tab == "wait") return bar + waitList(s);
  return bar + expPage(s);
}

// Products as tags, the first STEP of them, then "+N more": a list to work
// through, and the search box finds any one.
const tags = (L) =>
  L.slice(0, STEP)
    .map((i) => `<span class="tag">${E(i.sku)} · ${E(i.name)}</span>`)
    .join(" ") + (L.length > STEP ? ` <span class="mut">${t("list.andMore", { n: num(L.length - STEP) })}</span>` : "");

function expPage(s) {
  const byId = new Map(s.items.map((i) => [i.id, i])),
    lots = s.lots.filter((l) => byId.has(l.item_id)),
    expired = lots.filter((l) => status(l.expiry) == "expired"),
    soon = lots.filter((l) => status(l.expiry) == "soon"),
    // dated stock per product, added up once (looking through every batch for
    // each product took a minute with 50,000 products)
    dated = lots.reduce((m, l) => m.set(l.item_id, (m.get(l.item_id) || 0) + +l.qty), new Map()),
    // products with stock but no date recorded for some of it
    noDate = s.items.filter((i) => +i.qty > (dated.get(i.id) || 0)),
    // consumables: what to date next; non-consumables: only if they expire
    undated = noDate.filter((i) => i.kind == "consumable"),
    undatedNc = noDate.filter((i) => i.kind != "consumable"),
    // just-arrived batches still without a batch number: what to fill in next
    noBatch = recent(lots, lastReceived(s)).filter((l) => !l.batch).length;
  const find = `<div class="card"><div class="row"><input id="expq" type="search" placeholder="${E(t("exp.search"))}" value="${E(
    ui.q,
  )}" data-input="expSearch" autocomplete="off"><select data-input="expView" aria-label="${E(t("exp.view.label"))}">${[
    ["date", t("exp.view.byDate")],
    ["batch", t("exp.view.byBatch")],
    ["latest", t("exp.view.latest", { n: RECENT_DAYS })],
    ["nobatch", t("exp.view.noBatch", { n: noBatch })],
  ]
    .map(([v, label]) => `<option value="${v}"${v == ui.view ? " selected" : ""}>${E(label)}</option>`)
    .join("")}</select>${canWrite() && !cashierUi() ? `<button class="g" data-act="blockFind">${t("blk.find")}</button>` : ""}</div></div>`;
  return `<div class="stats">${[
    ["exp.expired", expired, "bad"],
    ["exp.soon", soon, "warn"],
    ["exp.dated", lots, "in"],
  ]
    .map(
      ([k, L, cl]) =>
        `<div class="card"><div class="sh">${t(k, { n: SOON_DAYS })}</div><b class="n ${cl}">${num(
          L.reduce((a, x) => a + +x.qty, 0),
        )}</b><small>${tn("exp.batches", L.length)}</small></div>`,
    )
    .join("")}</div>
${find}<div id="expl">${lists(s)}</div>${
    undated.length
      ? `<div class="card"><h3>${t("exp.undated", { n: undated.length })}</h3><p class="mut mt">${t(
          "exp.undatedNote",
        )}</p><p class="mt">${tags(undated)}</p></div>`
      : ""
  }${
    undatedNc.length
      ? `<div class="card"><h3>${t("exp.undatedNc", { n: undatedNc.length })}</h3><p class="mut mt">${t(
          "exp.undatedNcNote",
        )}</p><p class="mt">${tags(undatedNc)}</p></div>`
      : ""
  }`;
}
