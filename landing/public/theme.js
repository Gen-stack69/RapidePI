// Runs before the page draws (a plain, blocking script from index.html, not
// inline: the security policy in _headers runs no inline scripts).
// The saved light/dark choice, so it never flashes the other one.
try {
  const t = localStorage.getItem("rapidewms.theme");
  if (t == "light" || t == "dark") document.documentElement.dataset.theme = t;
} catch {}
// The page is written in Lao. A visitor who chose English is kept from
// seeing the Lao first: the page stays hidden until landing.js has
// switched it (or 1.5 s at most, so it never stays blank).
try {
  if (localStorage.getItem("lang") == "en") {
    const d = document.documentElement;
    d.classList.add("lang-wait");
    setTimeout(() => d.classList.remove("lang-wait"), 1500);
  }
} catch {}
