// Barcode stickers for shelf spots and products, printed through the same
// print path as reports (printHtml in lib/export.js); the print dialog also
// saves them as a PDF. Two kinds of paper:
// - "a4": a normal printer and an A4 sticker sheet, 3 across and 8 down
//   (24 stickers of 70 x 37 mm, the common sheet). Stickers already peeled
//   off a sheet can be skipped, so a half-used sheet still lines up.
// - "l5030" / "l4030": a small label printer, one sticker per page
//   (50 x 30 mm or 40 x 30 mm).
import { E } from "./util.js";
import { barcodeSvg } from "./barcode.js";

export const LAYOUTS = ["a4", "l5030", "l4030"];
export const PER_SHEET = 24;
/** The most stickers printed at once: more is a mistake, or a very long print. */
export const MAX_LABELS = 1000;

/** One sticker: { big, sub, price, code, place }. The code is drawn as a barcode
 *  with its text under it; a place's code is printed large, to read from afar. */
const label = (l) => {
  const svg = barcodeSvg(l.code);
  return `<div class="lab${l.place ? " lplace" : ""}"><b class="lb">${E(l.big)}</b>${l.sub ? `<span class="ls">${E(l.sub)}</span>` : ""}${
    l.price ? `<span class="lp">${E(l.price)}</span>` : ""
  }${svg ? `<span class="lbc">${svg}</span>` : ""}<span class="lc">${E(l.code || "")}</span></div>`;
};

/** The stickers as printable HTML. skip: stickers already used on the first A4 sheet. */
export function labelSheet(labels, layout, skip = 0) {
  if (layout != "a4") return `<div class="labels lab-${layout.slice(1)}">${labels.map(label).join("")}</div>`;
  const cells = [...Array(Math.min(Math.max(0, Math.floor(skip) || 0), PER_SHEET - 1)).fill('<div class="lab"></div>'), ...labels.map(label)],
    pages = [];
  for (let i = 0; i < cells.length; i += PER_SHEET) pages.push(`<div class="lpage">${cells.slice(i, i + PER_SHEET).join("")}</div>`);
  return `<div class="labels lab-a4">${pages.join("")}</div>`;
}

/** Each label n times (n rounded down; nothing for 0 or less). */
export const copies = (list) => list.flatMap(([l, n]) => Array(Math.max(0, Math.floor(+n || 0))).fill(l));
