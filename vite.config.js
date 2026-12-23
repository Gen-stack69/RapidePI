import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { VitePWA } from "vite-plugin-pwa";
import fs from "node:fs";
import { createRequire } from "node:module";

// The date reader's files (src/lib/ocr.js), served from our own site instead of
// the jsdelivr CDN: its code then can't change under us (npm pins each file in
// package-lock.json) and the security rules (public/_headers) allow no outside
// script. They go to ocr/<tesseract version>/, so an upgrade gets new addresses
// and no phone keeps an old cached copy.
const need = createRequire(import.meta.url);
const OCR_VERSION = need("tesseract.js/package.json").version;
const OCR_FILES = {
  "worker.min.js": need.resolve("tesseract.js/dist/worker.min.js"),
  // tesseract picks one of these by what the phone can do (LSTM is its default engine)
  ...Object.fromEntries(
    ["", "-simd", "-relaxedsimd"].map((v) => [`tesseract-core${v}-lstm.wasm.js`, need.resolve(`tesseract.js-core/tesseract-core${v}-lstm.wasm.js`)]),
  ),
  "eng.traineddata.gz": need.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
};
function ocrFiles() {
  const dir = `ocr/${OCR_VERSION}/`;
  return {
    name: "ocr-files",
    // npm run dev / the demo: the same addresses, straight from node_modules
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const i = req.url.indexOf("/" + dir),
          file = i >= 0 && OCR_FILES[req.url.slice(i + dir.length + 1).split("?")[0]];
        if (!file) return next();
        res.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [name, file] of Object.entries(OCR_FILES))
        this.emitFile({ type: "asset", fileName: dir + name, source: fs.readFileSync(file) });
    },
  };
}

// `npm run dev:lan` serves over HTTPS on the local network so phones can use
// the camera (browsers only allow it on https or localhost).
// VITE_APP_MODE=cashier: the cashier site's build (wrangler.cashier.jsonc),
// installed under its own name. The app itself also knows it from the address.
const CASHIER = process.env.VITE_APP_MODE == "cashier";

export default defineConfig(({ mode }) => ({
  define: { __OCR_VERSION__: JSON.stringify(OCR_VERSION) },
  plugins: [
    ...(mode == "lan" ? [basicSsl()] : []),
    ocrFiles(),
    // Installable app: a shop gets RAPIDÉ POS-IMS in the Windows Start menu or on an
    // Android home screen, in its own window, and it opens without internet.
    //
    // The service worker precaches the app itself — including the Lao font and
    // the scanner and export chunks, which are loaded on demand and would
    // otherwise need the network the first time they are used. It deliberately
    // does NOT cache Supabase responses: stale stock is worse than no stock.
    // Shop data offline comes from the app's own copy and queue (src/data/cache.js, queue.js).
    VitePWA({
      registerType: "autoUpdate",
      // src/main.js registers the service worker itself.
      injectRegister: false,
      includeAssets: ["icon.svg", "icon-maskable.svg"],
      manifest: {
        name: CASHIER ? "RAPIDÉ POS-IMS Cashier" : "RAPIDÉ POS-IMS",
        short_name: CASHIER ? "RAPIDÉ Till" : "RAPIDÉ POS",
        description: "Inventory and warehouse app for small shops in Laos.",
        theme_color: "#f6f5fb",
        background_color: "#f6f5fb",
        display: "standalone",
        // Relative, so the same build works at the site root and under the
        // /RapidePI/ sub-path that GitHub Pages serves.
        start_url: ".",
        scope: ".",
        icons: [
          { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "icon-maskable.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
        ],
      },
      workbox: {
        // A new version takes over as soon as it is downloaded (and the page
        // reloads, keeping a sale in progress): vite-plugin-pwa 2 no longer does
        // this by itself, so phones stayed on an old version until every tab
        // and the installed app were closed.
        skipWaiting: true,
        clientsClaim: true,
        // The barcode decoder's WebAssembly is precached: scanning is daily
        // work and has to keep going when the connection drops.
        globPatterns: ["**/*.{js,css,html,svg,woff2}", "**/assets/zxing_reader-*.wasm", "**/assets/pdf-*.ttf"],
        globIgnores: [
          // The date reader (ocrFiles above) is cached on first use instead (below).
          "**/ocr/**",
          // Every browser that can run this app reads woff2; the .woff copies
          // Fontsource ships beside them would be precached and never used.
          "**/*.woff",
          // The export libraries are ~1.4 MB together and a shop opens them
          // rarely. Precaching them would put that on every install, over a
          // phone connection. They are cached on first use instead (below), so
          // the second export works offline and the first still needs internet.
          // The scanner chunk is NOT here: scanning is daily work in a shop and
          // has to keep working when the connection drops.
          "**/assets/xlsx-*.js",
          "**/assets/jspdf*.js",
          "**/assets/jszip*.js",
          "**/assets/html2canvas-*.js",
          "**/assets/index.es-*.js",
          "**/assets/purify.es-*.js",
        ],
        // Serve the app shell for a navigation the network can't answer.
        navigateFallback: "index.html",
        runtimeCaching: [
          {
            // Filenames carry a content hash, so a cached copy can never be stale.
            urlPattern: /\/assets\/(xlsx|jspdf|jszip|html2canvas|index\.es|purify\.es)[-.][^/]*\.js$/,
            handler: "CacheFirst",
            options: {
              cacheName: "rapidewms-export-libs",
              expiration: { maxEntries: 12, maxAgeSeconds: 60 * 60 * 24 * 180 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // The date reader's engine and English data (ocrFiles above): about
            // 7 MB, so not precached on every install. Kept the first time a
            // date is read, so later reads work offline.
            urlPattern: /\/ocr\/[^/]+\/[^/]+$/,
            handler: "CacheFirst",
            options: {
              cacheName: "rapidewms-ocr-local",
              expiration: { maxEntries: 12, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  // `npm run share` puts the dev server behind a Cloudflare tunnel (real HTTPS).
  server: { allowedHosts: [".trycloudflare.com"] },
}));
