// Applies the saved light/dark choice before the page draws, so it never
// flashes the other one. Loaded as a plain (blocking) script from index.html,
// not inline: the security policy in _headers runs no inline scripts.
try {
  const t = localStorage.getItem("rapidewms.theme");
  if (t == "light" || t == "dark") document.documentElement.dataset.theme = t;
} catch {}
