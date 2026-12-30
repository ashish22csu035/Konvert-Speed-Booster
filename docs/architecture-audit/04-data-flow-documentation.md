# 04 — Data flow documentation

Each workflow follows the same 12 questions:

1. What starts it?
2. Which file runs first?
3. What happens in the frontend?
4. Which API is called?
5. Which route receives it?
6. Which service handles it?
7. Which external API is called?
8. Which tables are involved?
9. Which fields are written?
10. How is it read back?
11. Where does the merchant see it?
12. What happens on failure?

## Flow 1 — Install and first open

1. **Starts:** the merchant installs the app, or opens it with no offline session.
2. **First file:** [app/routes/app.jsx:23](../../app/routes/app.jsx#L23) (`authenticate.admin`).
3. **Frontend:** Shopify Admin loads the app in an iframe; App Bridge supplies a session token.
4. **API:** Shopify token exchange (inside `@shopify/shopify-app-react-router`).
5. **Route:** any `/app/*` route, or `/auth/*`.
6. **Service:** the library stores the session. Then `afterAuth` → `handleShopAuthenticated` ([shop-lifecycle.server.js:65](../../app/services/shop-lifecycle.server.js#L65)).
7. **External:** Shopify OAuth / token exchange. On reinstall, also `metafieldsSet`.
8. **Tables:** Session, Shop, ShopSettings (if one already exists).
9. **Fields:**
   - `Session.accessToken`, `scope`, `expires`, `refreshToken*`;
   - `Shop.domain`, `status=INSTALLED`, `installedAt`;
   - on reinstall, ShopSettings sync fields.
10. **Read back:** `authenticate.admin` loads the session on every request.
11. **Merchant sees:** the Dashboard.
12. **On failure:** bookkeeping errors are logged and swallowed, so the merchant still gets in. The Settings page retries the sync.

## Flow 2 — Settings to storefront

1. **Starts:** "Save" on Settings.
2. **First file:** [app/routes/app.settings.jsx](../../app/routes/app.settings.jsx) action, `intent=save`.
3. **Frontend:** a fetcher posts `optimizationEnabled`, `excludedScripts` (one per line), `lazyEmbedsEnabled`, `prefetchEnabled`, `rumEnabled`, `rumSampleRate`.
4. **API:** `POST /app/settings`.
5. **Route:** the Settings action.
6. **Service:** `validateSettingsInput` → `saveShopSettings` (`configVersion` +1 when something changed) → `syncStorefrontConfig` → `recordSyncResult`.
7. **External:** Admin GraphQL `currentAppInstallation`, then `metafieldsSet` (namespace `konvert_speed_booster`, key `storefront_config`, type json).
8. **Tables:** ShopSettings.
9. **Fields:** the switches, `excludedScripts`, `configVersion`; then `syncedVersion`, `syncedAt`, `syncError`.
10. **Read back:** the Settings, Speed Booster and Dashboard loaders. The storefront reads the metafield through Liquid.
11. **Merchant sees:** "Settings saved and sent to your storefront", or a sync error with Retry.
12. **On failure:** invalid input → 400 with per-field errors, nothing saved. Metafield write fails → settings stay saved, `syncError` is set, and the "Retry" button calls `intent=sync`.

## Flow 3 — Performance audit

See the sequence diagram in [06-audit-and-monitoring.md §1.2](06-audit-and-monitoring.md).

1. **Starts:** "Run audit", or the schedule tick.
2. **First file:** [app.audits.jsx:71](../../app/routes/app.audits.jsx#L71).
3. **Frontend:** fetcher POST, then polling every 3 s.
4. **API:** `POST /app/audits`; `GET /app/audit-status/:id`.
5. **Route:** the Audits action; the status loader.
6. **Service:** `resolveAuditTarget` → `startAudit` → (worker) `processAuditJob` → `afterAuditCompleted`.
7. **External:** Admin API (web); PSI and CrUX (worker).
8. **Tables:** Shop, AuditRun, CruxSnapshot, then AuditAlert and FixAction (follow-up).
9. **Fields:** see the write audit in [03-database-documentation.md §5](03-database-documentation.md).
10. **Read back:** `findAuditStatus`, `listAudits`, `findLatestCompletedAudit`, `findAudit`.
11. **Merchant sees:** the Audits page (progress, report, history), the report page, the Dashboard.
12. **On failure:** classified errors; retries for transient ones; FAILED with a merchant-safe message; stale audits failed after 5 or 30 minutes.

## Flow 4 — Resources: server scan

1. **Starts:** "Scan now" on Resources.
2. **First file:** [app.resources.jsx:57](../../app/routes/app.resources.jsx#L57), `intent=scan`.
3. **Frontend:** fetcher POST; a spinner until the request returns. The scan runs **inside this request** and is not queued.
4. **API:** `POST /app/resources`.
5. **Route:** the Resources action.
6. **Service:**
   - `runServerScan` ([resource-inventory.server.js:162](../../app/services/resource-inventory.server.js#L162)):
     - `findOrCreateShop`;
     - `refuseIfTooSoon` (30 s);
     - `readStorefrontPassword`;
     - `scanStorefront`.
   - `scanStorefront` ([storefront-scan.server.js:492](../../app/services/storefront-scan.server.js#L492)):
     - optionally `loginToStorefront`;
     - fetch `https://<shop>/`;
     - parse it;
     - fetch the first product and collection links found;
     - merge.
   - `toResourceRows` → `saveScan` → `pruneOldScans`.
7. **External:** HTTP GET (and POST for the password) to the shop's own storefront:
   - user agent `KonvertSpeedBooster/1.0`;
   - up to 5 redirects, each checked by `parsePublicUrl`;
   - DNS through the guarded lookup;
   - 15 s per page, 3 MB HTML cap;
   - gzip/br/deflate decoded.
8. **Tables:** Shop, ShopSettings (exclusions and features for classification), StorefrontAccess (read), ResourceScan, ScannedResource.
9. **Fields:**
   - ResourceScan: `source=SERVER`, `status`, `pages` (each with `nativeRules` evidence, or `errorCode`), `summary`, `resourceCount`, `hasTiming=false`, `errorCode`, `errorMessage`;
   - ScannedResource: all classification fields; `sizeBytes`/`durationMs` null.
10. **Read back:** `getInventory`, `listScans`.
11. **Merchant sees:** the Resources table, the risk totals and a details panel. The Dashboard shows the scan summary. The Speed Booster page shows the prefetch evidence.
12. **On failure:**
    - home page fails (password, 4xx/5xx, timeout, bot block) → a **FAILED scan row is saved** with a merchant message;
    - a product or collection page fails → recorded in `pages` with `errorCode`, the scan still COMPLETED;
    - too soon → `RATE_LIMITED` message, nothing saved.

### What a server scan can and cannot see

| Can see (from HTML) | Cannot see |
|---|---|
| `<script src>` and its async/defer/module loading; inline script and style counts and bytes | Anything added later by JavaScript (most app scripts, pixels and lazy widgets) |
| `<link rel=stylesheet>` (render-blocking or not), preload/prefetch/preconnect/dns-prefetch counts | Sizes, timings, cache behaviour |
| `<img>` (src or data-src, lazy/eager, fetchpriority, width/height present, srcset present) | Displayed size, viewport position |
| `<iframe>`, `<video>`/`<source>`, fonts in inline `<style>`, resources inside `<template>` | Fonts and images referenced from external CSS files |
| Speculation-rules tags; the `Speculation-Rules` response header (usually **not** sent to this user agent) | Whether the browser actually prefetched |

It does **not** execute JavaScript; it parses HTML with regular expressions ([storefront-scan.server.js:45-47](../../app/services/storefront-scan.server.js#L45-L47)).

### Password-protected stores

1. `loginToStorefront` first requests `https://<shop>/password` and follows redirects to learn the real host. If `/password` redirects to the home page, there is no password, and it stops there.
2. It POSTs `form_type=storefront_password&utf8=✓&password=…` as `application/x-www-form-urlencoded` over HTTPS.
3. It keeps `Set-Cookie` values per host in an in-memory jar (`createCookieJar`), never stored.
4. It refuses `/challenge` (captcha) and 429.
5. It confirms the home page no longer shows the password form.

The password is stored encrypted (AES-256-GCM) in StorefrontAccess.

## Flow 5 — Resources: browser report import

1. **Starts:** the merchant runs `copy(await KonvertSpeedBooster.whenObserved() && KonvertSpeedBooster.getReport())` in the storefront console (optimizations must be on), then pastes the result.
2. **First file:** [app.resources.jsx:69](../../app/routes/app.resources.jsx#L69), `intent=import`.
3–12. As in [05-storefront-runtime.md §6](05-storefront-runtime.md). Writes `source=BROWSER_REPORT`, `runtimeVersion`, a single page, and `sizeBytes`/`durationMs` where the browser exposed them (`hasTiming` true if any).

### Resources persistence: sequence diagram

```mermaid
sequenceDiagram
  autonumber
  participant UI as Resources page
  participant A as /app/resources action
  participant RI as resource-inventory.server
  participant SS as storefront-scan.server
  participant SA as storefront-access.server
  participant SF as Storefront (HTTPS)
  participant DB as MySQL

  UI->>A: POST intent=scan
  A->>RI: runServerScan(db, session.shop)
  RI->>DB: Shop upsert (findOrCreateShop)
  RI->>DB: ResourceScan findFirst createdAt > now-30s
  alt scanned in the last 30 s
    RI-->>A: throw RATE_LIMITED
    A-->>UI: {ok:false, error}
  end
  RI->>SA: readStorefrontPassword
  SA->>DB: StorefrontAccess.passwordCipher
  SA-->>RI: plaintext or null (in memory only)
  RI->>SS: scanStorefront(shop, {password})
  opt password saved
    SS->>SF: GET /password (follow redirects), POST /password
  end
  SS->>SF: GET / (+ product, + collection)
  SF-->>SS: HTML + Speculation-Rules header
  SS-->>RI: pages, resources, summary, storeHosts
  RI->>DB: ShopSettings (exclusions, features)
  RI->>RI: toResourceRows (classify + rules; max 400)
  rect rgb(235,245,255)
    note over RI,DB: one transaction
    RI->>DB: ResourceScan create (COMPLETED)
    RI->>DB: ScannedResource createMany
  end
  RI->>DB: ResourceScan deleteMany (all but newest 5)  [cascade deletes their resources]
  RI-->>A: scan
  A-->>UI: "Scan complete: N resources found."
  UI->>A: loader revalidates → getInventory
```

Answers to Part 4F of the audit request:

| Question | Answer |
|---|---|
| When is a ResourceScan created? | Once per scan or import, **after** the work has finished. There is no PENDING or RUNNING state (the enum has only COMPLETED and FAILED). |
| When are ScannedResource rows inserted? | In the same transaction as the scan row. |
| One scan, many resources? | Yes, 1:N, up to 400. |
| Old resources? | Kept with their scan until the scan is pruned (the 6th-oldest goes). |
| New scan replaces, appends or keeps? | **Appends** a new scan; the previous 4 are kept; older ones are deleted. |
| Failed scans create records? | Yes: a FAILED ResourceScan with no resources. **These count towards the 5** (H-1). |
| Counts and summary | `resourceCount = rows.length`; `summary` from the scanner, merged across pages (max per counter); risk totals computed on read (`groupBy`). |
| Orphans possible? | No. `onDelete: Cascade` from both Shop and ResourceScan, and creation is transactional. |
| Transaction | Yes for create. Pruning runs **after** the transaction, separately. |

## Flow 6 — Fix Center action

1. **Starts:** "Start" on an issue (or approve, apply, reject, "I made this change", roll back).
2. **First file:** [app.fix-center.jsx](../../app/routes/app.fix-center.jsx) action.
3. **Frontend:** fetcher POST with `intent`, `id` or `issueKey`, and `themeId` (for theme code).
4. **API:** `POST /app/fix-center`.
5. **Route:** the Fix Center action.
6. **Service:**
   - `currentIssues` rebuilds the issue list from the shop's own data, so the browser's `issueKey` must match a current issue;
   - then `createFixAction` / `approveFixAction` / `rejectFixAction` / `markFixAttempted` / `applyFixAction` / `rollbackFixAction`.
7. **External:**
   - THEME_CODE creation reads theme files (Admin API `theme.files`, read-only);
   - RUNTIME apply and rollback write the settings metafield.
8. **Tables:** FixAction; ShopSettings (RUNTIME); AuditRun (read).
9. **Fields:** `status`, `proposal`, `history`, `approvedAt`/`appliedAt`/`rolledBackAt`, `error`; for RUNTIME, the setting and `configVersion`.
10. **Read back:** `listFixActions`.
11. **Merchant sees:** the Fix Center, and the 5 newest actions on the Dashboard.
12. **On failure:**
    - state changes are conditional on the expected status (a double click is refused);
    - RUNTIME publish failure → the setting is reverted and re-published, and the action returns to APPROVED with the error;
    - an exception during apply → FAILED.

**Verification (separate flow):** the worker runs `verifyFixActions` after every completed audit. The Fix Center loader runs `verifyScanFixActions` on every page load.

## Flow 7 — RUM

See [06-audit-and-monitoring.md §4](06-audit-and-monitoring.md):

- **starts:** a shopper's page becomes hidden;
- **first file:** `storefront/src/rum.js`;
- **no merchant action;**
- **tables:** RumSample → RumDaily;
- **seen on:** Monitoring and the Dashboard;
- **on failure:** the beacon is ignored and the shopper is unaffected; invalid → 400, over the limit → 429, disabled shop → 204 with nothing saved.

## Flow 8 — Uninstall and redact

1. `app/uninstalled` webhook → HMAC verified → `handleAppUninstalled`:
   - delete Session rows;
   - Shop → UNINSTALLED;
   - ShopSettings sync fields → null;
   - delete StorefrontAccess.
2. Effects:
   - scheduled audits stop (`claimDueSchedules` needs INSTALLED);
   - RUM stops being saved (`recordRumSamples` needs INSTALLED);
   - Shopify itself removes the app-data metafield and the embed.
3. 48 hours later, `shop/redact` → `redactShop`: delete sessions and the Shop row in one transaction; everything else cascades.

## Part 14 — Data lifecycle matrix

| Feature | Trigger | Frontend file | API endpoint | Backend route | Service | Prisma model(s) | DB operation | UI consumer |
|---|---|---|---|---|---|---|---|---|
| Install | Open app / install | — | `/auth/*`, any `/app/*` | app.jsx, auth.$.jsx | Shopify lib; `handleShopAuthenticated` | Session, Shop, ShopSettings | create/upsert | All pages |
| Settings save | "Save" | app.settings.jsx | POST /app/settings `save` | app.settings action | shop-settings, storefront-config | ShopSettings | update | Settings, Speed Booster, Dashboard; storefront via metafield |
| Settings sync retry | "Retry" | app.settings.jsx | POST /app/settings `sync` | same | storefront-config | ShopSettings | update sync fields | Same |
| Storefront password | Save/Test/Remove | app.settings.jsx | POST /app/settings `*Password` | same | storefront-access | StorefrontAccess | upsert/update/delete | Settings (status only); server scan |
| Audit start | "Run audit" | AuditForm.jsx | POST /app/audits | app.audits action | audit-target, run-audit, queue | Shop, AuditRun | create | Audits |
| Audit execution | Redis job | — | — (worker) | worker.js | run-audit, pagespeed, psi-report, crux | AuditRun, CruxSnapshot | update, upsert | Audits, report, Dashboard |
| Audit progress | Polling | use-audit-status.js | GET /app/audit-status/:id | status loader | audit-store | AuditRun | read (+stale update) | Audits, report page |
| Audit follow-up | Audit COMPLETED | — | — (worker) | handlers | schedules, fix-actions | AuditAlert, FixAction | create/update | Monitoring, Fix Center |
| Server scan | "Scan now" | app.resources.jsx | POST /app/resources `scan` | resources action | resource-inventory, storefront-scan | ResourceScan, ScannedResource | create (tx), delete (prune) | Resources, Dashboard, Speed Booster, Fix Center\*, Image Optimizer\* |
| Browser report | Console copy + paste | app.resources.jsx | POST /app/resources `import` | resources action | resource-inventory | ResourceScan, ScannedResource | create (tx), delete | Same |
| Storefront observation | Page load | runtime.js, observer.js | **none** | — | — | — | **none** | `window.KonvertSpeedBooster` only |
| Prefetch | Page load | prefetch.js | none | — | — | — | none | Speed Booster (evidence from the server scan) |
| Lazy embeds | Page load | lazy-embeds.js | none | — | — | — | none | — |
| RUM collect | Page hidden | rum.js | POST /apps/konvert/rum | proxy.rum.jsx | handle-report, rum.server | RumSample | createMany | Monitoring, Dashboard |
| RUM aggregate | Hourly job | — | — | worker | rum.server | RumSample → RumDaily | groupBy/read → upsert | Monitoring |
| Retention | Daily job | — | — | worker | rum.server | RumSample, RumDaily, CruxSnapshot | deleteMany | — |
| Schedule create | Monitoring form | app.monitoring.jsx | POST /app/monitoring `create-schedule` | monitoring action | schedules, audit-target | AuditSchedule | create | Monitoring, Dashboard |
| Schedule run | 5-min job | — | — | worker | schedules, run-audit | AuditSchedule, AuditRun | update, create | Monitoring, Audits |
| Alert dismiss | "Dismiss" | app.monitoring.jsx | POST /app/monitoring `dismiss-alert` | monitoring action | schedules | AuditAlert | update | Monitoring, Dashboard |
| Fix action | Fix Center buttons | app.fix-center.jsx | POST /app/fix-center | fix-center action | fix-actions, theme-fix, shop-settings | FixAction, ShopSettings | create/update | Fix Center, Dashboard |
| Scan fix verification | Fix Center page load | app.fix-center.jsx | GET /app/fix-center | fix-center loader | fix-actions | FixAction | update | Fix Center |
| Image Optimizer | Page load | app.image-optimizer.jsx | GET /app/image-optimizer | loader | products.server, catalog, analysis | AuditRun, ScannedResource (read) | read only | Image Optimizer |
| Uninstall | Webhook | — | POST /webhooks/app/uninstalled | webhook route | shop-lifecycle | Session, Shop, ShopSettings, StorefrontAccess | delete/update | — |
| Scope change | Webhook | — | POST /webhooks/app/scopes_update | webhook route | (inline) | Session | update | — |
| Redact | Webhook | — | POST /webhooks/compliance | webhook route | shop-lifecycle | Session, Shop (+cascade) | delete | — |

\* Fix Center and Image Optimizer read the scan, but their scan sections stay empty because of C-1.

### Broken links in the chain

| Kind of break (from the audit request) | Found? | Where |
|---|---|---|
| UI calls an endpoint that does not exist | No | Every fetcher posts to its own route; the status poll route exists |
| Endpoint exists but does not save anything | No (by design: Image Optimizer, Speed Booster and Dashboard are read-only) | — |
| Service saves data but the UI never retrieves it | Partly: `CruxSnapshot` is only a cache (the UI reads the copy in `AuditRun.report`); `FixAction.history` is shown; `AuditRun.psiRequests` is internal | — |
| Database fields with no code using them | **Yes**: `FixAction.backupContent`, `FixAction.backupChecksum` | [schema.prisma:417-418](../../prisma/schema.prisma#L417-L418) |
| Storefront script collects data but never submits it | **Yes**: the observer's resource scan on every page view | [observer.js:38](../../storefront/src/observer.js#L38) |
| Backend receives data but fails to persist it | Silent non-save of RUM when the shop is disabled (intended) | [rum.server.js:41-42](../../app/services/rum.server.js#L41-L42) |
| Data persisted but not scoped to the shop | No (see [08-security-and-data-isolation.md](08-security-and-data-isolation.md)) | — |
| Feature flag enabled but the runtime never acts on it | **Prefetch**: checked, but always skips in production | [prefetch.js:108](../../storefront/src/prefetch.js#L108) |
| Data saved but read back incorrectly | **Yes**: scan findings are stored with a combined `reason` that the Fix Center and Image Optimizer cannot match (C-1) | [resource-inventory.server.js:74](../../app/services/resource-inventory.server.js#L74) vs [fixes/rules.js:403](../../app/fixes/rules.js#L403), [images/analysis.js](../../app/images/analysis.js) |
