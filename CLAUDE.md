## Workflow Orchestration

### 1. Plan Mode Default
- Enter plan mode for ANY non-trivial task (3+ steps or architectural decisions)
- If something goes sideways, STOP and re-plan immediately - don't keep pushing
- Use plan mode for verification steps, not just building
- Write detailed specs upfront to reduce ambiguity

### 2. Subagent Strategy
- Use subagents liberally to keep main context window clean
- Offload research, exploration, and parallel analysis to subagents
- For complex problems, throw more compute at it via subagents
- One task per subagent for focused execution

### 3. Self-Improvement Loop
- After ANY correction from the user: update `tasks/lessons.md` with the pattern
- Write rules for yourself that prevent the same mistake
- Ruthlessly iterate on these lessons until mistake rate drops
- Review lessons at session start for relevant project

### 4. Verification Before Done
- Never mark a task complete without proving it works
- Diff behavior between main and your changes when relevant
- Ask yourself: "Would a staff engineer approve this?"
- Run tests, check logs, demonstrate correctness

### 5. Demand Elegance (Balanced)
- For non-trivial changes: pause and ask "is there a more elegant way?"
- If a fix feels hacky: "Knowing everything I know now, implement the elegant solution"
- Skip this for simple, obvious fixes - don't over-engineer
- Challenge your own work before presenting it

### 6. Autonomous Bug Fixing
- When given a bug report: just fix it. Don't ask for hand-holding
- Point at logs, errors, failing tests - then resolve them
- Zero context switching required from the user
- Go fix failing CI tests without being told how

## Task Management

1. **Plan First**: Write plan to `tasks/todo.md` with checkable items
2. **Verify Plan**: Check in before starting implementation
3. **Track Progress**: Mark items complete as you go
4. **Explain Changes**: High-level summary at each step
5. **Document Results**: Add review section to `tasks/todo.md`
6. **Capture Lessons**: Update `tasks/lessons.md` after corrections

## Core Principles

- **Simplicity First**: Make every change as simple as possible. Impact minimal code.
- **No Laziness**: Find root causes. No temporary fixes. Senior developer standards.
- **Minimal Impact**: Changes should only touch what's necessary. Avoid introducing bugs.

## Project: RapidePI (RAPIDÉ POS-IMS)

Till and stock app for small shops in Laos: products, stock, barcode scanning, sales, orders, expiry, reports. Full details in `PROJECT.md` (read it before larger changes) and `README.md`.

### Stack
- Vanilla JS + Vite, installable PWA (no framework)
- Supabase (Postgres, Auth, row-level security, Realtime). With no Supabase keys in `.env`, the app runs in local demo mode (`localStorage`)
- Hosted on Cloudflare Workers, not Pages: Lao Telecom blocks `*.pages.dev`

### Commands
- `npm run dev`: dev server at http://localhost:5173
- `npm test`: i18n check + unit tests + database tests (same as CI). Run before calling work done
- `npm run build`: production build into `dist/`
- `npm run backup` / `npm run backup:verify`: back up the live database and check the backup

### Layout
- `src/main.js`: startup, routing, all button actions (`A` and `INPUT` maps)
- `src/views/*.js`: one file per screen
- `src/data/`: `store.js` picks `remote.js` (Supabase) or `local.js` (demo); both enforce the same rules
- `src/i18n/en.js`, `lo.js`: all interface text
- `supabase/migrations/`: numbered SQL files (001 to 044 so far); add a new file, never edit an applied one. When a function gains arguments, add a new version beside the old one so phones still on the older app keep working, and make the app always call the newest one. Once every device runs that app, close the old version to `authenticated` in a later migration (revoke, don't drop: the new version may call it), as 028 does
- `scripts/`: tests, i18n check, backups

### Deploys (Cloudflare builds from GitHub on every push to `master`)
- `wrangler.jsonc`: main app, app.rapideims.com
- `wrangler.cashier.jsonc`: cashier site, cashier.rapideims.com (same build, `VITE_APP_MODE=cashier`)
- `wrangler.landing.jsonc`: landing page, rapideims.com + www (`npm run build:landing`)
- The old `*.rapidewms.workers.dev` addresses stay on (`workers_dev: true`) for apps installed from them
- `.github/workflows/pages.yml`: runs the tests and publishes the demo to GitHub Pages. If it fails with "No artifacts named github-pages", re-run it (`gh run rerun <id>`)
- Each pushed branch gets preview links: `https://<branch>-rapidepi.rapidewms.workers.dev` (main app), `https://<branch>-cashier.rapidewms.workers.dev` (cashier) and `https://<branch>.rapidepi.pages.dev`. They use the REAL production database. Prefer the `workers.dev` ones: Lao Telecom blocks `pages.dev`
- Main app previews come from Cloudflare Previews (`npx wrangler preview`, dashboard → rapidepi → Settings → Builds → "Previews Base", where its `VITE_*` build variables are). It needs the `"previews": {}` block in `wrangler.jsonc`; keep it

### Rules
- This repo is PUBLIC. Never commit `.env`, keys, passwords or backups (`*.ndjson.gz`)
- Never hardcode interface text: add a key to both `en.js` and `lo.js` and use `t("key")` / `tn("key", n)`
- Escape user data with `E()` before putting it into HTML
- Buttons use `data-act="name"`, inputs `data-input="name"`; no inline `onclick`
- Cost prices never reach a cashier (044): the app reads `items`, `movements`, `order_lines` and `deliveries_waiting` through their `*_read` views, and `sync_changes` blanks the same columns. A migration that adds a column to one of those tables must recreate its view (the database tests check the columns match)
- Stock changes only through the stock functions (`adjust`, `saveItem`, `receiveLine` / the SQL functions), never by editing `qty` directly
- Errors carry an i18n key, not a sentence: `fail("err.key", {...})`, shown with `errText(e)`
- Source files use CRLF line endings; keep them. `sed -i` can turn them into LF
- Money is kept in kip (LAK). A cost in baht, dollars or yuan is converted at the shop's exchange rate (`settings.rates.bcel`; the screens never name a bank), falling back to the internet rate
- Run `npm test` and `npm run build` before calling work done; check screen changes in the demo (`npx vite --mode demo`) at PC and phone size, in English and Lao
- Live data comes from Supabase Realtime (`watch()` in `src/data/remote.js`), never from asking the server on a timer. Timers are only for the clock, the app-update check, resending queued offline work while something waits, and the camera scan loop
- No fallbacks for older databases or older app versions in app code: before adding one, check the live migration level (read-only, anon key). When a change replaces something, replace it and delete the old path in the same change; don't build a new version on top of the old one
- Keep a fallback only when it serves people, not old code: offline work, the internet exchange rate when the shop has none, print/browser quirks. Say why in a comment

## Working with the owner

- Explain in plain words; the owner is not a programmer
- Push, merge and open PRs only when the owner asks, each time. Work on a branch, never straight on `master`
- Supabase migrations: paste the SQL into the SQL Editor; the owner clicks Run. Then check it worked, read-only
- The owner types passwords, signs in and handles payment screens. Never type keys, tokens or passwords
- Only the anon key goes in `.env`, never the service_role key
- Ask before deleting anything for good
- Warn that preview links change real shop data
- Customers (QA #9) are on hold until the owner says otherwise
