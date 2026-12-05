// Barcodes drawn by the app, for the stickers it prints (lib/labels.js).
//
// A barcode is a row of black and white stripes ("modules"): here a string of
// "1" (black) and "0" (white), drawn as SVG. Two kinds:
// - EAN-13: the 13-digit codes printed on factory goods. A product's own
//   barcode is drawn this way when it is one, so the sticker scans the same.
// - Code 128: anything else typed on a keyboard (shelf codes like A-01-03,
//   SKUs). Lao letters can't be put in a barcode: those get none.
// Both read with any scanner and with the app's camera (barcode-detector).

// Code 128: the stripe widths of each of the 107 symbols (bar, space, bar...).
const C128 = (
  "212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 " +
  "123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 " +
  "232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 " +
  "313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 " +
  "111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 " +
  "111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 " +
  "114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112"
).split(" ");
const TO_C = 99,
  TO_B = 100,
  START_B = 104,
  START_C = 105,
  STOP = 106,
  QUIET = "0".repeat(10);

const modules = (widths) => [...widths].map((w, i) => (i % 2 ? "0" : "1").repeat(+w)).join("");

/** Code 128 stripes for text, or null when it has letters a barcode can't hold. */
export function code128(text) {
  const s = String(text ?? "");
  if (!s || !/^[\x20-\x7e]+$/.test(s)) return null;
  // Runs of digits go two per symbol (set C), half as wide; the rest one per
  // symbol (set B). Switching costs a symbol, so only long enough runs switch:
  // 4 digits at either end, 6 in the middle. An odd run leaves its first digit in B.
  const run = (i) => s.slice(i).match(/^\d*/)[0].length,
    worthC = (i) => run(i) >= (i == 0 || i + run(i) == s.length ? 4 : 6),
    vals = [];
  let c = worthC(0) && run(0) % 2 == 0;
  vals.push(c ? START_C : START_B);
  for (let i = 0; i < s.length; ) {
    if (!c && worthC(i) && run(i) % 2 == 0) vals.push(TO_C), (c = true);
    else if (c && run(i) < 2) vals.push(TO_B), (c = false);
    if (c) vals.push(+s.slice(i, i + 2)), (i += 2);
    else vals.push(s.charCodeAt(i) - 32), i++;
  }
  vals.push(vals.reduce((a, v, i) => a + v * (i || 1), 0) % 103);
  vals.push(STOP);
  return QUIET + vals.map((v) => modules(C128[v])).join("") + QUIET;
}

// EAN-13: each digit as 7 modules, in one of three sets; the first digit
// isn't drawn but picks which set each of the next six uses.
const L = "0001101 0011001 0010011 0111101 0100011 0110001 0101111 0111011 0110111 0001011".split(" ");
const R = L.map((p) => [...p].map((b) => (b == "1" ? "0" : "1")).join(""));
const G = R.map((p) => [...p].reverse().join(""));
const PARITY = "LLLLLL LLGLGG LLGGLG LLGGGL LGLLGG LGGLLG LGGGLL LGLGLG LGLGGL LGGLGL".split(" ");

/** True for a 13-digit code whose last digit is its correct check digit. */
export const isEan13 = (code) =>
  /^\d{13}$/.test(code) && [...code.slice(0, 12)].reduce((a, d, i) => a + d * (i % 2 ? 3 : 1), 0) % 10 == (10 - +code[12]) % 10;

/** EAN-13 stripes, or null when the code isn't a valid EAN-13. */
export function ean13(code) {
  const s = String(code ?? "");
  if (!isEan13(s)) return null;
  const d = [...s].map(Number),
    left = d.slice(1, 7).map((n, i) => (PARITY[d[0]][i] == "L" ? L : G)[n]).join(""),
    right = d.slice(7).map((n) => R[n]).join("");
  return QUIET + "101" + left + "01010" + right + "101" + QUIET;
}

/** The stripes for a code: EAN-13 when it is one, else Code 128 (null if neither). */
export const bars = (code) => ean13(code) || code128(code);

/** A barcode as SVG, as wide as its box; "" when the code can't be drawn. */
export function barcodeSvg(code) {
  const b = bars(code);
  if (!b) return "";
  let rects = "";
  for (const m of b.matchAll(/1+/g)) rects += `<rect x="${m.index}" width="${m[0].length}" height="1"/>`;
  return `<svg class="bc" viewBox="0 0 ${b.length} 1" preserveAspectRatio="none" shape-rendering="crispEdges" aria-hidden="true">${rects}</svg>`;
}
