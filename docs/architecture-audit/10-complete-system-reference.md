# 10 — Complete system reference

One document that explains Konvert Speed Booster from installation to daily use. Details and evidence are in documents 01–09; this one ties them together.

## 1. The three running parts

| Part | Started with | Does |
|---|---|---|
| **Web server** | `npm run dev` (development) / `npm run start` | Admin pages, webhooks, the RUM endpoint, server scans, settings publishing |
| **Worker** | `npm run worker` (separate process, needs Redis) | PSI audits, CrUX, schedules, RUM aggregation, cleanup, fix verification, regression alerts |
| **Storefront script** | Shopify, when the theme app embed is on | Reads settings from the page, lazy-loads video players, checks prefetch (defers to Shopify), scans the page (kept in the browser), samples Core Web Vitals |

Plus three stores of state: **MySQL** (everything permanent), **Redis** (the job queue and the RUM rate counter), and **Shopify** (the app-data metafield that carries settings to the storefront).

## 2. From installation to daily operation

1. **Install.**
   - The merchant installs the app.
   - Shopify's token exchange gives Konvert an offline access token, stored in `Session`.
   - `afterAuth` creates the `Shop` row as INSTALLED.
2. **First visit to Settings.**
   - `ShopSettings` is created with everything off.
   - The loader publishes the config to the metafield once (`enabled: false`).
3. **Theme editor.**
   - The merchant switches on the Konvert app embed.
   - From now on every storefront page prints the config JSON and loads the 10 KB core script.
   - With optimizations off, the script stops immediately.
4. **First audit.**
   - The merchant picks a page, a theme and a device on Audits.
   - The server queues it.
   - The worker runs PSI three times, takes the median, adds CrUX field data, and saves the result.
   - The page polls and shows the report.
5. **First scan.**
   - "Scan now" on Resources fetches up to three storefront pages' HTML (logging in with the saved storefront password if there is one).
   - It classifies every file and saves the inventory.
6. **Turning optimizations on.** Saving Settings increments `configVersion` and rewrites the metafield. On the next page view the storefront:
   - holds back below-the-fold YouTube and Vimeo players (if lazy embeds are on);
   - checks prefetch, and leaves it to Shopify;
   - scans the page in memory;
   - for sampled visitors with RUM on, measures Core Web Vitals and posts them through the App Proxy.
7. **Daily operation.**
   - Scheduled audits run in the shop's time zone.
   - Regressions raise in-app alerts.
   - RUM samples are aggregated hourly and pruned daily.
   - The Fix Center turns the latest audit into issues. The merchant starts actions, makes the changes, and a later audit verifies them.
8. **Uninstall.**
   - Sessions and the storefront password are deleted at once.
   - The shop is marked UNINSTALLED, so schedules and RUM stop.
   - 48 hours later, shop/redact deletes everything.

## 3. How each type of data travels

| Data | Born in | Travels through | Stored in | Read by | Seen on |
|---|---|---|---|---|---|
| Shop identity | Shopify session token | `authenticate.admin` | Session, Shop | Every scoped query | Everywhere (implicitly) |
| Settings | Settings form | action → `saveShopSettings` → `metafieldsSet` | ShopSettings; Shopify metafield | Loaders; Liquid → runtime | Settings, Speed Booster, Dashboard; storefront behaviour |
| Storefront password | Settings form | `saveStorefrontPassword` (encrypt) | StorefrontAccess | Server scan, password test | Settings (status only) |
| Lab performance | Google PSI | worker → `parsePageSpeedResponse` → median | AuditRun.report + score columns | audit-store reads | Audits, report, Dashboard, Fix Center, Image Optimizer |
| Field data (Google) | PSI `loadingExperience` and the CrUX API | worker | AuditRun.report.field / .crux; CruxSnapshot (cache) | Report components | Report, Dashboard |
| Field data (own RUM) | Shoppers' browsers | beacon → App Proxy → `/proxy/rum` | RumSample → RumDaily | `getRumSummary` | Monitoring, Dashboard |
| Resource inventory | Storefront HTML (server) or a pasted browser report | Resources action → classify → save | ResourceScan, ScannedResource | Inventory reads | Resources, Dashboard, Speed Booster (prefetch evidence), and in principle Fix Center and Image Optimizer (blocked by C-1) |
| Product image metadata | Admin API | Image Optimizer loader | **Not stored** | — | Image Optimizer |
| Issues | Computed from the saved audit and scan | `buildFixList` on every request | **Not stored** | — | Fix Center, Dashboard |
| Fix actions | Merchant clicks | Fix Center action | FixAction | `listFixActions` | Fix Center, Dashboard |
| Schedules | Monitoring form | action → `createSchedule` | AuditSchedule | Tick, loaders | Monitoring, Dashboard |
| Alerts | Completed scheduled audit | worker → `evaluateRegressions` | AuditAlert | `listAlerts` | Monitoring, Dashboard |
| Prefetch activity | Shopper's browser | **Nowhere** (stays in `getActions()`) | — | — | — |

---

## A. Complete application summary (plain English)

Konvert is a speed assistant that lives inside Shopify Admin.

**What it measures and stores in MySQL:**

- Each audit asks Google's PageSpeed Insights to test a page three times, keeps the middle result, and adds Google's real-visitor data (CrUX).
- A scan reads the storefront's HTML and labels every file it loads: who provides it, how risky it would be to touch, and what could be done.

**What it puts on the storefront:** a tiny script, delivered by a theme app embed, that takes its instructions from a settings copy Konvert writes into Shopify. That script can:

- hold back video players until a shopper scrolls near them;
- measure real shoppers' Core Web Vitals and send them back through Shopify's App Proxy.

It deliberately does not add prefetching on top of Shopify's own.

**What a background worker does:** runs the slow and recurring work: audits, schedules, rolling up the visitor data, and cleaning up old data.

**What it helps with, and what it never does:**

- The Fix Center explains what to change and checks later whether it worked.
- The Image Optimizer points out heavy or poorly sized images.
- It never edits theme files or images.

## B. Database summary

| Table | Stores |
|---|---|
| Session | Shopify login sessions, including the offline access token (plain text) |
| Shop | One row per store, with install status; parent of everything else |
| ShopSettings | The storefront switches (master, lazy embeds, prefetch, RUM, sample rate), exclusions and publish state |
| StorefrontAccess | The encrypted storefront password and its test status |
| AuditRun | Every PageSpeed audit: progress, scores, metrics, diagnostics, field data |
| ResourceScan | Up to 5 inventory snapshots per store (server or browser) |
| ScannedResource | The files in each snapshot, with vendor, risk and advice |
| CruxSnapshot | 24-hour cache of Google CrUX answers |
| RumSample | Raw real-visitor metric values, 7 days |
| RumDaily | Daily real-visitor p75s, 90 days |
| AuditSchedule | Recurring audit definitions and their last outcome |
| AuditAlert | Regression alerts from scheduled audits |
| FixAction | Fix Center actions and their history |
| _prisma_migrations | Migration bookkeeping |

## C. Feature completion matrix

| Feature | Status |
|---|---|
| Dashboard | Complete |
| Performance audits (PSI, 3-run median) | Complete (needs worker + Redis) |
| CrUX field data | Complete (needs the Google API enabled) |
| Resources: server scan | Complete |
| Resources: browser data | **Partial**: manual paste only; the embed never submits |
| Resources: retention | **Defect**: failed scans can evict the last good one (H-1) |
| Speed Booster page | Complete (read-only) |
| Lazy video embeds | Complete (storefront) |
| Predictive prefetch | Implemented, **inactive in production by design** |
| Fix Center: audit issues | Complete (advice + verification; theme-code guidance is read-only) |
| Fix Center: scan issues and automatic fix | **Broken** (C-1) |
| Image Optimizer: product images, Lighthouse | Complete (advisory only) |
| Image Optimizer: scan images | **Broken** (C-1) |
| Monitoring: schedules | Complete (worker only) |
| Monitoring: alerts | Complete, in-app only; **email or other notifications not implemented** |
| Real-user monitoring | Complete (needs both switches + worker); untested on real traffic |
| Settings and publishing | Complete |
| Storefront password | Complete |
| Lifecycle and privacy webhooks | Complete |
| Billing / plans | **Not implemented** |
| Mock data | **None found**: every page reads real data or says "not available" |

## D. Data flow summary

```mermaid
flowchart LR
  Merchant((Merchant)) -->|forms| Admin[Admin pages]
  Shopper((Shopper)) -->|page views| Store[Storefront + embed]
  Admin -->|settings| SS[(ShopSettings)] -->|metafieldsSet| MF[[Shopify metafield]] --> Store
  Admin -->|password| SA[(StorefrontAccess)]
  Admin -->|queue| Q[[Redis]] --> W[Worker]
  W -->|PSI, CrUX| G[(Google)]
  W --> AR[(AuditRun)] & CX[(CruxSnapshot)] & AL[(AuditAlert)] & FA[(FixAction)]
  Admin -->|scan / import| RS[(ResourceScan + ScannedResource)]
  SA -. login .-> RS
  Store -->|RUM beacon via App Proxy| RU[(RumSample)] -->|hourly| RD[(RumDaily)]
  Admin -->|schedules| SC[(AuditSchedule)] -->|5-min tick| W
  AR & RS & RU & RD & AL & FA & SC --> Admin
```

## E. Critical findings

1. **C-1, scan findings are lost between storage and use.** The Fix Center and the Image Optimizer never show scan-based items, and the only automatic fix cannot be offered. Tests miss it because they build rows by hand.
2. **H-1, failed scans evict good ones.** Five failures delete the last completed inventory.
3. **H-2, the embed is not a data source for Resources.** The script scans every page view but submits nothing; browser data needs a manual console copy.
4. **H-3, deployment lacks the worker.** Without it, audits fail after 30 minutes and monitoring never runs. The Docker build may also fail on the missing dev dependency (UNVERIFIED).
5. **No cross-store data exposure was found.** Every merchant-facing query is scoped by the session's shop. Access tokens are stored in plain text, as the Shopify library does by default.

## F. Recommended next steps (prioritised)

| # | Step | Fixes | Needs your approval for |
|---|---|---|---|
| 1 | Make scan rows carry their rule ID (or the bare rule reason) and add a test from `toResourceRows` through `scanIssues` and `analyseImages` | C-1 | A Prisma migration if a column is added |
| 2 | Prune completed and failed scans separately | H-1 | — |
| 3 | Define the production process layout: web + worker + Redis; fix the Docker build stage | H-3 | Deployment choices |
| 4 | Decide how browser data should reach Resources (sampled App Proxy submission, or on-request only), and stop the unused per-page-view scan meanwhile | H-2, M-6 | Product decision; storefront bundle change |
| 5 | Decide whether RUM should depend on the master switch | H-4 | Product decision |
| 6 | RUM query scaling: index or read from RumDaily; lower the per-minute cap | M-1 | Migration |
| 7 | Retention for AuditRun, AuditAlert, FixAction | M-2 | Data policy |
| 8 | Move the server scan and scan-fix verification to the worker | M-3, M-5 | — |
| 9 | Small fixes: L-1, L-2, L-3, L-5 | Low | — |
| 10 | Add route-level tests for the actions, and one real-store smoke test (embed + RUM + audit) | Testing gaps | — |

## G. Questions to test your understanding (with answers)

1. **Where does the app get the store's identity, and why is that safe?**
   From `session.shop`, returned by `authenticate.admin(request)` after verifying Shopify's session token. No route takes a shop from the form or URL, so a merchant cannot ask for another store's data.

2. **How do settings reach the storefront?**
   `saveShopSettings` → `syncStorefrontConfig` writes a JSON app-data metafield (`konvert_speed_booster.storefront_config`) through `metafieldsSet`. The Liquid embed prints it into the page; the runtime reads it with `readConfig`. The storefront never calls Konvert for config.

3. **If the embed is on but optimizations are off, what does the script do?**
   It reads the config, sees `enabled: false`, publishes an inactive `window.KonvertSpeedBooster`, and stops. No observer, no RUM, no lazy embeds.

4. **Does turning on the embed save resources to the database?**
   No. Resources are saved only by "Scan now" (server HTML fetch) or by pasting a browser report copied from the storefront console.

5. **Why does an audit return immediately?**
   The action only records a QUEUED `AuditRun` and adds an `audit-run` job to Redis. The worker runs PSI; the page polls `/app/audit-status/:id` every 3 seconds.

6. **What stops two audits running at once for one store?**
   The unique `runningLock` column, set to the shop ID while an audit is QUEUED or RUNNING. A second insert fails with P2002, and the merchant sees "An audit is already running."

7. **What happens if the worker is not running?**
   Audits stay QUEUED and are marked FAILED after 30 minutes by `failStaleAudits`. Schedules, RUM aggregation, cleanup and fix verification do not happen.

8. **How many PSI calls does one audit make, and how is the result chosen?**
   Three. Each run is saved in `runResults` as it finishes. The median of each score and metric is saved, with the diagnostics of the run closest to the median performance score.

9. **What is the difference between lab and field data in a report?**
   Lab: Lighthouse's simulated test (`report.metrics`: LCP, CLS, TBT, FCP, Speed Index, TTFB). Field: real Chrome users over 28 days (`report.field` from PSI, `report.crux` from the CrUX API). INP exists only in field data.

10. **How does the server scan handle a password-protected store?**
    It decrypts the saved password, posts it to `/password` like a visitor, keeps the session cookie in memory for that host, confirms the home page opens, then scans. Without a saved password, it stops with PASSWORD_PAGE and saves a FAILED scan.

11. **Where is classification done, and can a pasted report fake it?**
    On the server, in `toResourceRows`, using the same `classify.js` and `rules.js` as the storefront and the shop's own exclusions. Labels in a report are ignored and URLs are re-normalised, so a report cannot mark anything safe.

12. **How many scans are kept, and what is the flaw?**
    Five per shop, of any status. Failed scans count, so they can push out the last completed one (H-1).

13. **Why do Fix Center scan issues never appear?**
    Stored `reason` = classification reason + rule reason, but `scanIssues` looks rules up by the exact rule reason, so nothing matches (C-1).

14. **Does the Fix Center ever change theme files?**
    No. THEME_CODE actions only **read** an unpublished theme's files to show the line to change. The app has no `write_themes` scope and no theme-file mutation. The only change Konvert applies itself is a Konvert setting (RUNTIME).

15. **When is a fix marked VERIFIED?**
    When a later completed audit of the same page and device (and the same theme, for theme-code fixes) could check for the issue and no longer finds it. Clicking "applied" alone never verifies.

16. **Why does Konvert's prefetch never run in production?**
    Shopify already prefetches through a `Speculation-Rules` HTTP header that page JavaScript cannot see. The runtime therefore assumes native rules unless the config carries a current `prefetchUntil` permission, and the server never sends one.

17. **What does a RUM sample contain, and what is required for it to be saved?**
    Page type, device class, metric name and value: no URL, IP or visitor ID. Saving requires a valid App Proxy signature, a valid payload, the rate limit not exceeded, the shop INSTALLED, and both `rumEnabled` and `optimizationEnabled` on.

18. **How are schedules protected from running twice?**
    `claimDueSchedules` moves `nextRunAt` forward with a conditional update on the value it read. Only one tick or worker can claim a given run. The audit then goes through `startAudit`, so the single-active-audit rule also applies.

19. **What happens on uninstall, and when is data deleted?**
    At once: sessions and the storefront password are deleted, the shop is marked UNINSTALLED, and the sync state is reset. 48 hours later, shop/redact deletes the Shop row, and every related table follows by cascade.

20. **Which data is never stored, even though the app uses it?**
    The raw PSI response, storefront HTML, query strings, product image metadata, computed Fix Center issues, the storefront's in-browser scan (unless pasted), and the decrypted storefront password.
