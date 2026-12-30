# 06 — Audits and monitoring

Covers PSI audits, CrUX, RUM, scheduled audits, alerts and the background queue.

## 1. Performance audit lifecycle

### 1.1 Is it synchronous or asynchronous?

**Asynchronous.** (VERIFIED)

- The web request only validates, records a QUEUED `AuditRun` and adds a BullMQ job ([run-audit.server.js:355-387](../../app/services/run-audit.server.js#L355-L387)).
- PageSpeed runs on the **worker process** (`npm run worker`).
- `runAudit` (in-process, synchronous) still exists, but only tests use it.

### 1.2 Sequence diagram

```mermaid
sequenceDiagram
  autonumber
  participant UI as Audits page (browser)
  participant R as /app/audits action
  participant AT as audit-target.server
  participant RA as run-audit.server
  participant DB as MySQL (AuditRun)
  participant Q as Redis (konvert-jobs)
  participant W as Worker
  participant G as Google PSI
  participant C as Google CrUX
  participant P as /app/audit-status/:id

  UI->>R: POST pageType, theme, url, handle, device
  R->>AT: loadStoreContext (Admin API) + resolveAuditTarget
  AT-->>R: url (own store only), pageType, theme, keepRequestedUrl
  R->>RA: startAudit
  RA->>RA: validatePublicUrl (SSRF guard)
  RA->>DB: findOrCreateShop, failStaleAudits, hourly limits
  RA->>DB: create AuditRun QUEUED (runningLock = shopId, runCount 3)
  RA->>Q: add "audit-run" {auditId, keepRequestedUrl}, jobId audit-<id>, attempts 3
  R-->>UI: {auditId, status: QUEUED}
  loop every 3 s
    UI->>P: GET status
    P->>DB: failStaleAudits + findFirst (scoped to shop)
    P-->>UI: status, completedRuns
  end
  Q->>W: job
  W->>DB: claimAudit → RUNNING, attempts+1
  W->>W: checkPageIsReachable (follow redirects safely, refuse /password)
  loop until 3 runs saved
    W->>DB: psiRequests+1
    W->>G: runPagespeed (url, strategy, 4 categories; key in header)
    G-->>W: raw JSON (often >1 MB)
    W->>W: parsePageSpeedResponse
    W->>DB: saveRunProgress (runResults, completedRuns)
  end
  W->>W: buildMedianReport
  W->>DB: CruxSnapshot lookup (24 h cache)
  W->>C: queryRecord url, then origin (on cache miss)
  W->>DB: CruxSnapshot upsert
  W->>DB: completeAudit → COMPLETED, scores, report (+crux), lock cleared
  W->>DB: afterAuditCompleted: evaluateRegressions, verifyFixActions
  P-->>UI: COMPLETED → revalidate loaders, show report
```

### 1.3 Step-by-step answers

| # | Question | Answer (file) |
|---|---|---|
| 1 | What triggers it? | The Audits form, or the schedule tick |
| 2 | Which page or button? | "Run audit" in `AuditForm` on `/app/audits` |
| 3 | Which route receives it? | `action` in [app.audits.jsx:71](../../app/routes/app.audits.jsx#L71) |
| 4 | How is the shop identified? | `session.shop` from `authenticate.admin` |
| 5 | How is PSI called? | `fetch` GET `https://www.googleapis.com/pagespeedonline/v5/runPagespeed`, key in the `X-Goog-Api-Key` header, 80 s timeout ([pagespeed.server.js:76](../../app/services/pagespeed.server.js#L76)) |
| 6 | Which URL? | The resolved store URL after redirects. For unpublished themes, the `?preview_theme_id=` link itself (`keepRequestedUrl`) |
| 7 | Device strategy | `mobile` or `desktop`, as chosen |
| 8 | Categories | performance, accessibility, best-practices, seo |
| 9 | While running | QUEUED → RUNNING; `completedRuns` 0..3; the page shows progress |
| 10 | Status storage | `AuditRun.status`, `runningLock`, `attempts`, `progressAt`, `completedRuns`, `runResults` |
| 11 | Response processing | `parsePageSpeedResponse` ([psi-report.server.js:302](../../app/services/psi-report.server.js#L302)), then `buildMedianReport` across the 3 runs (median per score and metric, plus a representative run for diagnostics) |
| 12 | Metrics extracted | **Lab:** LCP, CLS, TBT, FCP, Speed Index, server response time (TTFB). **Field:** LCP, INP, CLS from PSI's `loadingExperience`; LCP, INP, CLS, FCP, TTFB from CrUX |
| 13 | LCP/INP/CLS/FCP/TBT | Lab values as Lighthouse `numericValue`s (ms; CLS unitless). INP is not a lab metric; it appears only in field data. TBT is lab only. |
| 14 | Lab vs field | Kept apart: `report.metrics` (lab), `report.field` (PSI's CrUX copy, page or origin), `report.crux` (direct CrUX API, page or origin). Lab values are never substituted for field values. |
| 15 | How CrUX is obtained | `getFieldData` ([crux.server.js:175](../../app/services/crux.server.js#L175)) |
| 16 | How results are stored | Scores in columns; everything else in `report` JSON |
| 17 | How the UI retrieves them | `findLatestCompletedAudit`, `findAudit`, `listAudits` (all scoped by shop) |
| 18 | Errors and timeouts | See §1.4 |

### 1.4 Errors, retries and stale audits

- **Classification:** every failure becomes an `AuditError` with a stable `code`, a merchant-safe `message` and `retryable` ([audit-error.server.js](../../app/services/audit-error.server.js)). Google's text and the API key never reach the message.
- **Retryable:** 429, 5xx, timeout, network errors, Prisma connection errors.
- **Not retryable:** bad key, 400 "page not analysable", password page, invalid URL.
- **Worker retry:**
  - The job has 3 attempts with exponential backoff (30 s, 60 s, ...).
  - On a retryable failure with attempts left: `requeueAudit` (back to QUEUED, lock kept, finished runs kept) and the error is re-thrown so BullMQ retries.
  - Otherwise: `failAudit`, and the error is wrapped in `UnrecoverableError` so BullMQ stops ([run-job.server.js:44](../../app/jobs/run-job.server.js#L44)).
- **Stale detection** ([audit-store.server.js:75](../../app/services/audit-store.server.js#L75)), run before audit reads:
  - RUNNING with no progress for 5 minutes → FAILED;
  - QUEUED for 30 minutes → FAILED ("the background worker was not available").
- **Queue down at enqueue:** the audit is saved FAILED at once, with `QUEUE_UNAVAILABLE`.
- **Late results:** `completeAudit` only applies while the audit is RUNNING, so a late result cannot overwrite a stale-failed audit.
- **Quotas:** 20 audits and 60 PSI requests per shop per hour; failed requests count too.

### 1.5 AuditRun vs CruxSnapshot vs RumSample vs RumDaily

| Model | Data source | Who saved it | Granularity | Kept |
|---|---|---|---|---|
| AuditRun | Google Lighthouse lab test (and a copy of CrUX inside `report`) | Worker | One test of one URL on one device (median of 3 runs) | Forever |
| CruxSnapshot | Google's 28-day Chrome user data | Worker | Cache per shop, page and form factor | 24 h valid, deleted after 7 days |
| RumSample | Konvert's own script in real shoppers' browsers | Web server (App Proxy route) | One metric of one page view | 7 days |
| RumDaily | Aggregated from RumSample | Worker (hourly) | Per day, page type, device and metric | 90 days |

All four are actively used when their conditions are met.

## 2. Redis and BullMQ

| Aspect | Implementation |
|---|---|
| Queue | `konvert-jobs` (one queue for everything) |
| Job creation | `enqueueJob(name, data, { jobId, attempts })`: requires a deterministic `jobId`. If a job with that ID exists, it returns `duplicate: true` and adds nothing. A 5-second timeout gives `QUEUE_UNAVAILABLE` instead of hanging ([queue.server.js:67](../../app/jobs/queue.server.js#L67)) |
| Payload | IDs and flags only: `{ auditId, keepRequestedUrl }`. No domain, URL, token or key. |
| Defaults | 3 attempts, exponential 30 s backoff; completed kept 7 days / 1,000; failed 30 days / 5,000 |
| Worker | Concurrency 2, `maxStalledCount: 1`, graceful shutdown waits up to 90 s ([worker.js:38](../../app/jobs/worker.js#L38)) |
| Job names | `system-ping` (`npm run jobs:check`), `audit-run`, `schedule-tick`, `rum-aggregate`, `monitoring-cleanup` ([handlers.server.js:18](../../app/jobs/handlers.server.js#L18)) |
| Recurring | `upsertJobScheduler` (idempotent) when the worker starts; 1 attempt each |
| How the frontend knows | Polling MySQL through `/app/audit-status/:id`. The browser never talks to Redis; BullMQ events are not used by the web app. |
| Is it active? | Only if Redis is running **and** `npm run worker` is running. Neither starts with `shopify app dev`, and the Dockerfile starts only the web server (H-4). |

## 3. CrUX

- **Called** by the worker after the PSI runs (`collectFieldData` → `getFieldData`), with `CRUX_API_KEY` or else the PSI key.
- **Request:** POST `chromeuxreport.googleapis.com/v1/records:queryRecord`, first `{ url: origin+path, formFactor }`, then on 404 `{ origin, formFactor }`. Form factor: PHONE for mobile, DESKTOP for desktop.
- **Metrics kept:** LCP, INP, CLS, FCP, TTFB: p75, rating, and the good / needs-improvement / poor distribution, plus the collection period.
- **Storage:**
  - CruxSnapshot: a cache, one row per (shop, page and form factor), overwritten, so **no history**;
  - a copy inside the audit's `report.crux`, which acts as history (one per audit).
- **Errors** never fail the audit. They are saved as `{ status: "ERROR", code, message }` and not cached.
- **Displayed** in the audit report's field-data section (`FieldData.jsx`) and on the Dashboard.

## 4. RUM on the server

| Step | Code |
|---|---|
| Endpoint | `POST /apps/konvert/rum` on the shop domain → Shopify App Proxy → `POST /proxy/rum` ([proxy.rum.jsx](../../app/routes/proxy.rum.jsx)) |
| 1. Signature | `authenticate.public.appProxy`; invalid → 400/401. The `shop` query parameter is signed by Shopify. |
| 2. Shop format | must match `*.myshopify.com` |
| 3. Method and size | POST only; at most 1,024 bytes |
| 4. Rate limit | 600 reports per shop per minute (Redis `INCR` with a 120 s expiry; in-process fallback) → 429 |
| 5. Validation | `validateRumPayload`: exactly `v, page, device, metrics`; known page types, devices and metric names; numeric values within bounds ([app/rum/payload.js](../../app/rum/payload.js)) |
| 6. Persistence | `recordRumSamples`: only if the shop exists, is INSTALLED and has `rumEnabled` **and** `optimizationEnabled`; otherwise silently not saved. Always answers 204, so the response reveals nothing about the shop's settings. |
| Aggregation | Hourly `aggregateRumDay` for today and yesterday (UTC): `groupBy` (shop, page type, device, metric), nearest-rank p75 via ORDER BY + OFFSET, good/poor counts, upsert into RumDaily |
| Retention | Daily cleanup: RumSample 7 days, RumDaily 90 days, CruxSnapshot 7 days |
| UI | `getRumSummary`: per metric, the count and p75 of the last 7 days of raw samples for the chosen device. Rated only with 30 or more samples. Plus the 28-day daily trend. |

## 5. Scheduled audits

| Question | Answer |
|---|---|
| How created | Monitoring → `create-schedule`: validate frequency, hour, weekday and device; resolve the page on the live theme; read the shop's IANA time zone; `createSchedule` (max 5) |
| Where stored | `AuditSchedule` (MySQL), not in Redis. A wiped Redis does not lose them. |
| Which worker | `schedule-tick` every 5 min → `runDueSchedules` ([schedules.server.js:186](../../app/services/schedules.server.js#L186)) |
| Next execution time | `computeNextRun` in [app/schedules/schedule-time.js](../../app/schedules/schedule-time.js), in the shop's time zone. When claimed, `nextRunAt` moves forward **from now**, so runs missed while the worker was down happen once, not repeatedly. |
| Claiming | Conditional `updateMany` on the `nextRunAt` value read. Only one tick or worker can claim a run. Only INSTALLED shops, at most 20 per tick. |
| Starting | `startAudit` with `scheduleId`, so all limits, the single-active-audit rule and the 3-run median apply |
| Failure | Refused (limit, already running) → `lastOutcome: SKIPPED` with the reason. Queue down → FAILED. Unknown time zone → schedule disabled. |
| Actually active? | Only while the worker runs. Otherwise rows exist and the UI shows them, but nothing executes. |

## 6. Monitoring, regressions and alerts

- **Automatic?** Only scheduled audits feed regression detection. Manual audits do not.
- **Comparison:** after a completed **scheduled** audit, `evaluateRegressions` takes earlier COMPLETED audits of the same shop, device and path (`auditPath`). It uses up to `MAX_BASELINES` of them and calls `detectRegressions` ([app/schedules/regression.js](../../app/schedules/regression.js)): "clearly worse than the median of the previous comparable audits", needing at least 2.
- **Alerts:**
  - one AuditAlert per regressed metric;
  - an open alert for the same schedule and metric is updated (`latestAuditId`) instead of duplicated;
  - it is resolved when a later scheduled audit checks the metric and finds no regression;
  - `(auditId, metric)` is unique.
- **Retrieval:** `listAlerts` (open only by default), shown on Monitoring and on the Dashboard (3).
- **Notifications:** in-app only.

### Monitoring data flow

```mermaid
flowchart LR
  subgraph Storefront
    RUMJS["konvert-rum.js<br/>web-vitals"]
  end
  subgraph Shopify
    AP["App Proxy<br/>/apps/konvert/rum"]
  end
  subgraph Web["Web server"]
    PR["/proxy/rum<br/>handleRumReport"]
    MON["/app/monitoring<br/>loader + actions"]
    DASH["/app (Dashboard)"]
  end
  subgraph Worker
    TICK["schedule-tick (5 min)"]
    AUD["audit-run"]
    AGG["rum-aggregate (1 h)"]
    CLEAN["monitoring-cleanup (24 h)"]
    FOLLOW["afterAuditCompleted"]
  end
  subgraph MySQL
    RS[(RumSample)]
    RD[(RumDaily)]
    SCH[(AuditSchedule)]
    AR[(AuditRun)]
    AL[(AuditAlert)]
    CX[(CruxSnapshot)]
    FA[(FixAction)]
  end
  G[(Google PSI / CrUX)]

  RUMJS --> AP --> PR --> RS
  RS --> AGG --> RD
  CLEAN --> RS
  CLEAN --> RD
  CLEAN --> CX
  MON -- create/toggle/delete --> SCH
  SCH --> TICK -- startAudit --> AR
  AR --> AUD --> G
  AUD --> CX
  AUD --> AR
  AUD --> FOLLOW
  FOLLOW --> AL
  FOLLOW --> FA
  RS --> MON
  RD --> MON
  AL --> MON
  SCH --> MON
  RS --> DASH
  RD --> DASH
  AL --> DASH
```
