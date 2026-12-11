// Long lists (Inventory, Expiry) draw this many rows at a time, then a
// "Show more" row. A shop with tens of thousands of products would otherwise
// draw them all at once and freeze the screen. Search, filters and sorting
// still look at every row; only the drawing stops.
import { t } from "../i18n/index.js";
import { num } from "./util.js";

export const STEP = 200;

/** The row under a cut list: "Show 200 more (4,800 left)"; nothing when none is left.
 * act: the button's action; cols: the table's columns; k: which list (data-k). */
export const moreRow = (left, act, cols, k = "") =>
  left > 0
    ? `<tr class="tmore"><td colspan="${cols}"><button type="button" class="g" data-act="${act}"${k ? ` data-k="${k}"` : ""}>${t("list.more", {
        n: num(Math.min(STEP, left)),
        left: num(left),
      })}</button></td></tr>`
    : "";
