// Orders (029): an order holds several products. Each line is received (or
// sent) all at once or in parts, showing what is still to come, and an order
// can be closed early. One order prints as a signed form.
import { E, dt, num, fmt } from "../lib/util.js";
import { t, tn } from "../i18n/index.js";
import { isOwner } from "../data/store.js";
import { CUR, SIGN } from "../lib/rates.js";
import { orderNo, linesOf, toCome, orderStatus } from "../lib/report.js";

// The order being made, kept while the screen redraws: in or out, supplier or
// customer, the currency its costs are in (and its rate), and its lines
// [{ item_id, qty, cost }]. open: the order whose products are shown.
export const ordUi = { type: "in", party: "", cur: "LAK", rate: "", lines: [], open: null };

export default function ord(s) {
  return newOrder(s) + orderList(s);
}

const cell = (label, v) => `<td data-l="${E(label)}"><span class="v">${v}</span></td>`;
const itemName = (s, id) => {
  const it = s.items.find((i) => i.id == id);
  return it ? `${it.sku} – ${it.name}` : t("ord.deletedItem");
};

function newOrder(s) {
  const u = ordUi,
    costs = isOwner() && u.type == "in";
  const lines = u.lines
    .map(
      (l, i) =>
        `<tr>${cell(t("th.sku"), E(itemName(s, l.item_id)))}<td data-l="${E(t("ord.qty"))}"><input type="number" min="0" step="any" value="${E(
          l.qty,
        )}" data-input="ordLine" data-i="${i}" data-k="qty"></td>${
          costs
            ? `<td data-l="${E(t("ord.cost", { cur: u.cur }))}"><input type="number" min="0" step="any" value="${E(
                l.cost,
              )}" data-input="ordLine" data-i="${i}" data-k="cost"></td>`
            : ""
        }<td class="act"><button class="g" data-act="ordDropLine" data-i="${i}" title="${E(t("tip.delete"))}">✕</button></td></tr>`,
    )
    .join("");
  return `<div class="card"><h3>${t("ord.new")}</h3><div class="row"><select data-input="ordType">${["in", "out"]
    .map((k) => `<option value="${k}"${u.type == k ? " selected" : ""}>${t(k == "in" ? "ord.optIn" : "ord.optOut")}</option>`)
    .join("")}</select><input data-input="ordParty" value="${E(u.party)}" placeholder="${E(t("ord.party"))}"></div>${
    costs
      ? `<div class="row mt"><label>${t("ord.costCur")} <select data-input="ordCur">${CUR.map(
          (c) => `<option value="${c}"${u.cur == c ? " selected" : ""}>${c == "LAK" ? "₭ LAK" : `${SIGN[c]} ${c}`}</option>`,
        ).join("")}</select></label>${
          u.cur == "LAK"
            ? ""
            : `<label>${t("ord.rate", { cur: SIGN[u.cur] })} <input type="number" min="0" step="any" data-input="ordRate" value="${E(u.rate)}"></label>`
        }</div>`
      : ""
  }<div class="row mt"><input id="oq" list="ordItems" autocomplete="off" placeholder="${E(
    t(s.items.length ? "ord.scanPh" : "ord.addFirst"),
  )}"><datalist id="ordItems">${s.items
    .map((i) => `<option value="${E(`${i.sku} – ${i.name}`)}"></option>`)
    .join("")}</datalist><input id="o_q" type="number" min="0" step="any" placeholder="${E(
    t("ord.qty"),
  )}"><button class="g" data-act="ordAddLine">${t("ord.add")}</button></div>${
    lines
      ? `<table class="rt mt"><thead><tr><th>${t("th.sku")}</th><th>${t("ord.qty")}</th>${
          costs ? `<th>${E(t("ord.cost", { cur: u.cur }))}</th>` : ""
        }<th></th></tr></thead><tbody>${lines}</tbody></table>`
      : `<p class="mut">${t("ord.noLines")}</p>`
  }<div class="row mt"><button class="b" data-act="createOrder">${t("ord.create")}</button></div></div>`;
}

// Each order is a card: who, how many products, number, type and date, its
// status as a coloured label, and one button for the next step (Receive /
// Send while it waits, else Details) that opens its products below.
const TONE = { pending: "warn", done: "in", closed: "off" };
function orderList(s) {
  const owner = isOwner();
  const cards = s.orders
    .map((o) => {
      const lines = linesOf(s, o),
        open = ordUi.open == o.id,
        waiting = o.status == "pending",
        part = waiting && lines.some((l) => +l.received > 0),
        next = open ? t("ord.hide") : `${t(waiting ? (o.type == "in" ? "ord.receive" : "ord.ship") : "ord.details")} ▾`;
      return `<article class="card ocard${open ? " open" : ""}"><div class="oh"><b>${E(o.party) || "—"}</b><span>${E(
        tn("ord.nProducts", lines.length),
      )}</span></div><p>${E(t("ord.no"))} ${E(orderNo(o))} <span class="tag ${o.type == "in" ? "in" : "out"}">${t(
        o.type == "in" ? "ord.inbound" : "ord.outbound",
      )}</span></p><p class="mut">${E(t("ord.made", { date: dt(o.created_at) }))}</p><div class="of"><span class="tag ${part ? "" : TONE[o.status] || ""}">${E(
        orderStatus(s, o),
      )}</span>${
        // Made on this device with no internet: sent when it is back.
        o.pending ? ` <span class="tag wait">${t("sync.tag")}</span>` : ""
      }<button class="${waiting && !open ? "b" : "g"}" data-act="ordOpen" data-id="${E(o.id)}" aria-expanded="${open}">${next}</button></div>${
        open ? `<div class="od">${detail(s, o, lines, owner)}</div>` : ""
      }</article>`;
    })
    .join("");
  return cards ? `<div class="olist">${cards}</div>` : `<div class="card"><p class="mut">${t("ord.none")}</p></div>`;
}

/** One order's products: ordered, received so far, still to come; and its buttons. */
function detail(s, o, lines, owner) {
  const inb = o.type == "in",
    waiting = o.status == "pending",
    costs = owner && inb && lines.some((x) => x.unit_cost != null),
    h = [t("th.sku"), t("ord.ordered"), t(inb ? "ord.received" : "ord.sent"), t("ord.left"), ...(costs ? [t("ord.costEach")] : [])];
  const cost = (x) =>
    x.unit_cost == null ? "" : x.cost_currency ? `${SIGN[x.cost_currency]}${num(x.cost_orig)} (${fmt(x.unit_cost)})` : fmt(x.unit_cost);
  const body = lines
    .map((x) => {
      const left = toCome(x);
      return `<tr>${cell(h[0], E(itemName(s, x.item_id)))}${cell(h[1], num(x.qty))}${cell(h[2], num(x.received))}${cell(
        h[3],
        left ? `<b>${E(t("ord.toCome", { n: num(left) }))}</b>` : "✓",
      )}${costs ? cell(h[4], E(cost(x))) : ""}<td class="act">${
        waiting
          ? `<button class="${left ? "b" : "g"}" data-act="recvLine" data-id="${E(x.id)}">${t(inb ? "ord.receive" : "ord.ship")}</button>`
          : ""
      }</td></tr>`;
    })
    .join("");
  const nothingIn = o.status != "done" && !lines.some((x) => +x.received > 0);
  return `<table class="rt"><thead><tr>${h.map((x) => `<th>${E(x)}</th>`).join("")}<th></th></tr></thead><tbody>${
    body || `<tr><td colspan="${h.length + 1}" class="mut">${t("ord.deletedItem")}</td></tr>`
  }</tbody></table><div class="row mt">${
    waiting ? `<button class="g" data-act="closeOrder" data-id="${E(o.id)}">${t("ord.close")}</button>` : ""
  }${["print", "pdf", "xlsx"]
    .map(
      (f) =>
        `<button class="g" data-act="ordDoc" data-id="${E(o.id)}" data-fmt="${f}">${{ print: t("rep.print"), pdf: "PDF", xlsx: "Excel" }[f]}</button>`,
    )
    .join("")}${
    owner && nothingIn && !o.pending ? `<button class="g" data-act="delOrder" data-id="${E(o.id)}" title="${E(t("tip.delete"))}">🗑</button>` : ""
  }</div>`;
}
