// Light and dark mode. Light unless the user picks dark with a ☀/☾ button (in
// the app's header, and on the sign-in screens); that choice is remembered on
// this device and applied in index.html's head before the page draws. Every
// colour is a CSS variable, so switching needs no redraw.
import { t } from "../i18n/index.js";

const THEME = "rapidewms.theme";
export const themeNow = () => (document.documentElement.dataset.theme == "dark" ? "dark" : "light");

/** Bring every ☀/☾ button on screen (and the browser's bar colour) up to date. */
export function showTheme() {
  const light = themeNow() == "light",
    title = t(light ? "hdr.themeDark" : "hdr.themeLight");
  for (const b of document.querySelectorAll('[data-act="theme"]')) {
    b.textContent = light ? "☾" : "☀";
    b.title = title;
    b.setAttribute("aria-label", title);
  }
  document.querySelector('meta[name="theme-color"]').content = light ? "#f6f5fb" : "#0a0a0c";
}

export const switchTheme = () => setTheme(themeNow() == "light" ? "dark" : "light");
/** "light" or "dark", remembered on this device (Settings, or the ☀/☾ button). */
export function setTheme(v) {
  document.documentElement.dataset.theme = v == "dark" ? "dark" : "light";
  try {
    localStorage.setItem(THEME, document.documentElement.dataset.theme);
  } catch {}
  showTheme();
}
