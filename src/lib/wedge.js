// Handheld scanners that act as a keyboard ("keyboard wedge") type a code very
// fast and press Enter. Keys less than GAP ms apart are one burst; a burst of
// 4 or more characters ending in Enter is a scan, wherever the focus is.
// Shift and Caps Lock (pressed for every capital letter, as in shelf code
// "A-01") are part of the burst, not a break in it.
//
// A scanner presses key positions, so with the Lao keyboard layout on, "1"
// arrives as a Lao letter. A key that is not plain ASCII is read from its
// position (ev.code) instead: Digit1 is 1, KeyA is a (A with Shift).
//
// makeWedge(onScan, snap) gives a keydown handler. onScan(code, start) gets
// start = { el, value, snap }: the element the burst began in, what that box
// held before it, and what snap() returned then (the caller's own state), so
// the characters a scanner typed can be taken back out.
// The handler returns true when the key ended a scan.
const GAP = 50;
const QUIET = new Set(["Shift", "CapsLock"]);
const SIGNS = { Minus: "-", Period: ".", Slash: "/", Space: " ", NumpadSubtract: "-", NumpadDecimal: "." };
/** The character a key stands for on a US layout. */
export function charOf(ev) {
  if (/^[ -~]$/.test(ev.key)) return ev.key;
  const m = /^(?:Digit|Numpad)(\d)$|^Key([A-Z])$/.exec(ev.code || "");
  if (m) return m[1] ?? (ev.shiftKey ? m[2] : m[2].toLowerCase());
  return SIGNS[ev.code] ?? ev.key;
}

export function makeWedge(onScan, snap = () => null, now = () => performance.now()) {
  let buf = "",
    last = -Infinity,
    start = null;
  return (ev) => {
    const at = now(),
      quick = at - last < GAP;
    if (QUIET.has(ev.key)) return false;
    if (ev.key == "Enter") {
      const code = buf,
        s = start;
      buf = "";
      start = null;
      if (!quick || code.length < 4) return false;
      ev.preventDefault?.();
      onScan(code, s);
      return true;
    }
    if (ev.key?.length != 1 || ev.ctrlKey || ev.metaKey || ev.altKey) {
      buf = "";
      start = null;
      return false;
    }
    if (!quick) {
      buf = "";
      start = { el: ev.target, value: ev.target?.value ?? "", snap: snap() };
    }
    buf += charOf(ev);
    last = at;
    return false;
  };
}
