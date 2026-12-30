# 09 — Bugs, gaps and risks

Each issue gives: description, why it matters, location, evidence, merchant impact, recommended fix, priority. **No code was changed**; these are recommendations.

## Critical

### C-1. Scan findings never reach the Fix Center or the Image Optimizer

- **Description:**
  - When a scan is saved, `ScannedResource.reason` is stored as the classification reason **followed by** the rule's reason: `` `${classification.reason} ${decision.reason}` ``.
  - The Fix Center (`scanIssues`) and the Image Optimizer (`analyseImages`) find the rule by an **exact** match of `resource.reason` against the rule's reason.
  - The combined text never equals the rule's reason, so they find nothing.
- **Where:**
  - writer: [resource-inventory.server.js:74](../../app/services/resource-inventory.server.js#L74) (`toResourceRows`);
  - readers: [fixes/rules.js:388](../../app/fixes/rules.js#L388) and [:403](../../app/fixes/rules.js#L403) (`ruleIdByReason`, `scanIssues`), and [images/analysis.js](../../app/images/analysis.js) (`reasonToRule`, `analyseImages`).
- **Evidence (VERIFIED by running the code, read-only, no database):**
  - A YouTube iframe passed through `toResourceRows` gets outcome `available` and reason "The host www.youtube.com belongs to YouTube. Video players load …".
  - `scanIssues` on it returns `[]`.
  - An off-screen eager image gets outcome `recommendation`, and `analyseImages` returns `scan: []`.
- **Why the tests pass:** [tests/fix-center.test.js:78](../../tests/fix-center.test.js#L78) and [tests/image-analysis.test.js:35](../../tests/image-analysis.test.js#L35) build rows with the bare rule reason, not through `toResourceRows`.
- **Merchant impact:**
  - The Fix Center shows **no** scan-based issues (render-blocking third-party scripts, lazy video embeds, image issues).
  - The Dashboard issue count leaves them out.
  - The Image Optimizer's "from your resource scan" section is always empty.
  - The only automatic (RUNTIME) fix, "Lazy-load video embeds", can never be offered.
- **Recommended fix:** store the rule ID on each row (a new `ruleId` column needs a migration and your approval), or match on `decision.reason` stored separately. Add a test that goes from `toResourceRows` → `scanIssues` / `analyseImages`.
- **Priority:** Critical (broken core functionality, silent, with green tests).

## High

### H-1. Failed scans can delete the last good inventory

- **Description:** `pruneOldScans` keeps the newest 5 scans **of any status**. `getInventory` and the other readers show the newest **COMPLETED** scan.
- **Where:** [resource-inventory.server.js:94-104](../../app/services/resource-inventory.server.js#L94-L104).
- **Evidence:** the query has `where: { shopId }`, with no status filter. A failed scan is saved with `status: "FAILED"` ([:176-181](../../app/services/resource-inventory.server.js#L176-L181)).
- **Merchant impact:** if the storefront is password-protected, blocks the scanner, or is down, five "Scan now" clicks over a few minutes remove the last completed inventory. The Resources page, Dashboard, Fix Center and Image Optimizer then show "no scan".
- **Fix:** prune completed and failed scans separately (for example, keep 5 completed and 3 failed), or never delete the newest completed scan.
- **Priority:** High (data loss of the merchant's latest inventory).

### H-2. The embed does not feed the Resources page

- **Description:** the storefront observer scans every page view but never submits. Browser-measured data (sizes, timings, displayed sizes) reaches the database only through a developer-console copy and paste.
- **Where:** [observer.js:38-46](../../storefront/src/observer.js#L38-L46); [app.resources.jsx:322](../../app/routes/app.resources.jsx#L322).
- **Merchant impact:**
  - Most merchants will only ever have server scans, which miss everything added by JavaScript and have no sizes or timings.
  - Meanwhile shoppers' browsers do the scan work for nothing (M-6).
- **Fix (product decision):** either a sampled, consented submission through the App Proxy (like RUM), or stop running the observer scan on every page view and run it only on request (for example `?konvert=report`).
- **Priority:** High (a major feature is only partly connected).

### H-3. Production deployment has no worker

- **Description:**
  - The Dockerfile starts only the web server (`npm run docker-start` = setup + start).
  - Audits, schedules, CrUX, RUM aggregation, cleanup and fix verification all need `npm run worker` and Redis.
- **Where:** [Dockerfile](../../Dockerfile), [package.json](../../package.json).
- **Merchant impact:** in a deployment that copies this setup:
  - every audit stays QUEUED, then fails after 30 minutes;
  - schedules never run;
  - RUM samples are saved but never aggregated or deleted (unbounded growth).
- **Related, UNVERIFIED:** the image runs `npm ci --omit=dev` and then `npm run build`, but `vite` is a devDependency and `react-router build` uses it. The build may fail in Docker. Not run in this audit.
- **Fix:** add a worker process (a second container or process type) with the same environment; make sure the build stage has the dev dependencies.
- **Priority:** High (before any deployment).

### H-4. RUM needs two switches, plus the embed and the worker

- **Description:** turning on "Real-user monitoring" alone collects nothing unless "Optimizations" is also on: the runtime core exits before the observer that loads RUM. The server also refuses samples when optimizations are off.
- **Where:** [runtime.js:134](../../storefront/src/runtime.js#L134), [rum.server.js:42](../../app/services/rum.server.js#L42).
- **Mitigation present:** the Monitoring page explains it ([app.monitoring.jsx:331](../../app/routes/app.monitoring.jsx#L331)).
- **Merchant impact:** confusion; RUM is impossible without accepting optimizations. Today "optimizations on" with no feature switched on means observe-only, which is mostly harmless.
- **Fix (product decision):** consider letting RUM run with the master switch off, or rename the master switch to "Storefront script on".
- **Priority:** High for adoption, Medium technically.

## Medium

| ID | Issue | Where | Why it matters | Fix |
|---|---|---|---|---|
| M-1 | RUM percentile queries sort every sample on each call; no index on `value`. Up to 600 reports × 5 metrics per shop per minute can be written. | `getRumSummary`, `aggregateRumDay` ([rum.server.js:102](../../app/services/rum.server.js#L102), [:181](../../app/services/rum.server.js#L181)) | Monitoring and Dashboard loads slow down as traffic grows; the hourly aggregation does 3 queries per group across all shops | Read p75 from RumDaily where possible; add an index such as `(shopId, device, metric, createdAt, value)`; reduce `RUM_REPORTS_PER_MINUTE` |
| M-2 | No retention for AuditRun (with its `report` JSON), AuditAlert, FixAction | [03-database-documentation.md §7](03-database-documentation.md) | Unbounded growth per shop (scheduled audits add up to 2 a day per schedule, 5 schedules) | Keep the last N months or N audits per shop; keep audits referenced by fixes and alerts |
| M-3 | Server scan runs inside the web request | `runServerScan` from the Resources action | Login + 3 pages × 15 s can approach the tunnel's ~100 s limit in development; ties up a web worker | Move to a BullMQ job and poll, like audits |
| M-4 | Prune outside the transaction; scan rate limit not atomic | [resource-inventory.server.js:108-131](../../app/services/resource-inventory.server.js#L108-L131), `refuseIfTooSoon` | Two simultaneous scans both pass the limit; harmless but untidy | A per-shop lock, or accept |
| M-5 | Fix Center loader writes | `verifyScanFixActions` in the loader | Writes on GET; prefetching or refreshing changes state | Run after a scan is saved instead |
| M-6 | Observer scan runs on every page view with no consumer | [runtime.js:192-207](../../storefront/src/runtime.js#L192-L207) | ≈ 24.5 KB download plus a DOM scan per page view for all shoppers while optimizations are on, with no benefit unless someone copies a report | Load the observer only when needed (RUM sampled, report requested, or lazy embeds on) |
| M-7 | A FixAction can stay in APPLYING | `applyFixAction` | If the process dies between the APPLYING transition and the outcome, nothing moves it on | Treat APPLYING older than a few minutes as FAILED on read |
| M-8 | Open-action uniqueness only checked in code | `createFixAction` | Two simultaneous "Start" clicks could create two actions for one issue | Accept, or add a unique "open" key |
| M-9 | Each scan or import adds a new row set; at most 400 resources and 5 scans per shop | — | Fine now; ScannedResource holds up to 2,000 rows per shop | Monitor |

## Low

| ID | Issue | Where | Fix |
|---|---|---|---|
| L-1 | Report page says "one PageSpeed run" for 3-run median audits | [app.audits_.$auditId.jsx:88](../../app/routes/app.audits_.$auditId.jsx#L88) | Use `describeAggregation(audit)` as `AuditReport` already does |
| L-2 | Schema comment names `app/jobs/scheduler.server.js`; the file is `schedulers.server.js` | [schema.prisma:338](../../prisma/schema.prisma#L338) | Fix the comment |
| L-3 | `.env.example` `SCOPES` omits `write_app_proxy` | [.env.example:37](../../.env.example#L37) | Update the example |
| L-4 | `FixAction.backupContent` / `backupChecksum` are never written | [schema.prisma:417-418](../../prisma/schema.prisma#L417-L418) | Drop them in a future migration (needs approval) or document them as reserved |
| L-5 | `/app/speed-booster` lacks `headers` export | [app.speed-booster.jsx](../../app/routes/app.speed-booster.jsx) | Add the boundary export |
| L-6 | `unauthenticated`, `registerWebhooks`, `sessionStorage`, `apiVersion` exported but unused | [shopify.server.js:79-85](../../app/shopify.server.js#L79-L85) | Keep (documented as reserved) or remove |
| L-7 | `runAudit` (in-process) is only used by tests | [run-audit.server.js:306](../../app/services/run-audit.server.js#L306) | Keep for tests; mark as test-only |
| L-8 | The prefetch setting can be switched on but has no effect in production | [prefetch.js:108](../../storefront/src/prefetch.js#L108) | Already explained on the Speed Booster and Settings pages; consider hiding the switch until a permission path exists |
| L-9 | Settings page description mentions "plan", but there is no billing | [navigation/sections.js:62](../../app/navigation/sections.js#L62) | Reword, or implement billing later |

## Unused models, fields and services

| Item | Status |
|---|---|
| All 13 Prisma models | Used by code |
| `FixAction.backupContent`, `backupChecksum` | Database schema exists but no code writes them |
| `CruxSnapshot` | Used only as a cache, never displayed directly |
| `runAudit`, `shopify.server.js` extra exports | Implemented but not connected to the app |
| `tools/browser-lab/*` | Manual developer tools, not part of the app |

## Part 15 — Data retention, performance and database health (summary)

- **Grows forever:** AuditRun (+ report JSON), AuditAlert, FixAction.
- **Bounded:** scans (5 per shop), RumSample (7 d), RumDaily (90 d), CruxSnapshot (7 d), Redis jobs. Cleanup **requires the worker**.
- **Indexes** exist for every common shop-scoped listing. Missing: anything that helps the RUM percentile sort.
- **Large JSON:** `AuditRun.report`, `runResults` (temporary), `ResourceScan.pages/summary`, `ScannedResource.details` (small).
- **N+1:** small and bounded (fix verification, alert updates, aggregation per group).
- **Duplicate writes from jobs:** prevented by deterministic job IDs, conditional status updates, schedule claiming, and unique alert keys.
- **As the number of stores grows**, the first pressure points are:
  1. RUM volume and percentile queries;
  2. the hourly aggregation looping over all groups;
  3. AuditRun growth;
  4. the worker's concurrency of 2 for audits that each take 1 to 3 minutes. Throughput is roughly 40 to 120 audits per hour per worker (INFERRED from the 80 s timeout and 3 runs).

## Part 16 — Testing and verification audit

| Question | Answer |
|---|---|
| What is tested | 43 test files. The last full run in this working tree, with the test database and Redis, passed 393/393. That run happened before this audit; the suite was **not** re-run for it. Pure logic (PSI parsing, median, comparison, regression, schedule time, classification, rules, prefetch decisions, RUM payload, settings validation, URL safety, error classification), service + database behaviour (`*.db.test.js`), queue behaviour (`*.redis.test.js`), and storefront code against a fake DOM (`tests/helpers/fake-dom.js`) |
| Services with unit tests | run-audit, audit-store, pagespeed, psi-report, crux, url-safety, storefront-scan (parsing, cookies, login with a fake sender), resource-inventory, shop-settings, storefront-access, shop-lifecycle, schedules, rum, fix-actions, theme-fix, images |
| Route integration tests | **None** call route loaders or actions. `audits-page.*` and `dashboard-settings.test.js` test the helpers that routes use. Webhook HMAC is tested in `webhook-verification.test.js`. |
| Database tests | Yes, against `konvert_test` only (the helper refuses database names without "test"). They **skip silently** without `TEST_DATABASE_URL`. |
| Do Redis tests run? | Only with `TEST_REDIS_DB` (and the DB variable for the audit-queue one); otherwise skipped silently. They did run in the last full run. |
| Browser runtime tests | Unit-level with a fake DOM (`storefront-runtime`, `storefront-scanner`, `storefront-rum`, `storefront-classify`), plus the **manual** Chrome/Edge lab in `tools/browser-lab/` |
| Shopify mocked? | Yes. `admin.graphql`, `authenticate.*`, storefront fetches and Google are all replaced by fakes. No test talks to Shopify or Google. |
| End-to-end tests | **None** (no test installs the app, loads the embed on a real store, or drives the admin) |
| Does coverage prove real functionality? | No. It proves the logic matches its own fixtures. C-1 shows the gap: both sides of a boundary were tested separately with assumed data that does not match what the other side writes. |

**Features with no meaningful test of the real flow:**

- scan → Fix Center / Image Optimizer (C-1);
- embed → metafield → storefront on a real theme;
- RUM through a real App Proxy;
- CrUX with real Google access;
- PSI with a real key;
- token refresh with expiring offline tokens;
- the Settings, Fix Center and Monitoring route actions as a whole.
