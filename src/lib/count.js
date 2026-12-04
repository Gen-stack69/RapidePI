// Stock count (stocktake): the list of what was counted on the shelf, before it
// is applied. Kept on this device, per shop, so a reload or a closed tab does
// not lose a count half done. Only the products on the list change when it is
// applied; the rest of the shop is left alone, so a count can be one shelf.
//
// Applying works out each difference (counted − in stock) and sends it as one
// stock change with reason "count" (025): a difference, not "set to", so a
// correction queued offline doesn't undo what other tills sold meanwhile.
//
// One shelf (033): a place has its own list, "count:<shop>:<place>"
// (scanner.js countKey), and the review compares with what that place holds.

const key = (shop) => "count:" + shop;

// Quantities may have decimals (kg, litres); keep sums free of float dust.
const r3 = (n) => Math.round(n * 1000) / 1000;

/** The saved list: [{ id, n }], newest first. Empty when storage is blocked. */
export function load(shop) {
  try {
    const v = JSON.parse(localStorage.getItem(key(shop)) || "[]");
    return Array.isArray(v) ? v.filter((l) => l && l.id != null && Number.isFinite(+l.n)).map((l) => ({ id: l.id, n: +l.n })) : [];
  } catch {
    return [];
  }
}

export function save(shop, lines) {
  try {
    if (lines.length) localStorage.setItem(key(shop), JSON.stringify(lines));
    else localStorage.removeItem(key(shop));
  } catch {
    // Private window or storage full: the count still works until a reload.
  }
}

/** A scan: add n to the product's line, or start it (on top of the list). */
export function add(lines, id, n) {
  const l = lines.find((x) => x.id == id);
  if (l) l.n = r3(l.n + n);
  else lines.unshift({ id, n: r3(n) });
  return lines;
}

/** A number typed in: the product's count is now n. */
export function set(lines, id, n) {
  const l = lines.find((x) => x.id == id);
  if (l) l.n = r3(Math.max(0, n));
  else lines.unshift({ id, n: r3(Math.max(0, n)) });
  return lines;
}

export const remove = (lines, id) => lines.filter((x) => x.id != id);

/** Each counted product beside what the app has: [{ item, sys, counted, diff }].
 * sysOf: what the app has of a product (the whole shop, or one place). A
 * product deleted since it was counted is left out. */
export function diffs(lines, items, sysOf = (it) => +it.qty) {
  return lines
    .map((l) => {
      const item = items.find((i) => i.id == l.id),
        sys = item && sysOf(item);
      return item && { item, sys, counted: l.n, diff: r3(l.n - sys) };
    })
    .filter(Boolean);
}

/** Applying one shelf's count for a product (033): extra found comes from
 * Not placed first (a move, the total stays), and only the rest is new
 * stock; less found is a loss from that shelf. unplaced: what is Not placed. */
export function shelfFix(diff, unplaced) {
  if (diff <= 0) return { move: 0, adjust: diff };
  const move = r3(Math.min(diff, Math.max(0, unplaced)));
  return { move, adjust: r3(diff - move) };
}
