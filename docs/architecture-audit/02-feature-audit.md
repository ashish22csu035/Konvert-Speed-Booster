# 02 — Feature audit

For each feature: purpose, entry point, frontend flow, backend flow, database flow, and a status with evidence. "Status" uses the classes from the audit request. A page existing, or a model existing, was **not** taken as proof that a feature works.

Common pattern for every admin page (VERIFIED):

- Each page is a React Router route with a `loader` (runs on the server for GET) and sometimes an `action` (runs on the server for POST).
- The page calls `authenticate.admin(request)` and takes the store from `session.shop`.
- Data reaches the browser as the loader's return value (no separate REST API).
- Buttons submit to the same route's action, through a React Router `fetcher` or `<Form>`.
- No page stores data in `localStorage` or cookies. State lives in React state and the URL's query string.

## Status overview

| # | Feature | Status | One-line reason |
|---|---|---|---|
| 1 | Dashboard | Fully implemented (read-only overview) | Every value comes from real queries; its "issue count" inherits defect C-1 |
| 2 | Performance Audit (PSI) | Fully implemented, **requires the worker and Redis** | Web queues, worker runs 3 PSI runs, median saved, page polls |
| 3 | Resources | Partially implemented | Server scan and paste-import work end to end; the embed never sends data on its own |
| 4 | Predictive prefetch | Implemented, but by design does nothing in production | Runtime defers to Shopify unless a permission arrives that production never sends |
| 5 | Fix Center | Partially implemented / **broken for scan issues** | Audit issues work; scan issues never appear (C-1); only one RUNTIME fix exists and it is unreachable |
| 6 | Image Optimizer | Partially implemented (advisory only) | Product images and Lighthouse data work; scan-image section is always empty (C-1) |
| 7 | Monitoring | Fully implemented, requires the worker | Schedules, alerts, RUM views all wired |
| 8 | Settings | Fully implemented | Every field validated, saved, published and consumed |
| 9 | Storefront access (password) | Fully implemented | Encrypted, tested, used only by the server scan |
| 10 | Theme app embed | Fully implemented | Prints config, loads deferred core |
| 11 | RUM | Fully implemented, gated by two switches and the worker | Beacon → App Proxy → MySQL → hourly aggregate → Monitoring |
| 12 | CrUX | Fully implemented, worker only | Fetched after each audit, cached 24 h, saved in the report |
| 13 | Scheduled audits | Fully implemented, worker only | Rows in MySQL, claimed every 5 minutes |
| 14 | Alerts | Fully implemented, in-app only | No email or other notification (NOT IMPLEMENTED) |
| 15 | Speed Booster page | Fully implemented (read-only status page) | Reads settings and prefetch evidence |
| 16 | Lazy video embeds | Fully implemented (storefront) | Verified in the browser lab earlier; real-store effect not measured |
| 17 | Lifecycle and privacy webhooks | Fully implemented | Uninstall, scope update, 3 compliance topics |
| — | Plan/billing | NOT IMPLEMENTED | The Settings description mentions "plan"; there is no billing code |
| — | Email/notification delivery | NOT IMPLEMENTED | Alerts are in-app only |

---

## 1. Dashboard (`/app`)

- **Purpose:** one overview: latest scores and Core Web Vitals, setup progress (embed on, settings synced, first audit), top issues, recent fixes, schedules, alerts, RUM.
- **Entry point:** [app/routes/app._index.jsx](../../app/routes/app._index.jsx). There is no action.
- **Frontend:** renders loader data. In the browser, `useEmbedStatus` asks App Bridge (`shopify.app.extensions()`) whether the embed is on ([use-embed-status.js](../../app/settings/use-embed-status.js)); the result is not stored.
- **Backend:**
  - `getShopSettings`;
  - `listAudits`, `findLatestCompletedAudit`, `loadStoreContext` (Admin API), `latestScanSummary`;
  - then optional parts wrapped so one failure shows "could not be loaded" instead of breaking the page: previous audit, scan findings, fix actions, schedules, alerts, and RUM (only when `rumEnabled`).
  - Banner and setup logic: [app/dashboard/overview.js](../../app/dashboard/overview.js).
- **Database:** reads only (plus `failStaleAudits` writes, and settings or shop creation on first use).
- **Status:** **Fully implemented.** The "issues" count is built by `buildFixList`, so it never includes scan issues (C-1).

## 2. Performance Audit (`/app/audits`)

- **Purpose:** test a page (home, collection, product, cart, or a custom URL on the store) on the live theme or an unpublished theme, with PSI on mobile or desktop.
- **Entry point:** [app/routes/app.audits.jsx](../../app/routes/app.audits.jsx); the form is `AuditForm`, submitted through a fetcher.
- **Frontend flow:**
  1. The loader returns recent audits, a theme comparison, the latest report, store context and `hasApiKey`.
  2. Submit posts `pageType`, `theme`, `url`, `handle`, `device`.
  3. The action returns `{ auditId, status: "QUEUED" }`.
  4. `useAuditStatus` polls `GET /app/audit-status/:id` every 3 s ([use-audit-status.js](../../app/audits/use-audit-status.js)); when the audit ends it revalidates the loader once.
- **Backend flow:**
  1. `loadStoreContext` (Admin API: primary domain, password flag, themes, products and collections).
  2. `resolveAuditTarget`: builds the URL, refuses other sites, re-looks up product or collection handles in the shop's own catalogue, adds `preview_theme_id` for drafts ([audit-target.server.js:277](../../app/services/audit-target.server.js#L277)).
  3. `startAudit` → `prepareAudit`:
     - checks the device;
     - `validatePublicUrl` (SSRF guard);
     - `findOrCreateShop`, `failStaleAudits`;
     - hourly limits: 20 audits and 60 PSI requests per shop;
     - `createRunningAudit` (QUEUED).
  4. `enqueueJob("audit-run", { auditId, keepRequestedUrl })` ([run-audit.server.js:355](../../app/services/run-audit.server.js#L355)).
  5. The worker runs `processAuditJob`: 3 PSI runs, median, CrUX, `completeAudit`, then the follow-up (regressions, fix verification). See [06-audit-and-monitoring.md](06-audit-and-monitoring.md).
- **External services:** Shopify Admin API (web); Google PSI and CrUX (worker).
- **Database:** AuditRun (all lifecycle fields), CruxSnapshot.
- **Status:** **Fully implemented**, provided Redis and the worker run. Without the worker, audits stay QUEUED and are failed after 30 minutes ([audit-store.server.js:95](../../app/services/audit-store.server.js#L95)). Small bug: the report page always says "one PageSpeed run" ([app.audits_.$auditId.jsx:88](../../app/routes/app.audits_.$auditId.jsx#L88)).
- **Cannot audit password-protected stores:** PSI cannot log in. The page warns, and the reachability check refuses `/password` redirects.

## 3. Resources (`/app/resources`)

Full trace in [05-storefront-runtime.md](05-storefront-runtime.md) and [04-data-flow-documentation.md](04-data-flow-documentation.md).

- **Purpose:** list every file the storefront loads, who provides it, its risk, and advice.
- **Entry point:** [app/routes/app.resources.jsx](../../app/routes/app.resources.jsx):
  - "Scan now" submits `intent=scan`;
  - "Import a browser report" submits `intent=import` with the pasted JSON;
  - filters live in the URL (`q`, `kind`, `vendor`, `category`, `risk`, `sort`, `scan`, `resource`).
- **Backend:**
  - Scan: `runServerScan` → `scanStorefront`, which fetches up to 3 pages (home, one product, one collection), with the saved password if present → `toResourceRows` (classification and rules, server-side) → `saveScan`.
  - Import: `importBrowserReport` → `validateBrowserReport` → the same classification and save.
- **Database:** ResourceScan, ScannedResource (create); 5 kept per shop.
- **Status:** **Partially implemented.**
  - Both input paths work end to end (VERIFIED in code; covered by DB tests).
  - Enabling the theme app embed does **not** send or save any resources. Browser data reaches the database only if the merchant opens the storefront, runs a console command, copies the JSON and pastes it into the admin.
  - Sizes and timings exist only in such imported reports.
  - Five failed scans in a row delete the last completed inventory (H-1).

## 4. Predictive prefetch

- **Purpose:** prefetch likely next pages (products, collections, pages, blogs) with the Speculation Rules API.
- **Entry points:** the `prefetchEnabled` setting ([app.settings.jsx](../../app/routes/app.settings.jsx)); the runtime calls `installPrefetch(win, config.prefetchUntil)` after load and idle ([runtime.js:183](../../storefront/src/runtime.js#L183)).
- **Behaviour (VERIFIED):** `checkPrefetchConditions` ([prefetch.js:85](../../storefront/src/prefetch.js#L85)) skips in this order:
  1. browser unsupported;
  2. Save-Data;
  3. 2G;
  4. Konvert rules already present;
  5. any `<script type="speculationrules">` on the page;
  6. **no current `prefetchUntil` permission** (`native-prefetch-assumed`).

  The server never writes `prefetchUntil` (`toStorefrontConfig` has no such field), so in production step 6 always skips. Shopify's own rules (sent in the `Speculation-Rules` HTTP header) keep working untouched.
- **Reporting:** the Speed Booster page shows a prefetch badge from `describePrefetch` and the server scan's header evidence (`present` / `not-observed` / `check-failed` / `not-checked`; never "absent") ([app/prefetch/status.js:52](../../app/prefetch/status.js#L52), [native-rules.js:88](../../app/prefetch/native-rules.js#L88)).
- **Database:** none of its own. Evidence lives in `ResourceScan.pages[].nativeRules`.
- **Measurement:** the skip reason is logged only in the visitor's browser (`KonvertSpeedBooster.getActions()`); nothing is sent to the server. No Core Web Vitals effect is measured or claimed.
- **Status:** **Implemented, deliberately inactive in production** (the user's "evidence only" decision). The setting can be switched on, but it adds nothing today.

## 5. Fix Center (`/app/fix-center`)

- **Purpose:** turn the latest audit and the latest scan into issues with evidence, steps, and an action lifecycle.
- **Entry point:** [app/routes/app.fix-center.jsx](../../app/routes/app.fix-center.jsx). Intents: `create`, `approve`, `reject`, `attempted`, `apply`, `rollback`.
- **Where recommendations come from:**
  - **Audit issues:** static rules over the saved PSI report (`auditIssues` in [app/fixes/rules.js:321](../../app/fixes/rules.js#L321)): LCP lazy-loaded, no fetchpriority, not discoverable, render delay, render-blocking, third-party main-thread time, oversized images, slow server response, layout shift, long blocking time.
  - **Scan issues:** `scanIssues` ([rules.js:399](../../app/fixes/rules.js#L399)). **Always empty for real scans** (C-1).
  - Not from RUM or CrUX.
- **Not stored as recommendations:** issues are recomputed on every request. Only an **action** the merchant starts is stored (FixAction), linked to the shop and to the evidence audit by `auditId`.
- **Fix types:**
  - **RUNTIME:** the only one is `scan-lazy-video-embed` → set `lazyEmbedsEnabled`. Konvert saves the setting and publishes it, with rollback. **Unreachable**, because its scan issue never appears.
  - **THEME_CODE:** `lcp-lazy-loaded` → Konvert **reads** an unpublished theme's `sections/*.liquid` and `snippets/*.liquid` through the Admin API, finds the one matching line, and shows current and suggested text. **The merchant edits the file.** No write is possible (no `write_themes` scope; no file mutation in the code).
  - **MANUAL:** everything else: steps only.
- **Verification:** after every completed audit, the worker calls `verifyFixActions`: VERIFIED if an audit of the same page and device (and the same theme, for THEME_CODE) checked for the issue and no longer finds it, FAILED if it still does. Scan actions are verified on the Fix Center page load (`verifyScanFixActions`, a write inside a GET).
- **Before/after metrics:** not stored on the action. Only `auditId` and `verificationAuditId` are stored; the two audits hold the metrics.
- **Status:** **Partially implemented.** Audit-based recommendations, actions and verification work. Scan-based issues and the only automatic fix are effectively dead (C-1). The `backupContent`/`backupChecksum` columns are unused.

## 6. Image Optimizer (`/app/image-optimizer`)

- **Purpose:** show which images are larger than needed or missing alt text. Read only.
- **Entry point:** [app/routes/app.image-optimizer.jsx](../../app/routes/app.image-optimizer.jsx); loader only; filters in the URL.
- **Data sources (VERIFIED):**
  1. **Admin API**: the 25 most recently updated products, 10 media each: URL, width, height, alt text, MIME type, original file size ([products.server.js:48](../../app/images/products.server.js#L48));
  2. the latest audit's Lighthouse image list and LCP element;
  3. the latest scan's images (`listScanImages`, up to 500, with displayed size from browser reports).
- **Analysis:** `analyseCatalog` labels findings CONFIRMED or SUSPECTED; `analyseImages` lists Lighthouse's image items and scan image findings. Its scan part is **always empty** for real scans (C-1).
- **Images modified or uploaded?** No. No mutation exists; nothing is saved to the database.
- **Status:** **Partially implemented, advisory only.** It works for product metadata and Lighthouse data.

## 7. Monitoring (`/app/monitoring`)

- **Purpose:** scheduled audits, regression alerts, real-user (RUM) Core Web Vitals.
- **Entry point:** [app/routes/app.monitoring.jsx](../../app/routes/app.monitoring.jsx). Intents: `create-schedule`, `toggle-schedule`, `delete-schedule`, `dismiss-alert`; `?device=mobile|desktop`.
- **Backend:**
  - `createSchedule` resolves the page with the same rules as Audits and reads the shop's IANA time zone from the Admin API.
  - Schedules run only through the worker's 5-minute tick.
  - RUM summary from `getRumSummary`.
- **Database:** AuditSchedule, AuditAlert, RumSample, RumDaily, ShopSettings.
- **Status:** **Fully implemented** with the worker running. The page warns when RUM is on but optimizations are off ([app.monitoring.jsx:331](../../app/routes/app.monitoring.jsx#L331)).

## 8. Settings (`/app/settings`)

- **Entry point:** [app/routes/app.settings.jsx](../../app/routes/app.settings.jsx). Intents: `save`, `sync`, `savePassword`, `testPassword`, `removePassword`.
- **On first visit** (`syncedVersion === null` and no error) the loader publishes the config once.
- **Status:** **Fully implemented.**

| Setting | Default | DB field | Validation | Reaches storefront as | Consumed by | Applies |
|---|---|---|---|---|---|---|
| Optimizations on/off | off | `optimizationEnabled` | must be "true"/"false" | `enabled` | `readConfig`: off means runtime inactive; RUM server check | Next page view after the metafield write |
| Excluded scripts | `[]` | `excludedScripts` (JSON) | ≤ the max count, length limit, URL-safe characters ([settings/exclusions.js](../../app/settings/exclusions.js)) | `excludedScripts` | Lazy embeds (skip), rules (`excluded`), server classification | Same |
| Lazy-load video embeds | off | `lazyEmbedsEnabled` | "true"/"false" | `features.lazyEmbeds` | `startLazyEmbeds` | Same |
| Prefetch | off | `prefetchEnabled` | "true"/"false" | `features.prefetch` | `installPrefetch`, which always defers in production | Same, but no effect |
| Real-user monitoring | off | `rumEnabled` | "true"/"false" | `rum.enabled` | `startRumLoader`; `recordRumSamples` | Same; needs optimizations on |
| RUM sample rate | 10 | `rumSampleRate` | one of 1, 5, 10, 25, 50, 100 | `rum.sampleRate` | `startRumLoader` | Same |
| Config version | 1 | `configVersion` | +1 per changed save | `version` | Shown in `KonvertSpeedBooster.configVersion`; sync comparison | — |
| Sync version | null | `syncedVersion`, `syncedAt`, `syncError` | — | not published | "Synced / out of date / failed" status in Settings, Dashboard, Speed Booster | — |

No setting is saved but unused. No storefront flag lacks a UI. The only flag whose effect is nil is `prefetchEnabled` (by design).

## 9. Storefront access (password)

- **Purpose:** let the **server scan** read a password-protected storefront. PSI cannot use it.
- **Flow:**
  - `savePassword` validates it (≤ 100 characters, no control characters), encrypts it (AES-256-GCM, shop domain as authenticated data) and upserts it.
  - `testPassword` decrypts it and runs `loginToStorefront`: it finds the real host, POSTs `form_type=storefront_password` to `/password`, keeps cookies per host in memory, and checks that the home page no longer shows the password form. It records OK, REJECTED or FAILED.
  - `runServerScan` decrypts it and passes it to the scanner.
- **Never returned to the browser**, never logged, never in a URL (VERIFIED in [storefront-access.server.js](../../app/services/storefront-access.server.js) and [storefront-scan.server.js:398](../../app/services/storefront-scan.server.js#L398)).
- **Status:** **Fully implemented.** It needs `STOREFRONT_CREDENTIALS_KEY`.

## 10. Theme app embed

- **File:** [speed-booster-embed.liquid](../../extensions/speed-booster/blocks/speed-booster-embed.liquid).
- Prints the metafield as JSON and loads the core with `defer`, plus the observer and RUM URLs and `template.name` as data attributes.
- On every storefront page while the merchant has it switched on in the theme editor.
- **Status:** **Fully implemented.** The admin can check that it is on only through App Bridge, and only for the published theme ("Cannot verify" otherwise).

## 11. Real-user monitoring (RUM)

- **Chain:** observer bundle → `startRumLoader` (sample) → `konvert-rum.js` (web-vitals) → `sendBeacon` or `fetch` to `/apps/konvert/rum` on page hide → Shopify App Proxy (signs it) → `/proxy/rum` → `handleRumReport` → `recordRumSamples` → hourly `aggregateRumDay` → `getRumSummary` (Monitoring, Dashboard).
- **Requires:** the embed on, `optimizationEnabled` on, `rumEnabled` on, the visitor sampled, the shop INSTALLED, and the worker running (for aggregates and cleanup).
- **Status:** **Fully implemented.** No real-store traffic has been tested (pending on the user's side, per earlier sessions).

## 12. CrUX

- After the PSI runs, the worker calls `getFieldData`:
  - cache lookup in CruxSnapshot (24 h);
  - otherwise the CrUX API for the page URL, then the origin;
  - the result is saved in the cache and inside `AuditRun.report.crux`.
- PSI's own `loadingExperience` field data is also kept under `report.field`.
- **Status:** **Fully implemented.** It needs the "Chrome UX Report API" enabled for the key; the user had not yet enabled it. Without access, audits still complete with a CrUX error note.

## 13. Scheduled audits

See [06-audit-and-monitoring.md](06-audit-and-monitoring.md). **Fully implemented**; active only with the worker running. Up to 5 per shop. They always test the live theme.

## 14. Alerts and notifications

- Regression alerts from **scheduled** audits only (manual audits never raise alerts: `evaluateRegressions` returns `NOT_SCHEDULED`).
- They need at least two earlier comparable audits.
- In-app only. Open alerts can be dismissed; they resolve automatically when a later scheduled audit no longer shows the regression.
- **Email, Slack or other notification channels: NOT IMPLEMENTED.**

## 15. Speed Booster (`/app/speed-booster`)

- Read-only explanation of the storefront engine:
  - master switch, lazy embeds, prefetch (with evidence), sync state;
  - "script deferral not offered" (T-19 finding).
- **Fully implemented.** This route has no `headers` export, unlike the other pages ([app.speed-booster.jsx](../../app/routes/app.speed-booster.jsx)); see L-5.

## 16. Lazy video embeds

- `startLazyEmbeds` replaces eligible below-the-fold YouTube and Vimeo iframes with a copy without `src`, and restores the address near the viewport.
- It skips scripted, autoplaying, excluded, in-form, hidden or near-viewport players.
- Verified earlier in the browser lab; no real-store measurement.
- **Fully implemented.**

## 17. Lifecycle and privacy webhooks

- **Install or reinstall:** `afterAuth` → `markShopInstalled`, and re-sync settings.
- **Uninstall:** delete sessions, mark UNINSTALLED, reset sync state, delete the storefront password.
- **shop/redact:** delete sessions and the Shop row (cascade).
- **Customer topics:** acknowledged (no customer data stored).
- **Status:** **Fully implemented** (HMAC verified by the library, tested in `webhook-verification.test.js` and `shop-lifecycle.db.test.js`).
