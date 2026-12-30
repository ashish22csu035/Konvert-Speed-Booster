# Konvert Speed Booster

A Shopify app that will audit store performance, diagnose problems, recommend fixes and
later apply safe optimizations.

**Current state: foundation, settings and an inert storefront integration.** Merchants can
audit a public storefront URL with Google PageSpeed Insights and reopen saved reports. The
Settings page stores a master optimization switch and a script exclusion list, publishes
them to the storefront, and shows whether the app embed is on. The storefront script reads
those settings but **contains no optimizations yet**: it never changes a store. The
Fix Center lists detected issues with their evidence (read-only), the Image Optimizer is an
analysis page that never changes images, and Monitoring is still a placeholder.

## Prerequisites

- Node.js 20.19+ (below 22) or 22.12+
- MySQL 8.0
- Docker Desktop (runs Redis for background jobs; see [Background jobs](#background-jobs-redis-and-worker))
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli) (`npm install -g @shopify/cli`)
- A Shopify Partner account (or Dev Dashboard access) and a development store
- A Google Cloud account, for a PageSpeed Insights API key

## Environment variables

| Variable | Who sets it | Example placeholder |
| --- | --- | --- |
| `DATABASE_URL` | You, in `.env` | `mysql://DB_USER:DB_PASSWORD@localhost:3306/konvert_speed_booster` |
| `SHOPIFY_API_KEY` | Shopify CLI in development | `your-app-client-id` |
| `SHOPIFY_API_SECRET` | Shopify CLI in development | `your-app-client-secret` |
| `SHOPIFY_APP_URL` | Shopify CLI in development | `https://your-app.example.com` |
| `SCOPES` | Shopify CLI, from `shopify.app.konvert-speed-booster.toml` | `read_themes,read_products,write_app_proxy` (see [Admin API scopes](#admin-api-scopes)) |
| `PAGESPEED_API_KEY` | You, in `.env` | `your-pagespeed-api-key` |
| `CRUX_API_KEY` | You, in `.env` (optional) | A Google key with the Chrome UX Report API enabled. Empty: `PAGESPEED_API_KEY` is used |
| `STOREFRONT_CREDENTIALS_KEY` | You, in `.env` (optional) | 32 random bytes, base64. Encrypts the storefront password saved in Settings; without it that feature shows as unavailable |
| `REDIS_HOST` | You, in `.env` | `127.0.0.1` |
| `REDIS_PORT` | You, in `.env` (also read by Docker Compose) | `6379` |
| `REDIS_PASSWORD` | You, in `.env` (also read by Docker Compose) | a long random string; required by `docker-compose.yml` |
| `REDIS_DB` | You, in `.env` (optional) | `0` (0-15) |

In production you must set all of them yourself in the host's environment: `npm start`
does not read `.env` for you. `.env` is ignored by git; never commit it.

## Setup

### 1. Install dependencies

```shell
npm install
```

### 2. Create the local database

In a MySQL shell as an administrator (`mysql -u root -p`), using your own password:

```sql
CREATE DATABASE konvert_speed_booster CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'konvert'@'localhost' IDENTIFIED BY 'CHOOSE_A_PASSWORD';
GRANT ALL PRIVILEGES ON konvert_speed_booster.* TO 'konvert'@'localhost';
```

Then copy `.env.example` to `.env` and put those details in `DATABASE_URL`.

### 3. Run migrations

```shell
npm run setup
```

This generates the Prisma client and runs `prisma migrate deploy`, which only applies
migrations that have not run yet. It never resets data.

To change the schema later, edit `prisma/schema.prisma` and run
`npx prisma migrate dev --name describe_the_change`. `migrate dev` needs permission to
create a temporary "shadow" database, and it may offer to **reset** your database if the
history does not match. Read its prompt, and never run it against production.

### 4. Select the app configuration (first time only)

The app's Shopify configuration is `shopify.app.konvert-speed-booster.toml`. It is the
only configuration file, and it belongs to the **Konvert Speed Booster** app in the
Shopify organization that owns it. The client ID it contains is not a secret.

```shell
npm run config:use konvert-speed-booster
```

This makes it the CLI's default for this folder, so later commands such as `npm run dev`
use it without asking. Your Shopify account must be a member of the app's organization;
otherwise the CLI reports "You are not a member of the requested organization".

Only use `npm run config:link` to connect this code to a *different* app. It writes a
new `shopify.app.<name>.toml` file.

### 5. Start the development server

```shell
npm run dev
```

Audits also need Redis and the background worker, in a second terminal:

```shell
docker compose up -d redis
npm run worker
```

See [Background jobs](#background-jobs-redis-and-worker).

Choose your development store when asked. The CLI creates a tunnel, supplies the Shopify
variables, applies pending migrations and starts the app. It also pushes the app
configuration (webhooks, scopes) and the theme app extension to a development preview on
that store; this is not a release to merchants.

If the app shows "server IP address could not be found", the free Cloudflare tunnel did
not come up. Use `npm run dev -- --use-localhost` (no webhooks reach you), or your own
tunnel with `npm run dev -- --tunnel-url https://your-tunnel.example.com:3000`.

### 6. Install and open the app

Press `p` in the CLI to open the preview, then approve the install. Afterwards the app is
under **Apps** in the store's admin. Clicking the app name opens the Dashboard; the other
sections are listed beneath it.

## PageSpeed Insights

### How it works

1. On the Audits page you choose a theme (the live theme or an unpublished one), a page
   (homepage, collection, product, cart or a custom URL) and Mobile or Desktop. The server
   turns that into a URL on the store's primary domain (`app/services/audit-target.server.js`).
   Unpublished themes are tested through Shopify's preview link (`?preview_theme_id=`).
2. The server validates the URL, saves the audit as **Queued** and adds an `audit-run` job
   to the Redis queue (`startAudit` in `app/services/run-audit.server.js`). The request
   returns at once; the page then polls `/app/audit-status/:id` every 3 seconds.
3. The background worker (`npm run worker`) takes the job, marks the audit **Running**,
   follows the URL's redirects to check that each one is public, reachable and not the
   password page, and calls the PageSpeed Insights v5 API three times in a row (T-16, see
   [Three-run median](#three-run-median-t-16)). Each call often takes 30-60 seconds; a call
   is abandoned after 80 seconds. The page shows "Run n of 3".
4. The median scores and lab metrics, up to 10 failing diagnostics and the structured
   evidence of the median run are saved, with the CrUX field data (T-14), and the audit
   becomes **Completed**. Temporary failures (Google rate limits or server
   errors, timeouts, network errors) put it back to **Queued** and are retried, up to 3
   attempts in all; anything else makes it **Failed** with a plain-language reason.
5. When the audit finishes, the page reloads its data: report, comparison and history
   update without a manual reload. Saved reports are read from the database; Google is not
   called again.

**The worker must be running for audits to progress.** Without it audits stay Queued (the
page says so after a minute) and are failed after 30 minutes. If Redis is down, starting an
audit fails immediately with "The background job service is unavailable".

The scores and metrics are Lighthouse **lab** results from a simulated test. Real-user
data comes from the CrUX API (T-14) and is shown in its own "Real visitors" panel,
labelled as page or whole-store data. It is never mixed with lab values. Audits saved before
T-14 still show the field data that PageSpeed returned at the time. A lab test cannot measure INP, so the lab panel says so
instead of showing Total Blocking Time as INP.

### The Audits page

| Section | Data source |
| --- | --- |
| Password warning | Admin API `onlineStore.passwordProtection.enabled`; shown only when it is `true` |
| Run a new audit | Admin API `themes` (live and unpublished, needs `read_themes`) and `shop.primaryDomain` |
| Live theme vs draft theme | Saved completed audits with the same page path and device; the live side counts only audits of today's live theme |
| Latest audit report | The newest completed audit: scores, Core Web Vitals (lab and real visitors), other lab metrics and detected issues |
| Audit history | The latest 25 audits; audits of a theme that is no longer live or was deleted are marked Outdated |

Notes:

- **Product page** and **Collection page**: choose one of the store's recent active items
  (needs `read_products`). Without that permission, the first product linked from the home
  page and `/collections/all` are used. **Cart page** is tested empty. **Custom URL** must
  be on the store's own domains.
- **Preview links**: Shopify answers `?preview_theme_id=` with a redirect to the plain URL
  and keeps the theme in a cookie, so for drafts Google is given the preview link itself
  (after the usual redirect safety checks). Whether Google's test then renders the draft has
  not been confirmed on a real store yet; see the manual checks below.
- **Issues** are the failing Lighthouse checks of the median run (performance, accessibility, SEO).
  Estimated savings are Lighthouse's own estimates, shown only when it gave one. Links go to
  the Resources page or Settings; the table's introduction links to the Fix Center.
- **Evidence from this run** (T-13) comes from Lighthouse 13's insight audits, saved under
  `report.insights`: the LCP element (selector and HTML snippet), its phases and the
  discovery checklist; render-blocking requests; third-party cost by vendor; images that
  could be smaller. Lighthouse 13 no longer returns the older audits
  (`largest-contentful-paint-element`, `render-blocking-resources`, `third-party-summary`).
  The parser is tested against a trimmed real response (`tests/fixtures/psi-lh13-insights.json`).
- **Before and after** (T-17) on a report compares it with the previous completed audit of the
  same page path on the same device, and says so when the theme or the number of runs differs.
- Audits saved before this change show "Not recorded" for page and theme, and no
  real-visitor data.
- One page and one device per audit, and one queued or running audit per store (enforced by
  the database). Batch audits are not supported.
- Safety rules for the queue: the job ID is `audit-<AuditRun id>`, so an audit cannot be
  queued twice; a job for an audit that has already finished is skipped; a job interrupted
  by a worker crash is picked up again by BullMQ, and an audit still Running 5 minutes
  after its last attempt started is failed as interrupted (a late result never overwrites
  that).

### Get and configure the API key

Google gave a request without a key a daily quota of zero when tested, so a key is
required.

1. In the [Google Cloud console](https://console.cloud.google.com/), create or pick a project.
2. Under **APIs & Services > Library**, enable **PageSpeed Insights API**.
3. Under **APIs & Services > Credentials**, choose **Create credentials > API key**.
4. Restrict the key to the PageSpeed Insights API.
5. Add it to `.env` and restart the dev server:

```
PAGESPEED_API_KEY="your-pagespeed-api-key"
```

The key is only used on the server and is sent to Google in a request header.

### Try an audit

1. Run `npm run dev`, open the app and go to **Audits**.
2. Choose a theme, page and device and click **Run audit**. The button shows the elapsed
   time while Google runs the test.
3. When it finishes, a banner shows the result, and the latest report, comparison and
   **Audit history** update on the same page. Each report also has its own page.

A password-protected storefront cannot be audited, and development stores are normally
password-protected. The Audits page warns about this, with a link to the password setting,
and an audit fails with a message saying so. PageSpeed cannot enter a password, so the app
does not store one. Use a public site or a live store.

### Limits

- One audit at a time per shop, 20 attempts and 60 PageSpeed requests per shop per hour.
- An audit with no progress for 5 minutes (no run finished) is marked Failed.

### Failure codes

Each failure has a code, a merchant-safe message and a `retryable` flag, defined in
`app/services/audit-error.server.js`. The server log shows only the audit ID, code and flag.
Neither the code nor the flag is saved to the database. Retryable failures are retried by
BullMQ (3 attempts in all), keeping the runs already finished.

| Retryable | Cases |
| --- | --- |
| Yes | `TIMEOUT`, `RATE_LIMITED` (HTTP 429), temporary `NETWORK_ERROR`, `UPSTREAM_SERVER_ERROR` for 500/502/503/504, temporary `DATABASE_ERROR` |
| No | `INVALID_URL`, `UNSAFE_URL`, `PASSWORD_PAGE`, `PAGE_NOT_FOUND`, `TOO_MANY_REDIRECTS`, `PAGE_NOT_ANALYSABLE`, `CONFIGURATION_ERROR`, `UPSTREAM_REJECTED`, `INVALID_RESPONSE`, `INTERNAL_ERROR`, and other network, server or database errors |

### URL safety (SSRF)

Only `http`/`https` on the default ports is accepted, without credentials. Local names and
private, loopback, link-local and other reserved IP addresses are refused, after DNS
resolution and again on every redirect. The server's own connections are pinned to the
checked address.

What this cannot control: Google loads the page from its own network and may follow
redirects there that the server did not see. The final URL it reports is checked before
results are saved.

## Settings and the storefront

### Settings page

**Settings** has four sections:

1. **Store connection**: the store, Connected or Disconnected, install date, live theme, the
   app embed status (from App Bridge; "Cannot verify" when Shopify does not confirm it), the
   storefront settings copy (Up to date, Waiting to sync or Sync failed, with Retry and the
   last send time) and what the runtime does.
2. **Optimization controls**, saved in the `ShopSettings` table:
   - **Enable storefront optimizations**: the master switch (kill switch). Off by default.
     With it on and no feature selected, the runtime only observes.
   - **Lazy-load video embeds** and **Predictive page prefetching**: one switch per
     optimization (Phase 3). Off by default; they act only while the master switch is on.
3. **Excluded resources** (stored as `excludedScripts`): up to 50 entries, added and removed one
   at a time, each part of a file's URL or a domain. Only URL characters are accepted, so an
   entry cannot break the storefront's JSON; the page and the server use the same rule
   (`app/settings/exclusions.js`). Exclusions win over every optimization rule. The always
   protected categories (Shopify core, checkout, payment, cart, consent, customer accounts,
   product functionality, theme scripts, the store's stylesheets, Konvert) are listed read-only.
4. **Storefront password**: see below.

Every saved change raises the settings' version number. There is no plan or billing section
yet.

### Storefront password (Resources scanner only)

A merchant can save the storefront password so **Resources > Scan storefront** can read a
password-protected store, the way a visitor does: the scanner posts the password to
`/password` on the store's own domain and keeps Shopify's session cookie in memory for that
scan only (`loginToStorefront` in `app/services/storefront-scan.server.js`).

- Stored in the `StorefrontAccess` table, encrypted with AES-256-GCM using
  `STOREFRONT_CREDENTIALS_KEY`; the shop's domain is bound to the ciphertext.
- Never returned to the browser (the page gets status only), never sent to the storefront,
  never put in a URL, never logged.
- **Test connection** tries it and records Connected, Password rejected or Could not check
  (at most once every 10 seconds).
- Deleted on uninstall, and with the shop on `shop/redact`.
- **PageSpeed audits cannot use it**: Google's test cannot log in.
- Whether Shopify accepts an automated login on every store is not guaranteed; it may ask for
  a captcha, which is reported as such.

## Dashboard

The Dashboard (`app/routes/app._index.jsx`) reads only existing data:

| Section | Source |
| --- | --- |
| Header | Store domain, live theme (Admin API), last audit date and device; **Run audit** opens Audits |
| Status banner | App embed status (App Bridge) and the saved settings: embed off, sync failed, optimizations off, waiting, cannot verify, or on |
| Setup progress | First completed audit; embed confirmed by Shopify; settings saved at least once and received by the storefront. Hidden when all three are done |
| Lighthouse scores | Latest completed audit (lab), with the range and median when the same page and device were audited more than once |
| Latest audit | Status of the newest audit (queued, running with "Run n of 3", completed or failed) |
| Lighthouse scores | Also labelled as the median of 3 runs when it is |
| Real shoppers — Core Web Vitals | CrUX field data from the latest audit (T-14), or the legacy PageSpeed field data; otherwise "No field data available yet" |
| Top fixes | The latest audit's failing checks (up to 5), plus the latest resource scan's recommendation count |
| Recent audits | Before/after against the previous comparable audit, and the last 5 audits |
| Fix Center | Number of issues detected, and recent fix actions with their status |
| Monitoring | Enabled schedules and the next run; real-user measurement count and LCP p75 (mobile, 7 days) |
| Latest alert | Sync failure, embed off, a regression alert from a scheduled audit, or a Performance drop of 10+ points between the last two audits of the same page and device |

Each section loads independently: if one source fails, that section says so and the rest
still show. Nothing is filled with sample data.

The decisions are in `app/dashboard/overview.js` (unit-tested).

### How the storefront gets the settings

1. Saving validates and stores the settings in MySQL.
2. The app writes the public part (`enabled`, `version`, `excludedScripts`, `features`,
   format number 2)
   to an **app-data metafield** (namespace `konvert_speed_booster`, key
   `storefront_config`) on the app's installation. No scope is needed, and Shopify deletes
   it on uninstall. Tokens, IDs and domains are never included.
3. The app embed prints it as inline JSON, so the storefront never calls this app's server.
4. The runtime (`extensions/speed-booster/assets/konvert-speed-booster.js`) validates it.
   Missing, unreadable or invalid settings, or the switch being off, leave it inactive.

If sending fails, the settings stay saved and the page shows **Retry sending**.

### The app embed (theme app extension)

`extensions/speed-booster/` adds the **Konvert Speed Booster** app embed. It does not edit
theme files. To try it on a development store, while `npm run dev` is running:

1. In the store admin, go to **Online Store > Themes**, duplicate the theme, and choose
   **Customize** on the copy.
2. Open **App embeds** (the puzzle-piece icon), turn on **Konvert Speed Booster**, and save.
3. Preview the copy. In the browser console, `window.KonvertSpeedBooster` shows the runtime's
   status, for example `{ status: "inactive", reason: "disabled", ... }`. The page source
   contains `<script id="konvert-speed-booster-config">` and
   `<script id="konvert-speed-booster-runtime">`.
4. Turn the embed off and save: both elements disappear.

The Settings page reports the embed on the **published** theme only (Shopify's
`app.extensions()` API). An embed turned on in an unpublished copy shows as "Not enabled"
there. That is expected.

`app.extensions()` can also leave out an extension that has not been **released** (likely
behaviour, not stated in Shopify's docs). While the theme extension exists only as a
`shopify app dev` preview, Shopify's list can leave it out
even though the theme editor shows the embed and the storefront loads it. The page then
shows "Cannot verify" (never "Not found" or "Enabled"), with a one-line summary of what
Shopify returned: extension types, handles and statuses only. Check the theme editor, or
`window.KonvertSpeedBooster` on the storefront, in that case.

Until Phase 3 the runtime was inert. It now observes the page and applies only the two
optimizations a merchant turns on; see **Storefront optimization (Phase 3)** below. It still
sends nothing to any server and never touches scripts, styles, the cart, checkout or consent.

### Webhooks and data retention

| Webhook | What the app does |
| --- | --- |
| `app/uninstalled` | Deletes the store's sessions (access tokens), marks the store Uninstalled. Settings and audits are kept, so a quick reinstall loses nothing. |
| `app/scopes_update` | Stores the new list of granted scopes on the store's session. |
| `shop/redact` (48 hours after uninstall) | Deletes everything stored for the store: sessions, settings and audits. |
| `customers/data_request`, `customers/redact` | Acknowledged. The app stores no customer data. |

Every webhook's signature is checked first; a bad signature gets 401. Each handler is safe
to receive more than once. A compliance request whose body names a different store from the
verified header is refused with 400, so one store's request can never delete another's data.

## Storefront optimization (Phase 3)

Lab measurements and how they were taken: [docs/phase3/lab-results.md](docs/phase3/lab-results.md).
Why scripts are never delayed: [docs/phase3/T-19-script-interception-feasibility.md](docs/phase3/T-19-script-interception-feasibility.md).

### Architecture

The storefront code lives in `storefront/src/` as small ES modules and is built into two files
in `extensions/speed-booster/assets/` with `npm run build:storefront` (Vite's esbuild, no new
dependency). Rebuild after changing `storefront/src/`; a test fails if the built files are stale.

| Bundle | Size | Loaded | Contains |
| --- | --- | --- | --- |
| `konvert-speed-booster.js` (core) | 9,995 bytes (budget 10,000) | `defer`, by the app embed | Config check, kill switch, resource timing, lazy embeds, prefetch |
| `konvert-speed-booster-observer.js` | 23,411 bytes | After `load` and idle time, only while optimizations are on, only from the same host as the core | Scanner, classifier, rules, inventory and report |

`window.KonvertSpeedBooster` (read-only) exposes `status`, `reason`, `runtimeVersion`,
`mode`, `features`, `whenObserved()`, `getInventory()`, `getReport()`, `getActions()` and
`rollback()`. Adding `?konvert=off` to any storefront URL turns everything off for that page
view, for support and comparison.

### Scanner

- **In the browser** (`storefront/src/scanner.js`): reads scripts, stylesheets, fonts, images,
  iframes and videos from the DOM and the Resource Timing API, read-only, capped at 400 items.
  Sizes and timings come only from the browser; where it gives none (cross-origin files without
  `Timing-Allow-Origin`) they are recorded as unknown, never estimated.
- **On the server** (`app/services/storefront-scan.server.js`, **Resources > Scan storefront**):
  fetches the home page plus one product and one collection page it links to, with the same
  URL-safety checks as audits (public hosts only, 5 redirects, 15 s, 3 MB). It sees the HTML
  only, so it has no sizes or timings. Password-protected stores cannot be scanned this way:
  open the storefront, run
  `copy(await KonvertSpeedBooster.whenObserved() && KonvertSpeedBooster.getReport())` in the
  console, and paste the result under **Import a browser report**. The server re-classifies
  imported reports and ignores their labels.

The last 5 scans per store are kept (`ResourceScan`, `ScannedResource`); a store can scan at
most once every 30 seconds.

### Classification

Each resource gets a kind (script, stylesheet, font, image, iframe, video, request, other), a
party (Shopify, theme, store file, Konvert, third party, unknown), a category (for example
checkout, consent, analytics, reviews, chat) from a vendor host table (`storefront/src/vendors.js`)
and a risk level:

- **critical**: categories marked critical in `vendors.js` (Shopify core, checkout, payments,
  consent and similar), theme scripts, the store's own stylesheets and Konvert itself. Never changed.
- **safe-candidate**: an optimization exists that does not change behaviour.
- **investigate**: worth a look (for example a blocking third-party script), not changed.
- **unknown**: not recognised; observed only.

### Rules engine

`storefront/src/rules.js`. Each rule has an id, a match, a category, an action, a safety level,
a priority, an enabled flag, exclusions, a reason and a validation step. The merchant's
exclusions are checked first, then rules by priority; the first match wins.

| Rule | Priority | Outcome |
| --- | --- | --- |
| `protect-critical` | 900 | protected |
| `lazy-video-embed` | 500 | eligible (when the feature is on), otherwise available |
| `defer-blocking-third-party-script` | 300 | recommendation only |
| `lazy-offscreen-image`, `eager-first-screen-image`, `oversized-image` | 250 to 230 | recommendation only |
| `preconnect-third-party-font` | 200 | recommendation only |
| `observe-unknown` | 100 | observe |

### Supported optimizations

- **Lazy-load video embeds** (T-27): YouTube and Vimeo iframes more than one screen plus
  400 px below the top are held (no `src`) and restored 400 px before they scroll into view.
  The iframe keeps its size, so there is no layout shift. Skipped: players controlled by the
  theme (`enablejsapi=1`, `api=1`), autoplay or background videos, iframes that already set
  `loading`, iframes inside forms or hidden, `srcdoc` iframes, excluded URLs, and browsers
  without `IntersectionObserver`. Dawn's own videos sit in `<template>` and load on click;
  they are left alone. Consent attributes and titles are kept on the iframe.
- **Prefetch** (T-23): Speculation Rules, prefetch only (never prerender), `moderate`
  eagerness, product, collection, page and blog links only. Never cart, checkout, account,
  apps, search, password, `nofollow`, new-tab or download links, or links marked
  `data-konvert-no-prefetch`. Skipped when the visitor has data saving or a 2G connection.
  **Shopify already adds equivalent rules to Online Store pages**, in a `Speculation-Rules`
  response header (often with an empty `{}` rules tag). Page scripts cannot read headers,
  so the runtime defers: it skips any page with a rules tag (`page-has-speculation-rules`,
  the empty `{}` included) and otherwise assumes Shopify's header rules
  (`native-prefetch-assumed`). It installs its own rules only with a current permission in
  its config (`prefetchUntil`), which the server never publishes: Shopify sends the header
  only to browser-like requests, so the server scan can record native rules as present
  (per page, in the scan's `pages`) but can never prove them absent. In practice the
  feature adds nothing on live stores today; the admin says so (Speed Booster page,
  `app/prefetch/status.js`) instead of reporting Konvert as prefetching. The permitted
  path is exercised only in the local lab. preconnect and dns-prefetch are
  recommendations, because adding them after the page has loaded does not help.
- **Not offered**: delaying, deferring or blocking scripts (T-26). The T-19 spike showed it
  breaks dependent code and cannot be done reliably from an app embed; the inventory
  recommends what to raise with the app vendor instead.

`rollback()` restores every held embed and removes Konvert's prefetch rules.

### Browser support and limits

- Tested in headless **Chrome 159 and Edge 159** only. **Firefox and Safari have not been
  tested.** Firefox and Safari do not support Speculation Rules, so prefetch adds nothing there.
- The core runs `defer`, after the theme's own scripts; it cannot affect anything that
  already ran.
- No sizes, timings or savings are shown unless a browser measured them.

### Safety

- Off by default at every level; the master switch and `?konvert=off` stop everything.
- Nothing is sent from the storefront to any server. Reports leave the browser only when the
  merchant copies one by hand. No form values, cookies, storage, personal data or query
  strings are read or stored (URLs are kept without query and hash).
- No global browser APIs are patched; scripts are never modified.
- Every runtime step is wrapped so an error disables only that step and is reported as
  `error-in-<step>`.

### Lab tools

`tools/browser-lab/` drives installed Chrome and Edge over the DevTools protocol (no
dependencies). They are for development only and are not part of the app:

```shell
node tools/browser-lab/interception-spike.mjs   # T-19 experiments
node tools/browser-lab/runtime-lab.mjs          # runtime on public theme demo stores
node tools/browser-lab/actions-lab.mjs          # lazy embeds and prefetch on local pages
node tools/browser-lab/actions-lab.mjs --only=prefetch   # prefetch next to native rules (no internet)
```

## Audits, field data and monitoring (T-14 to T-18, T-29, T-30)

### Three-run median (T-16)

Each queued audit makes **three** PageSpeed runs on the worker and saves their median
scores and metrics. The detailed evidence (opportunities, LCP element, insights) comes from
the run whose performance score is the median, and the report says so ("Evidence from run
2"). Each finished run is saved to `AuditRun.runResults` as it completes, so a retry after a
crash or a retryable error (rate limit, timeout) continues with the runs still missing. A
non-retryable error fails the audit, and no partial median is ever saved. The temporary
run data is cleared when the audit finishes. Every PageSpeed request is counted
(`AuditRun.psiRequests`), and a store may send at most 60 an hour (20 audits).

### Field data from the Chrome UX Report (T-14)

When an audit completes, the worker requests field data for the tested URL from the
[CrUX API](https://developer.chrome.com/docs/crux/api), then for the origin if the URL has
too little traffic. The report shows p75, rating and the good / needs improvement / poor
split for LCP, INP, CLS, FCP and TTFB. It also shows the collection period and whether the
data is for the page or the whole site. When Google has no data, it says so. Lab values are
never shown in place of field data. Results are cached per store, URL and device for 24
hours (`CruxSnapshot`). Errors are not cached, and an error does not fail the audit.

The CrUX API needs a key with the **Chrome UX Report API** enabled in Google Cloud. Use
`CRUX_API_KEY`, or enable that API for the PageSpeed key.

If reports say Google refused the request: on 2026-12-22 the configured key worked for
PageSpeed (HTTP 200) but CrUX answered `403 PERMISSION_DENIED`, reason `ACCESS_DENIED`. That
is exactly what CrUX answers to a request with **no** key, while a malformed key gets
`API_KEY_INVALID`. So the key is valid but its Google Cloud project has no access to the
Chrome UX Report API. Fix it in Google Cloud: in the key's project, open **APIs &
Services > Library**, enable **Chrome UX Report API**, and if the key has API restrictions,
add that API to them. Then run a new audit; nothing in the app needs to change.

### Page-type picker (T-15)

The Audits form offers Homepage, Product, Collection, Cart and Custom URL. For product and
collection pages you choose from the store's recent items, and the server looks the handle
up again. A custom URL must be on the store's own domains. Other sites are refused.

### Admin API scopes

| Scope | Why |
| --- | --- |
| `read_themes` | Lists themes so drafts can be audited; reads theme files for Fix Center proposals |
| `read_products` | The product and collection picker; the Image Optimizer's product image metadata |
| `write_app_proxy` | Required by Shopify for any app with an `[app_proxy]` section (the RUM endpoint). It lets Shopify route `/apps/konvert/*` on the store to the app; it gives no access to store data |

Nothing writes to products or themes. When the scope list changes, Shopify asks every store
to approve the new scopes the next time someone opens the app (with `shopify app dev`, after
the config is pushed). Until a store approves, the picker and the product image list show
that permission is missing, and everything else keeps working. The development store
(`trial-upgrade-dev`) has already approved all three: its saved session lists
`read_products,read_themes,write_app_proxy`. Every other store that installed earlier
must approve them once.

`write_themes` is **not** requested, and won't be: Konvert never edits theme code. Fix
Center theme changes are recommendations that the merchant makes (see below).

### Real-user monitoring (T-29)

When **Real-user monitoring** is on in Settings, the app embed loads `konvert-rum.js`
(the `web-vitals` library). It loads for the chosen share of page views (1–100 %, default
10 %) and never when the visitor has Data Saver on. When the page is hidden, the script
sends one small report to `/apps/konvert/rum` with the page type (from the theme template),
the device class and the LCP, INP, CLS, FCP and TTFB values. It sends no URL, query string,
form contents, cookies, visitor ID or element names.

Shopify forwards the report through the **App Proxy** (`[app_proxy]` in the TOML) to
`/proxy/rum`. That route verifies the proxy signature, so the shop comes from Shopify and
never from the browser. It accepts only POST bodies of at most 1 KB, applies a rate limit of
600 reports per store per minute (Redis, with an in-process fallback), validates every field
and value range, and stores the values only for installed stores that have RUM and
optimizations on. The proxy URL in the TOML is a placeholder. `shopify app dev` replaces it
with the tunnel, and a deploy uses the production URL.

The Monitoring page shows the p75 of the last 7 days by device, and daily p75s for 28 days.
These are labelled as Konvert's own measurements, separate from Google's CrUX data. p75 is
the nearest-rank 75th percentile of the stored values. A value with fewer than 30 samples
(`MIN_RUM_SAMPLES`) is shown as "not enough data" and isn't rated. Each page view sends each
metric at most once (the first value reported when the page is hidden), so one view can't be
counted twice.

On a password-protected store, Shopify only passes the report through the App Proxy for
visitors who have entered the storefront password. Requests without that cookie are
redirected to `/password` before they reach the app.
Retention: raw values 7 days, daily aggregates 90 days, CrUX cache 7 days.

### Scheduled audits and regression alerts (T-30)

On the Monitoring page you can schedule up to 5 daily or weekly audits per store, at an
hour in the store's time zone (read from Shopify). The schedules are rows in MySQL. The
worker registers three recurring BullMQ jobs at start-up, using fixed scheduler IDs so a
restart never duplicates them:

| Job | Every | Does |
| --- | --- | --- |
| `schedule-tick` | 5 minutes | Starts due schedules; each run is claimed with a conditional update, so only one worker starts it |
| `rum-aggregate` | hour | Daily RUM aggregates for yesterday and today (UTC) |
| `monitoring-cleanup` | day | Deletes monitoring data past retention |

If the worker was down, a missed schedule runs once when it is back, not once per missed
day. A scheduled audit is compared with the median of the previous 2–3 completed audits of
the same page and device. An in-app alert is raised only when a metric is worse by more than
both margins: performance −10 points; LCP +500 ms and +20 %; TBT +200 ms and +30 %;
CLS +0.05. The thresholds are one list, `REGRESSION_RULES` in `app/schedules/regression.js`;
there is no per-store setting. A regression that persists is reported **once**: later
audits of the same schedule that still show it only update the alert ("still present"). The
alert is closed automatically when a scheduled audit no longer shows it, and a new regression
after that raises a new alert. Alerts appear on the Monitoring page and the Dashboard. No
email is sent.

Each scheduled audit costs 3 PageSpeed requests and counts towards the store's limit of 60
per hour. A schedule refused by that limit is recorded as Skipped, and it runs again at its
next time.

## Background jobs (Redis and worker)

Background jobs (T-11) use [BullMQ](https://docs.bullmq.io/) on Redis. Redis holds only the
job queue; MySQL stays the application database. Jobs carry record IDs, never tokens,
passwords or customer data.

| Part | Where | Role |
| --- | --- | --- |
| Redis 7 | `docker-compose.yml` | Queue storage. Bound to `127.0.0.1`, password required, append-only persistence in the named volume `konvert-redis-data`, `maxmemory-policy noeviction` (required by BullMQ), health check |
| Producer | `app/jobs/queue.server.js` | Used by the web app to add jobs. Fails within 5 s with `QUEUE_UNAVAILABLE` when Redis is down |
| Worker | `app/jobs/worker.js` (`npm run worker`) | A separate process that runs jobs. Never part of the web server |
| Retry rules | `app/jobs/run-job.server.js` | 3 attempts with exponential backoff (30 s, 60 s), but only for errors classified as `retryable`; everything else and unknown job types fail at once |
| Handlers | `app/jobs/handlers.server.js` | Job types: `audit-run` (T-12, see [How it works](#how-it-works)) and `system-ping` (health check) |

**Duplicate prevention:** every job is added with a deterministic ID (`jobIdFor`, e.g.
`audit-<AuditRun id>`). A job whose ID already exists, whether waiting, running or
recently finished, is not added again. Finished jobs are kept for 7 days (failed: 30 days)
and then removed.

**Shutdown:** on SIGTERM or SIGINT the worker stops taking jobs, waits up to 90 s for
running ones, closes Redis and exits. A job cut off by a crash is picked up again by the
next worker (BullMQ "stalled" recovery, once). On Windows, Node does not deliver SIGTERM;
Ctrl+C in the worker's terminal sends SIGINT.

### Start, stop and verify Redis

Set `REDIS_PASSWORD` in `.env` first (see `.env.example` for a generator command).

```shell
docker compose up -d redis      # start; downloads redis:7-alpine the first time
docker compose ps               # STATUS should read "Up ... (healthy)"
docker compose logs redis       # Redis log
docker compose stop redis       # stop; queued jobs are kept
docker compose down             # remove the container; the volume (and jobs) remain
```

Never use `docker compose down -v` unless you mean to delete every queued job.

### Run and check the worker

In a second terminal, next to `npm run dev`:

```shell
npm run worker        # leave running; logs job IDs and outcomes only
npm run jobs:check    # in a third terminal: adds a ping job and waits for the worker
```

`jobs:check` prints `OK: processed by a worker at ...` when Redis, the queue and the worker
all work. The worker reads `DATABASE_URL`, `PAGESPEED_API_KEY` and the `REDIS_*` variables
from `.env` locally (it does not get them from the Shopify CLI); restart it after changing
them or after pulling code changes. In production run the same image twice: one container with `npm run docker-start`
(web) and one with `npm run worker`, both with the `REDIS_*` variables set.

## Checks

```shell
npm run lint
npm test
npm run build
npm run build:storefront   # only after changing storefront/src/
```

The Redis queue tests (`tests/jobs.redis.test.js`) are skipped unless `TEST_REDIS_DB` names a
Redis database other than `REDIS_DB`. They use their own key prefix and delete their keys:

```powershell
$env:TEST_REDIS_DB = "15"; node --env-file=.env --test tests/jobs.redis.test.js; Remove-Item Env:TEST_REDIS_DB
```

With both test databases set, `npm test` runs every test (the 2026-12-22 run: 372 tests,
372 passed, none skipped). `npm test` needs no network or API key. The database tests (shop isolation, the audit
lifecycle, settings, uninstall and data deletion) are **skipped** unless you give them a
separate test database whose name contains `test`. As a MySQL administrator:

```sql
CREATE DATABASE konvert_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON konvert_test.* TO 'konvert'@'localhost';
```

Then in PowerShell:

```powershell
$env:DATABASE_URL = "mysql://konvert:YOUR_PASSWORD@localhost:3306/konvert_test"
npx prisma migrate deploy
$env:TEST_DATABASE_URL = $env:DATABASE_URL
npm test
Remove-Item Env:DATABASE_URL, Env:TEST_DATABASE_URL
```

## What has been verified

**By automated or scripted tests** (locally, with mocked PageSpeed and Admin API responses):
URL validation, response parsing, error handling, shop isolation, migrating a MySQL 8.0
database that already had sessions, settings validation and storage, the storefront sync,
webhook signatures, uninstall and data deletion, and that the storefront runtime changes
nothing on a page. The webhook routes were also exercised over HTTP against a built server.

**Still to check by hand:**

- [ ] The app installs and opens in Shopify Admin (real OAuth).
- [ ] Settings saves, and the storefront copy reports "Up to date" against real Shopify.
- [ ] The app embed appears under App embeds, prints the saved settings, and turns off
      cleanly; the Settings page shows its status.
- [ ] The theme still works with the embed on: variant picker, add to cart, cart drawer,
      navigation, search and the consent banner, with no console errors.
- [ ] A real audit with your API key completes, and its numbers are close to
      [pagespeed.web.dev](https://pagespeed.web.dev/) for the same URL. The parser has only
      been tested against hand-written sample responses.
- [ ] A real audit of a heavy page finishes without a tunnel timeout.
- [ ] The loading state, history links and report look right on desktop and mobile.
- [ ] After approving `read_products`, the product and collection picker lists real items.
- [ ] A queued audit shows "Run 1 of 3" to "Run 3 of 3", and the report shows the median.
- [ ] Field data loads once the CrUX API is enabled for the key.
- [ ] With RUM on, a storefront visit stores samples and the Monitoring page shows them.
- [ ] A daily schedule starts at the chosen local hour.
- [ ] A runtime fix applies and rolls back; a theme proposal shows the right line for a
      draft theme.

## Project layout

| Path | Purpose |
| --- | --- |
| `app/shopify.server.js` | Shopify configuration: OAuth, session storage, `authenticate` |
| `app/db.server.js` | The shared Prisma (database) client |
| `app/routes/` | One file per URL; file names map to paths |
| `app/routes/app.jsx` | Layout for the embedded app: session check and sidebar navigation |
| `app/routes/app.*.jsx` | The section pages (`app._index.jsx` is the Dashboard) |
| `app/routes/auth.*` | Login and OAuth routes |
| `app/routes/webhooks.*` | Webhook handlers: uninstall, scope changes and privacy compliance |
| `app/routes/app.settings.jsx` | The Settings page |
| `app/settings/status.js` | Wording for the embed, sync and runtime status |
| `app/settings/use-embed-status.js` | App embed status hook shared by Dashboard and Settings |
| `app/settings/exclusions.js` | Excluded resource rules and the always-protected list |
| `app/dashboard/overview.js` | Dashboard banner, setup progress, score range and alerts |
| `app/services/storefront-access.server.js` | Encrypted storefront password: save, test, remove, read for scans |
| `app/services/shop-settings.server.js` | Settings validation and storage, scoped by shop |
| `app/services/storefront-config.server.js` | Publishes settings to the app-data metafield |
| `app/services/shop-lifecycle.server.js` | Install, uninstall and compliance data handling |
| `extensions/speed-booster/` | Theme app extension: the app embed and the built storefront runtime |
| `storefront/src/` | Storefront runtime source (scanner, classifier, rules, optimizations) |
| `scripts/build-storefront.mjs` | Builds the storefront bundles |
| `scripts/jobs-check.mjs` | `npm run jobs:check`: end-to-end queue check |
| `app/jobs/` | Background jobs: Redis settings, producer, worker, retry rules, handlers |
| `docker-compose.yml` | Local Redis for the job queue |
| `app/routes/app.resources.jsx` | The Resources page (inventory) |
| `app/services/storefront-scan.server.js` | Server-side storefront HTML scan |
| `app/services/resource-inventory.server.js` | Scan storage, report import, inventory queries |
| `app/resources/format.js` | Labels and formatting for the inventory |
| `tools/browser-lab/` | Development-only browser experiments |
| `docs/phase3/` | T-19 report and lab results |
| `app/routes/_index/` | Public landing page outside Shopify Admin |
| `app/navigation/sections.js` | Section names, paths and descriptions |
| `app/components/` | Reusable UI; `audits/` holds the form, history and report |
| `app/audits/format.js` | Display formatting for scores, metrics and dates |
| `app/audits/targets.js`, `compare.js`, `issues.js` | Audits page: page and theme labels, live vs draft comparison, issue rows |
| `app/audits/median.js`, `before-after.js` | 3-run median report and before/after comparison of two audits |
| `app/audits/field.js`, `app/services/crux.server.js` | CrUX metric definitions; the CrUX API request and cache |
| `app/schedules/`, `app/services/schedules.server.js` | Schedule times (time zones), regression rules; schedule storage and the tick |
| `app/rum/`, `app/services/rum.server.js`, `app/routes/proxy.rum.jsx` | RUM payload checks, App Proxy endpoint, storage, aggregation, retention |
| `app/jobs/schedulers.server.js` | Recurring worker jobs |
| `app/fixes/fix-types.js`, `fix-actions.server.js`, `theme-fix.server.js` | Fix Center types and statuses, actions, theme file proposals |
| `app/images/catalog.js`, `products.server.js` | Image Optimizer findings; read-only product media query |
| `app/routes/app.monitoring.jsx` | The Monitoring page (alerts, schedules, real users) |
| `app/fixes/rules.js` | Fix Center issue rules |
| `app/images/analysis.js` | Image Optimizer read-only analysis |
| `docs/phase4/` | T-32 Image Optimizer design |
| `app/services/audit-target.server.js` | Themes, password state and primary domain from the Admin API; audit URLs |
| `app/services/run-audit.server.js` | The audit workflow and its limits |
| `app/services/url-safety.server.js` | URL validation and redirect checks |
| `app/services/pagespeed.server.js` | The PageSpeed Insights request |
| `app/services/psi-report.server.js` | Extracts the values we keep from the response |
| `app/services/audit-store.server.js` | Audit database queries, scoped by shop |
| `app/services/config.server.js` | Reads server-only settings |
| `tests/` | Automated tests |
| `prisma/` | Database schema and migrations |
| `shopify.app.konvert-speed-booster.toml` | App settings synced to Shopify: scopes, webhooks and API version |

Files ending in `.server.js` run only on the server and are never sent to the browser.

## Database

| Table | Contents |
| --- | --- |
| `Session` | Shopify OAuth sessions, including access tokens. Protect the database and its backups. |
| `Shop` | One row per store: domain, install state (Installed/Uninstalled) and dates |
| `ShopSettings` | One row per store: master switch, feature switches, script exclusions, version and sync state |
| `StorefrontAccess` | At most one row per store: the encrypted storefront password and its test status |
| `ResourceScan` | One row per storefront scan or imported report (last 5 kept per store) |
| `ScannedResource` | The resources found by a scan, with their classification |
| `AuditRun` | One row per audit attempt: URL, device, page type, theme (ID, name, live or draft), status, scores and report JSON (median of runs; includes CrUX field data), run progress, PageSpeed requests used, schedule |
| `CruxSnapshot` | CrUX field data cache per store, URL and device (24 hours; deleted after 7 days) |
| `RumSample` | Real-user metric values: page type, device class, metric, value, time. No URL or visitor data (7 days) |
| `RumDaily` | Daily RUM aggregates per page type, device and metric: count, p75, good / needs work / poor (90 days) |
| `AuditSchedule` | Scheduled audits: page, device, daily or weekly, hour, time zone, next run, last outcome |
| `AuditAlert` | Regression alerts from scheduled audits: one per regression and metric, with the latest audit that still shows it and when it was resolved |
| `FixAction` | Fix Center actions: type, status, proposal (for theme changes: file, line, current and suggested code), dates and full status history. `backupContent` / `backupChecksum` are no longer written (kept so no column is dropped) |

Deleting a `Shop` row deletes its settings, audits, scans, monitoring data, schedules, alerts and fix actions. Sessions are linked by domain.

Apply new migrations with `npm run setup`. Stop `npm run dev` first: on Windows it locks a
Prisma file and generation fails with `EPERM`.

## Fix Center and Image Optimizer

**Fix Center** (`/app/fix-center`; rules in `app/fixes/rules.js`, actions in `app/fixes/`)
lists issues from the latest completed audit and the latest resource scan, with evidence,
cause, steps, risk and verification. Each issue can become an action (`FixAction`) of one of
three types:

| Type | Issues | What happens |
| --- | --- | --- |
| A, automatic (Konvert setting) | Video embeds loading with the page | Shows the setting change. After your approval, Konvert saves it and publishes it to the storefront. It can be rolled back. The only kind of fix Konvert applies itself |
| B, guided theme code change | LCP image is lazy-loaded | For an **unpublished** theme you choose, Konvert reads the theme files (read-only) and looks for the one `loading="lazy"` line next to the image's own class names. It shows the real file, line number, the current and suggested line, the surrounding code, and step-by-step instructions. **You** make the change in Shopify's code editor and click "I made this change". If no single line matches, it says so and recommends nothing |
| C, manual | All others | Steps to follow; you click "I made this change" |

Statuses: Available (waiting for you) → for settings: Awaiting approval → Approved →
Applying → Applied; for B and C: Verification pending once you mark the change made → then
Verified or Failed. Settings can also be Rolled back, and any open action can be Rejected or
Dismissed.

A fix is **Verified** only when a later audit of the same page and device (for theme
changes, of the same unpublished theme), or a later scan for scan issues, *checked* for the
issue and no longer found it. A later audit that couldn't check, for example because the LCP
element is now text rather than an image, leaves the fix waiting for verification. If the
issue is still detected, the fix is marked Failed. You can click "I tried again" after
another change, and only audits after that count. Every status change is saved with its time
(`FixAction.history`) and shown in Fix history. Clicking a button never verifies anything.

Konvert has no code that writes theme files and doesn't request `write_themes`. It never
changes the live theme, never touches checkout or payment scripts, never defers scripts, and
never deletes CSS or JavaScript.

**Image Optimizer** (`/app/image-optimizer`) is read-only. It analyses Lighthouse's image
list, the scan's image findings and, with `read_products`, the media of up to 25 products
(10 images each). Findings include very large source images, large files, PNG photos, missing
dimensions, images without `srcset`, missing or weak alt text, and which image is the LCP
element. Each is labelled **Confirmed** (from Shopify metadata or the audit) or
**Suspected** (inferred). You can filter by finding and confidence and sort by size or
product. Savings figures come only from Lighthouse. Konvert never compresses, replaces or
reorders media.

## Current limitations

- Field data needs a Google key whose project has the Chrome UX Report API enabled (see
  [Field data](#field-data-from-the-chrome-ux-report-t-14)). Until then reports show
  "Field data could not be loaded". CrUX parsing has only been tested with sample responses.
- Theme code changes are always made by the merchant (by design).
- Audits need the separate worker process; `npm run dev` does not start it.
- Progress is a status (Queued, Running, attempt number) and elapsed time, not a percentage:
  PageSpeed reports no progress while it runs.
- No theme selection or theme file scanning; storefront scanning reads rendered pages only.
- Password-protected storefronts cannot be audited.
- History shows the latest 25 audits; there is no pagination or deletion.
- Stores that installed earlier must approve `read_products` before the picker and the
  product images work.
- RUM has not been tested in a real browser on a storefront. On the development store, the
  App Proxy was checked with real requests: unsigned and forged requests are refused, and
  requests without the storefront password cookie are redirected to `/password` by Shopify.
- The storefront runtime offers two optimizations (video embeds, prefetch); scripts are never
  delayed. Firefox and Safari are untested.
- Alerts are in-app only (no email). No billing.

## Next phase

The roadmap items T-14, T-15, T-16, T-18, T-29, T-30, Fix Center execution and the Image
Optimizer enhancements are implemented and tested automatically. They await manual
verification in Shopify Admin and on a development store (see the checklist above).
