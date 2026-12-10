// The landing page: a separate site from the app (npm run build:landing).
import "./landing.css";
// Headings and Latin text: Plus Jakarta Sans, bundled with the site.
import "@fontsource-variable/plus-jakarta-sans";
// The same bundled Lao font as the app, so Lao renders the same everywhere.
import "@fontsource/noto-sans-lao/lao-400.css";
import "@fontsource/noto-sans-lao/lao-600.css";
import "@fontsource/noto-sans-lao/lao-700.css";

// ---------------------------------------------------------------------------
// Edit these. Prices are in kip per shop per month. A contact left empty ("")
// is simply not shown, so the page never displays a placeholder number.
// ---------------------------------------------------------------------------
const CONFIG = {
  // Where "Sign in" and "Start free trial" go: the app's own site.
  app: "https://rapidepi.rapidewms.workers.dev/",
  prices: { small: 150000, mini: 250000 },
  // WhatsApp and phone: the full number with country code. The phone is shown
  // as written here, so spaces make it easier to read.
  whatsapp: "+856 20 95 397 739",
  phone: "+856 20 95 397 739",
  email: "warehouserapide@gmail.com",
  // The full address of the Facebook page, e.g. "https://www.facebook.com/rapidewms".
  facebook: "https://www.facebook.com/profile.php?id=61596673807814",
  // The TikTok account name, without the @.
  tiktok: "rapide_pos_ims_lao",
  // A try-it-now copy of the app that keeps data in the visitor's browser.
  demo: "https://gen-stack69.github.io/RapidePI/",
};

// English text, by data-t key. The Lao text is what index.html contains.
const EN = {
  "nav.services": "Services",
  "nav.pricing": "Pricing",
  "nav.faq": "FAQ",
  "nav.contact": "Contact",
  "nav.signin": "Sign in",
  "hero.eyebrow": "For shops, minimarts and warehouses in Laos",
  "hero.title": "Point of sale and stock control that's <em>easy to use,</em> in Lao",
  "hero.lead":
    "Sell faster, keep stock right and know in advance what's about to expire. Works on a phone or a PC, even when the internet drops.",
  "hero.trial": "Start a 14-day free trial",
  "hero.talk": "Talk to us",
  "mock.title": "Till",
  "mock.i1": "Drinking water 1.5 L × 2",
  "mock.i2": "Beerlao (carton of 24)",
  "mock.i3": "Bread",
  "mock.total": "Total",
  "mock.qr": "The customer scans the bank QR, with the total already filled in",
  "mock.paid": "Paid ✓",
  "svc.title": "Everything your shop needs, in one app",
  "svc.lead": "Faster sales, stock you can trust and fewer losses, from the till to the stockroom.",
  "svc.till.h": "Serve every customer in seconds",
  "svc.till.p":
    "Scan a barcode or search by name and the total is ready. Customers pay cash or scan your shop's bank QR with their banking app, the amount already filled in. No typing, no mistakes.",
  "svc.stock.h": "Know exactly what's on your shelves",
  "svc.stock.p":
    "Receive deliveries with a phone camera or a USB scanner. Sell by the piece or by the carton, set wholesale prices, and get a warning before a best-seller runs out.",
  "svc.exp.h": "Stop losing money to expired goods",
  "svc.exp.p":
    "See what expires first, mark down just that batch so it sells in time, and clear out anything expired in one tap.",
  "svc.off.h": "Keep selling, even when the internet drops",
  "svc.off.p":
    "With no connection, the till carries on as normal. When the internet is back, every sale is sent up by itself, and none is ever counted twice.",
  "svc.multi.h": "Every device, the same numbers",
  "svc.multi.p":
    "Phones, tablets and PCs see the same stock the moment it changes. Staff only get the rights you give them, and you see who sold what and every cancelled sale.",
  "svc.rep.h": "Know how your shop is doing, any day",
  "svc.rep.p":
    "Sales and stock value at a glance, for any dates you pick. Export to PDF, Excel or CSV, and print receipts on 58 mm or A4.",
  "help.title": "We help you get started",
  "help.import.h": "We import your data",
  "help.import.p": "Send us your Excel file or an export from your old system and we help import your products and past sales.",
  "help.train.h": "Training",
  "help.train.p": "We train you and your staff until the till and receiving goods feel easy.",
  "help.support.h": "Support in Lao",
  "help.support.p": "Questions or problems? Ask us on WhatsApp, by phone or on Facebook.",
  "how.title": "Up and running in a day",
  "how.1.h": "Sign up and create your shop",
  "how.1.p": "With an email and a password. No card needed.",
  "how.2.h": "Add your products",
  "how.2.p": "Scan them, type them, or import them from an Excel file.",
  "how.3.h": "Start selling",
  "how.3.p": "Open the till on a phone or a PC and take payments right away.",
  "price.title": "Clear prices, paid monthly",
  "price.lead": "Every plan has every feature. Try it free for 14 days first, and cancel any time.",
  "plan.small.h": "Small shop",
  "plan.small.who": "A shop with one till",
  "plan.month": "₭ / month",
  "plan.small.f1": "1 till (phone, tablet or PC)",
  "plan.small.f2": "Up to 2,000 products · 3 staff",
  "plan.all": "Till, stock, expiry dates, reports",
  "plan.offline": "Sells when the internet drops",
  "plan.help": "Help importing products, and training",
  "plan.start": "Start free trial",
  "plan.mini.h": "Minimart",
  "plan.mini.who": "A shop with several tills",
  "plan.mini.f1": "Up to 4 devices (3 tills + 1 PC)",
  "plan.mini.f2": "Up to 10,000 products · 10 staff",
  "plan.staff": "Separate rights for staff and owner",
  "plan.big.h": "Warehouse or several branches",
  "plan.big.who": "More than 4 devices, or several shops",
  "plan.big.price": "Custom price",
  "plan.big.f1": "As many devices as you need",
  "plan.big.f2": "Help with setup and moving all your data",
  "plan.contact": "Contact us",
  "price.note":
    "Paid monthly by bank QR transfer. If you don't renew, the shop becomes view-only and your data is never deleted.",
  "faq.title": "Frequently asked questions",
  "faq.net.q": "Do I need the internet all the time?",
  "faq.net.a":
    "No. You need it the first time you open your shop, and to add or edit products. Selling, voiding a sale and receiving or shipping goods work with no internet, and are sent up by themselves when it's back.",
  "faq.dev.q": "Which devices does it work on?",
  "faq.dev.a":
    "Android phones or iPhones, tablets, and Windows PCs with Chrome or Edge. It installs like an app. USB or Bluetooth barcode scanners and 58 mm receipt printers work with it.",
  "faq.pay.q": "How do I pay?",
  "faq.pay.a": "By monthly transfer with a bank QR. We activate your shop once the payment arrives.",
  "faq.trial.q": "What happens after the 14-day trial?",
  "faq.trial.a":
    "If you haven't paid yet, the shop becomes view-only: you can still see and export your data, and nothing is deleted. As soon as you pay, you carry on where you left off.",
  "faq.safe.q": "Is my shop's data safe?",
  "faq.safe.a": "Each shop sees only its own data. You can export and back up all of it as a ZIP file at any time.",
  "faq.move.q": "Can I move over from another system or Excel?",
  "faq.move.a":
    "Yes. Import products and past sales from a CSV or Excel file, or send us the file and we'll help.",
  "contact.title": "Want a demo, or have a question?",
  "contact.lead": "Get in touch, we're happy to help in Lao or English.",
  "contact.demo": "Try the demo (no sign-up)",
  "contact.wa": "WhatsApp",
  "contact.phone": "Call us",
  "contact.fb": "Facebook",
  "contact.none": "Contact details coming soon.",
  "foot.where": "Vientiane Capital, Lao PDR",
};
// The few Lao strings made here rather than written in index.html.
const LO = {
  "contact.wa": "WhatsApp",
  "contact.phone": "ໂທຫາພວກເຮົາ",
  "contact.fb": "Facebook",
  "contact.none": "ຂໍ້ມູນຕິດຕໍ່ຈະມີໄວໆນີ້.",
  "hero.waText": "ສະບາຍດີ, ຂ້ອຍສົນໃຈ RAPIDÉ POS-IMS ສຳລັບຮ້ານຂອງຂ້ອຍ.",
};
EN["hero.waText"] = "Hello, I'm interested in RAPIDÉ POS-IMS for my shop.";

const KEY = "lang"; // the app's own key (src/i18n/index.js), so the choice carries over
const nodes = [...document.querySelectorAll("[data-t]")];
// The Lao text, as written in index.html, kept so switching back restores it.
for (const n of nodes) n.dataset.lo = n.innerHTML;

let lang = "lo";
try {
  const saved = localStorage.getItem(KEY);
  if (saved == "en" || saved == "lo") lang = saved;
} catch {}

const say = (k) => (lang == "en" ? EN[k] : LO[k]) ?? k;
const digits = (s) => String(s).replace(/\D/g, "");
const kip = (n) => new Intl.NumberFormat("en-US").format(n);

function contacts() {
  const out = [];
  if (CONFIG.whatsapp) {
    const href = `https://wa.me/${digits(CONFIG.whatsapp)}?text=${encodeURIComponent(say("hero.waText"))}`;
    out.push(`<a class="chip wa" href="${href}" target="_blank" rel="noopener">${say("contact.wa")}</a>`);
  }
  if (CONFIG.phone) {
    const d = digits(CONFIG.phone);
    out.push(`<a class="chip" href="tel:+${d}">${say("contact.phone")} · ${CONFIG.phone}</a>`);
  }
  if (CONFIG.email) {
    out.push(`<a class="chip" href="mailto:${CONFIG.email}">${CONFIG.email}</a>`);
  }
  if (/^https:\/\//.test(CONFIG.facebook)) {
    out.push(`<a class="chip fb" href="${CONFIG.facebook}" target="_blank" rel="noopener">${say("contact.fb")}</a>`);
  }
  if (CONFIG.tiktok) {
    const href = `https://www.tiktok.com/@${encodeURIComponent(CONFIG.tiktok)}`;
    out.push(`<a class="chip" href="${href}" target="_blank" rel="noopener">TikTok</a>`);
  }
  document.getElementById("contacts").innerHTML = out.length ? out.join("") : `<p class="muted">${say("contact.none")}</p>`;

  // "Talk to us" buttons open WhatsApp when there's a number, else jump to #contact.
  for (const a of document.querySelectorAll("[data-wa]")) {
    if (CONFIG.whatsapp) {
      a.href = `https://wa.me/${digits(CONFIG.whatsapp)}?text=${encodeURIComponent(say("hero.waText"))}`;
      a.target = "_blank";
      a.rel = "noopener";
    } else a.href = "#contact";
  }
}

function apply() {
  document.documentElement.lang = lang;
  document.body.classList.toggle("en", lang == "en");
  for (const n of nodes) n.innerHTML = lang == "en" && EN[n.dataset.t] != null ? EN[n.dataset.t] : n.dataset.lo;
  document.title =
    lang == "en" ? "RAPIDÉ POS-IMS — Point of sale and stock for shops in Laos" : "RAPIDÉ POS-IMS — ລະບົບຂາຍໜ້າຮ້ານ ແລະ ສາງສິນຄ້າ";
  contacts();
  document.documentElement.classList.remove("lang-wait"); // set in index.html's head
}

for (const a of document.querySelectorAll("[data-app]")) a.href = CONFIG.app;
for (const b of document.querySelectorAll("[data-price]")) b.textContent = kip(CONFIG.prices[b.dataset.price]);
document.getElementById("year").textContent = new Date().getFullYear();
const demo = document.getElementById("demo");
if (CONFIG.demo) {
  demo.href = CONFIG.demo;
  demo.hidden = false;
}

// ---------------------------------------------------------------------------
// Motion. Skipped entirely when the visitor's device asks for reduced motion.
// ---------------------------------------------------------------------------
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

// The header gets a shadow once the page has scrolled.
const top = document.querySelector(".top");
const onScroll = () => top.classList.toggle("scrolled", scrollY > 8);
addEventListener("scroll", onScroll, { passive: true });
onScroll();

// Count a number up to its value: prices, and the till's total.
function countUp(el, to, ms = 1100, suffix = "") {
  if (still) return void (el.textContent = kip(to) + suffix);
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / ms),
      ease = 1 - Math.pow(1 - p, 3);
    el.textContent = kip(Math.round(to * ease)) + suffix;
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Sections, cards, plans, steps and questions fade up as they scroll in,
// one after another within the same row. Once in place, an item drops the
// slow, staggered timing, so its hover answers at once like any other.
function settle(e) {
  // Only the fade-in counts (.in), not the hiding when .reveal is first added.
  if (e.target != this || e.propertyName != "opacity" || !this.classList.contains("in")) return;
  this.classList.remove("reveal", "in");
  this.style.removeProperty("--d");
  this.removeEventListener("transitionend", settle);
}
if (!still && "IntersectionObserver" in window) {
  const groups = [".block > h2", ".block > p", ".grid", ".steps ol", ".plans", ".faq", ".contacts", ".contact .cta"];
  const items = [];
  for (const sel of groups)
    for (const g of document.querySelectorAll(sel)) {
      const kids = g.matches(".grid, .steps ol, .plans, .faq") ? [...g.children].filter((c) => !c.matches("h2")) : [g];
      kids.forEach((k, i) => {
        k.classList.add("reveal");
        k.style.setProperty("--d", `${Math.min(i, 5) * 0.09}s`);
        k.addEventListener("transitionend", settle);
        items.push(k);
      });
    }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("in");
        for (const b of e.target.querySelectorAll("[data-price]")) countUp(b, CONFIG.prices[b.dataset.price], 1200);
        io.unobserve(e.target);
      }
    },
    { threshold: 0.15, rootMargin: "0px 0px -40px 0px" },
  );
  for (const el of items) io.observe(el);
}

// The till in the hero plays a sale: items are scanned one by one, the total
// counts up, the customer scans the QR, and the payment lands. It plays
// PLAYS times, then stays on the paid sale. It plays again only after the
// visitor has scrolled away from the top and come back (or reloads).
(function playTill() {
  const mock = document.querySelector(".mock");
  if (!mock || still) return;
  const rows = [...mock.querySelectorAll(".row:not(.total)")],
    pay = mock.querySelector(".mock-pay"),
    paid = mock.querySelector(".paid"),
    total = document.getElementById("mock-total");
  const PLAYS = 2;
  const amounts = [10000, 240000, 8000];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let run = 0, // the current showing; a newer one makes an older one stop
    away = false; // scrolled away since the last showing
  mock.classList.add("play");
  async function show() {
    const me = ++run;
    for (let n = 0; n < PLAYS; n++) {
      for (const el of [...rows, pay, paid]) el.classList.remove("on");
      total.textContent = "0 ₭";
      await wait(900);
      if (me != run) return;
      let sum = 0;
      for (let i = 0; i < rows.length; i++) {
        rows[i].classList.add("on");
        const from = sum;
        sum += amounts[i];
        countUpFrom(total, from, sum, 450);
        await wait(850);
        if (me != run) return;
      }
      pay.classList.add("on");
      await wait(2400);
      if (me != run) return;
      paid.classList.add("on");
      await wait(3200);
      if (me != run) return;
    }
    // ends on the paid sale, everything shown
  }
  show();
  // Out of view: note it. Back in view after that: play again.
  if ("IntersectionObserver" in window)
    new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting) away = true;
        else if (away) {
          away = false;
          show();
        }
      },
      { threshold: 0.35 },
    ).observe(mock);
  function countUpFrom(el, from, to, ms) {
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / ms);
      el.textContent = kip(Math.round(from + (to - from) * p)) + " ₭";
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
})();

// ---------------------------------------------------------------------------
// Light and dark mode. Follows the device until the visitor picks one with
// the ☀/☾ button; that choice is remembered (and applied in index.html's head
// before the page draws).
// ---------------------------------------------------------------------------
const THEME = "rapidewms.theme";
const sysLight = matchMedia("(prefers-color-scheme: light)");
const themeNow = () => document.documentElement.dataset.theme || (sysLight.matches ? "light" : "dark");
// The button shows the mode in use: a sun in light mode, a moon in dark.
const SUN = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>`,
  MOON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>`;
function showTheme() {
  const light = themeNow() == "light",
    b = document.getElementById("theme");
  b.innerHTML = light ? SUN : MOON;
  b.title = lang == "en" ? (light ? "Switch to dark mode" : "Switch to light mode") : light ? "ປ່ຽນເປັນໂໝດມືດ" : "ປ່ຽນເປັນໂໝດແຈ້ງ";
  document.documentElement.classList.toggle("is-light", light);
  document.querySelector('meta[name="theme-color"]').content = light ? "#faf7f2" : "#0e0a18";
}

document.getElementById("theme").addEventListener("click", () => {
  const next = themeNow() == "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME, next);
  } catch {}
  showTheme();
});
sysLight.addEventListener("change", showTheme);
showTheme();

document.getElementById("lang").addEventListener("click", () => {
  lang = lang == "en" ? "lo" : "en";
  try {
    localStorage.setItem(KEY, lang);
  } catch {}
  apply();
});

apply();
