// An email link (sign-up confirmation, password reset) that has expired or was
// used already: Supabase sends the person back with #error_code=... in the
// address. Read first thing, before Supabase starts and tidies the address, so
// the sign-in screen can say why nothing happened.
let bad = false;
if (typeof location != "undefined" && /(^#|&)error_code=/.test(location.hash)) {
  bad = true;
  history.replaceState(null, "", location.pathname + location.search);
}

/** True once, when the page was opened from a link that no longer works. */
export function takeLinkError() {
  const was = bad;
  bad = false;
  return was;
}
