// Barcode stickers for shelf spots and products, printed through the same
// print path as reports (printHtml in lib/export.js); the print dialog also
// saves them as a PDF. The kinds of paper:
// - "a4": a normal printer and an A4 sticker sheet, 3 across and 8 down
//   (24 stickers of 70 x 37 mm, the common sheet). Stickers already peeled
//   off a sheet can be skipped, so a half-used sheet still lines up.
// - "a4big": plain A4 paper, 2 across and 4 down (8 labels of 105 x 74 mm,
//   with cut lines), for shops with no sticker paper yet, or big shelf signs.
// - "l5030" / "l4030": a small label printer, one sticker per page
//   (50 x 30 mm or 40 x 30 mm).
import { E } from "./util.js";
import { barcodeSvg } from "./barcode.js";

// Plain A4 first: it suits anyone without sticker paper or a label printer.
export const LAYOUTS = ["a4big", "a4", "l5030", "l4030"];
/** Labels per A4 page; the other layouts print one label per page. */
export const PER_SHEET = { a4: 24, a4big: 8 };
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
  const per = PER_SHEET[layout];
  if (!per) return `<div class="labels lab-${layout.slice(1)}">${labels.map(label).join("")}</div>`;
  const cells = [...Array(Math.min(Math.max(0, Math.floor(skip) || 0), per - 1)).fill('<div class="lab"></div>'), ...labels.map(label)],
    pages = [];
  for (let i = 0; i < cells.length; i += per) pages.push(`<div class="lpage">${cells.slice(i, i + per).join("")}</div>`);
  return `<div class="labels lab-${layout}">${pages.join("")}</div>`;
}

/** Each label n times (n rounded down; nothing for 0 or less). Never more
 * than one past MAX_LABELS of one label, so a typo like 1e999 is "too many",
 * not a crash. */
export const copies = (list) =>
  list.flatMap(([l, n]) => Array(Math.min(Math.max(0, Math.floor(+n || 0)), MAX_LABELS + 1)).fill(l));
