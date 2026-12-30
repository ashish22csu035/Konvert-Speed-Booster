# 03 — Database documentation

Sources: [prisma/schema.prisma](../../prisma/schema.prisma), the 9 migrations in `prisma/migrations/`, [app/db.server.js](../../app/db.server.js), and every `db.<model>.*` call in `app/`. The code has no raw SQL (`$queryRaw`/`$executeRaw`: none found). It uses exactly two transactions:

- [resource-inventory.server.js:108](../../app/services/resource-inventory.server.js#L108): a scan and its resources;
- [shop-lifecycle.server.js:116](../../app/services/shop-lifecycle.server.js#L116): sessions and the Shop row on shop/redact.

Whether a table holds real production data could not be checked: nothing is deployed, and the audit did not query the development database. "Status" below means whether code actively uses the table.

## 1. How the database is reached

- One `PrismaClient` for the web process ([db.server.js](../../app/db.server.js)), cached on `global` in development so hot reloads do not open new pools.
- The worker imports the same file after loading `.env` ([worker.js:96](../../app/jobs/worker.js#L96)).
- **Services never import the client.** Routes pass `db` in as the first argument, so tests can hand them a client for the `konvert_test` database.
- Migrations: `prisma migrate deploy` runs on every `shopify app dev` start ([shopify.web.toml](../../shopify.web.toml)) and in Docker (`npm run setup`).

## 2. Relationships (verified from the schema)

```
Session                  (no foreign key; linked to Shop by Session.shop = Shop.domain)

Shop  (domain unique)
 ├── ShopSettings        1:1   shopId unique          onDelete: Cascade
 ├── StorefrontAccess    1:1   shopId unique          onDelete: Cascade
 ├── AuditRun            1:N                          onDelete: Cascade
 │    └── AuditAlert     1:N   via auditId            onDelete: Cascade
 ├── AuditSchedule       1:N                          onDelete: Cascade
 │    └── AuditRun       1:N   via scheduleId         onDelete: SetNull
 ├── AuditAlert          1:N   (also a direct shopId) onDelete: Cascade
 ├── ResourceScan        1:N                          onDelete: Cascade
 │    └── ScannedResource 1:N  via scanId             onDelete: Cascade
 ├── CruxSnapshot        1:N   unique (shopId, cacheKey)
 ├── RumSample           1:N
 ├── RumDaily            1:N   unique (shopId, day, pageType, device, metric)
 └── FixAction           1:N
      (auditId, verificationAuditId, themeId are plain strings, NOT foreign keys)
```

What this means in practice:

- **Deleting a Shop row deletes all of its data** by cascade. Only `redactShop` does this, on the shop/redact webhook.
- **Sessions are not cascaded.** They are deleted separately by domain, on uninstall and on redact.
- **`FixAction.auditId` is a loose reference.** If an audit row disappeared, the action would keep a dangling ID. Today nothing deletes single audits, so this cannot happen yet.
- **`AuditSchedule` deletion keeps its audits** (`SetNull`), so history survives a cancelled schedule.

## 3. Model by model

### Session (`Session` table)

| Question | Answer |
|---|---|
| Purpose | Shopify OAuth sessions: the **offline access token** the app uses for Admin API calls |
| Primary key | `id` (string set by the library, for example `offline_<shop>`) |
| Important fields | `shop`, `accessToken` (Text), `scope`, `expires`, `refreshToken`, `refreshTokenExpires`, `isOnline` |
| Optional | `scope`, `expires`, user fields (`userId`, `firstName`, `email`, ...), `refreshToken*` |
| Relationships | None in the schema; matched to `Shop.domain` by `shop` |
| Created / updated by | `PrismaSessionStorage` inside `@shopify/shopify-app-session-storage-prisma`, during token exchange in `authenticate.admin` ([shopify.server.js:59](../../app/shopify.server.js#L59)). `scope` is also updated by [webhooks.app.scopes_update.jsx:25](../../app/routes/webhooks.app.scopes_update.jsx#L25) |
| Read by | The Shopify library on every authenticated request; the app reads `session.scope` to check `read_themes` and `read_products` ([audit-target.server.js:137](../../app/services/audit-target.server.js#L137), [products.server.js:39](../../app/images/products.server.js#L39)) |
| Deleted by | `handleAppUninstalled` and `redactShop` ([shop-lifecycle.server.js:97](../../app/services/shop-lifecycle.server.js#L97), [:117](../../app/services/shop-lifecycle.server.js#L117)) |
| Encrypted? | **No.** The access and refresh tokens are stored as plain text, the library's default. See [08-security-and-data-isolation.md](08-security-and-data-isolation.md). |
| Status | Active |

### Shop (`Shop` table)

| Question | Answer |
|---|---|
| Purpose | One row per store that has used the app; the parent of all feature data |
| Primary key | `id` (cuid) |
| Important fields | `domain` (unique, the myshopify.com domain), `status` (INSTALLED/UNINSTALLED), `installedAt`, `uninstalledAt` |
| Created by | `findOrCreateShop` (upsert on `domain`; a lost race reads the winner's row) ([audit-store.server.js:45](../../app/services/audit-store.server.js#L45)), called from almost every service; and `markShopInstalled` in `afterAuth` ([shop-lifecycle.server.js:38](../../app/services/shop-lifecycle.server.js#L38)) |
| Updated by | `markShopInstalled` (UNINSTALLED → INSTALLED), `handleAppUninstalled` (→ UNINSTALLED) |
| Read by | Nearly every scoped query, through `where: { shop: { domain } }`; `recordRumSamples` and `claimDueSchedules` check `status` |
| Deleted by | `redactShop` (shop/redact), which cascades to everything below |
| Status | Active |

### ShopSettings (`ShopSettings` table)

| Question | Answer |
|---|---|
| Purpose | The merchant's storefront switches and the sync state of the storefront copy |
| Primary key | `id`; `shopId` is unique (one row per shop) |
| Important fields | `optimizationEnabled` (master switch, default false), `excludedScripts` (JSON string array), `lazyEmbedsEnabled`, `prefetchEnabled`, `rumEnabled`, `rumSampleRate` (default 10), `configVersion`, `syncedVersion`, `syncedAt`, `syncError` |
| Created by | `getShopSettings` on first need, with safe defaults ([shop-settings.server.js:145](../../app/services/shop-settings.server.js#L145)). Every admin page that reads settings can trigger it. |
| Updated by | `saveShopSettings` (only when something changed; `configVersion` +1) ([:183](../../app/services/shop-settings.server.js#L183)); `recordSyncResult` ([:232](../../app/services/shop-settings.server.js#L232)); `resetSyncState` on uninstall ([:258](../../app/services/shop-settings.server.js#L258)); the Fix Center's `settingSaver` (through `saveShopSettings`) |
| Read by | Settings, Speed Booster, Dashboard, Monitoring, Fix Center, resource classification, `recordRumSamples`, `handleShopAuthenticated` |
| Status | Active. Every field is consumed; see [02-feature-audit.md](02-feature-audit.md) §Settings |

### StorefrontAccess (`StorefrontAccess` table)

| Question | Answer |
|---|---|
| Purpose | The storefront password the merchant saves so the **server scan** can log in to a password-protected store |
| Primary key | `id`; `shopId` unique |
| Important fields | `passwordCipher` (`v1:` + base64 of IV, tag and ciphertext; AES-256-GCM with the shop domain as authenticated data), `status` (UNTESTED/OK/REJECTED/FAILED), `statusMessage`, `checkedAt` |
| Created / updated by | `saveStorefrontPassword` (upsert, status back to UNTESTED); `testStorefrontAccess` (status, message, `checkedAt`) ([storefront-access.server.js:119](../../app/services/storefront-access.server.js#L119), [:164](../../app/services/storefront-access.server.js#L164)) |
| Read by | `getStorefrontAccess` (status only, never the cipher); `readStorefrontPassword` (decrypts for a scan only) |
| Deleted by | `removeStorefrontPassword`; `handleAppUninstalled` (at once); cascade on redact |
| Status | Active |

### AuditRun (`AuditRun` table)

| Question | Answer |
|---|---|
| Purpose | One PageSpeed audit: its progress and its saved result |
| Primary key | `id` |
| Important fields | `requestedUrl`, `finalUrl`, `device`, `status` (QUEUED/RUNNING/COMPLETED/FAILED), `runningLock` (unique; holds the shopId while active, which gives **one active audit per shop**), `attempts`, `runCount` (3 for queued audits), `completedRuns`, `runResults` (partial runs, cleared at the end), `psiRequests`, `startedAt`, `progressAt`, `scheduleId`, `pageType`, `themeId`/`themeName`/`themeRole`, four scores, `report` (JSON: metrics, diagnostics, insights, field data, CrUX), `errorMessage`, `completedAt` |
| Indexes | `(shopId, createdAt)`, `(scheduleId)`, unique `runningLock` |
| Created by | `createRunningAudit` ([audit-store.server.js:186](../../app/services/audit-store.server.js#L186)) from `prepareAudit` ([run-audit.server.js:94](../../app/services/run-audit.server.js#L94)), started by the Audits action or the schedule tick |
| Updated by | `claimAudit`, `saveRunProgress`, `recordPsiRequest`, `requeueAudit`, `completeAudit`, `failAudit`, `failStaleAudits` (all in audit-store) |
| Read by | Audits page, report page, status polling, Dashboard, Fix Center, Image Optimizer, regression checks, fix verification |
| Deleted | **Never on its own.** Only by cascade on redact. No retention limit. |
| Status | Active |

### ResourceScan (`ResourceScan` table)

| Question | Answer |
|---|---|
| Purpose | One snapshot of the storefront's resource inventory |
| Important fields | `source` (SERVER / BROWSER_REPORT), `status` (COMPLETED / FAILED: there is no pending or running state), `pages` (JSON: path, pageType, resourceCount, `nativeRules` evidence or `errorCode`), `summary` (JSON counts), `resourceCount`, `hasTiming`, `runtimeVersion`, `errorCode`, `errorMessage` |
| Created by | `saveScan`, inside a transaction with its resources ([resource-inventory.server.js:107](../../app/services/resource-inventory.server.js#L107)), from `runServerScan` and `importBrowserReport` |
| Updated by | Nothing: rows are never updated |
| Read by | Resources page (`getInventory`, `listScans`), Dashboard (`latestScanSummary`), Fix Center and Image Optimizer (`listScanFindings`, `listScanImages`), Speed Booster (`getNativePrefetchEvidence`) |
| Deleted by | `pruneOldScans`: keeps the newest **5 scans of any status** per shop ([:94](../../app/services/resource-inventory.server.js#L94)) |
| Status | Active |

### ScannedResource (`ScannedResource` table)

| Question | Answer |
|---|---|
| Purpose | One resource (file) of a scan with its classification and the rule decision |
| Important fields | `url` (no query string), `host`, `kind`, `loading`, `vendor`, `category`, `party`, `risk`, `confidence`, `action`, `outcome`, `recommendation`, `reason`, `sizeBytes`, `durationMs`, `details` (JSON) |
| Created by | `createMany` inside the scan's transaction; rows come from `toResourceRows` ([:53](../../app/services/resource-inventory.server.js#L53)), at most 400 per scan |
| Read by | `getInventory` (filters, `groupBy` risk, distinct vendors), `latestScanSummary` (count), `listScanFindings`, `listScanImages` |
| Deleted | By cascade when its scan is pruned |
| Note | `reason` is stored as the classification reason **plus** the rule reason. Two readers look rules up by exact `reason` and never match. See [09-bugs-and-gaps.md](09-bugs-and-gaps.md) C-1. |
| Status | Active (written and read), with that defect |

### CruxSnapshot (`CruxSnapshot` table)

| Question | Answer |
|---|---|
| Purpose | 24-hour cache of a Chrome UX Report answer per shop, page and form factor |
| Important fields | `cacheKey` (SHA-256 of the form factor and the URL without its query string), `url`, `formFactor` (PHONE/DESKTOP), `status` (AVAILABLE/UNAVAILABLE), `data`, `fetchedAt` |
| Created / updated by | `getFieldData` upsert ([crux.server.js:187](../../app/services/crux.server.js#L187)), called by the worker after an audit's PSI runs |
| Read by | `getFieldData` only (cache lookup). The UI shows CrUX from the copy saved inside `AuditRun.report.crux`, not from this table. |
| Deleted by | `cleanupMonitoringData` after 7 days ([rum.server.js:156](../../app/services/rum.server.js#L156)) |
| Status | Active as a cache. Not a history: one row per key, overwritten |

### RumSample (`RumSample` table)

| Question | Answer |
|---|---|
| Purpose | One Core Web Vitals value from one real visitor's page view |
| Important fields | `pageType`, `device`, `metric` (LCP/INP/CLS/FCP/TTFB), `value`, `createdAt`. No URL, IP or visitor ID. |
| Indexes | `(shopId, createdAt)`, `(createdAt)` |
| Created by | `recordRumSamples` `createMany` ([rum.server.js:36](../../app/services/rum.server.js#L36)), only for INSTALLED shops with both `rumEnabled` and `optimizationEnabled` |
| Read by | `aggregateRumDay` (worker), `getRumSummary` (Monitoring and Dashboard) |
| Deleted by | Daily cleanup, after 7 days |
| Status | Active, **only** if RUM and optimizations are on and the worker is running |

### RumDaily (`RumDaily` table)

| Question | Answer |
|---|---|
| Purpose | Daily p75 and rating counts per shop, UTC day, page type, device and metric |
| Created / updated by | `aggregateRumDay` upsert, hourly for today and yesterday ([rum.server.js:102](../../app/services/rum.server.js#L102)) |
| Read by | `getRumSummary` (28-day trend) |
| Deleted by | Daily cleanup, after 90 days |
| Status | Active only with the worker running |

### AuditSchedule (`AuditSchedule` table)

| Question | Answer |
|---|---|
| Purpose | A merchant's daily or weekly recurring audit |
| Important fields | `url` (resolved when saved), `pageType`, `device`, `frequency`, `hour`, `weekday`, `timezone`, `enabled`, `nextRunAt`, `lastRunAt`, `lastAuditId`, `lastOutcome` (STARTED/SKIPPED/FAILED), `lastMessage` |
| Created by | `createSchedule`, at most 5 per shop ([schedules.server.js:75](../../app/services/schedules.server.js#L75)) |
| Updated by | `updateSchedule` (Monitoring toggle), `claimDueSchedules` (conditional update on `nextRunAt`, so each run is claimed once), `runDueSchedules` (outcome) |
| Read by | Monitoring, Dashboard, the scheduler tick |
| Deleted by | `deleteSchedule`; cascade on redact |
| Status | Active **only while the worker runs** |

### AuditAlert (`AuditAlert` table)

| Question | Answer |
|---|---|
| Purpose | In-app regression alert raised by a **scheduled** audit |
| Important fields | `auditId`, `metric`, `message`, `details` (baseline, current, change, threshold), `dismissedAt`, `latestAuditId`, `resolvedAt` |
| Unique | `(auditId, metric)`, so a repeated follow-up cannot duplicate an alert |
| Created by | `evaluateRegressions` ([schedules.server.js:231](../../app/services/schedules.server.js#L231)), from the worker after a completed scheduled audit |
| Updated by | The same function (`latestAuditId`, `resolvedAt`); `dismissAlert` |
| Read by | `listAlerts` (Monitoring, Dashboard) |
| Deleted | Never on its own (no retention); cascade on redact or when its audit is deleted |
| Status | Active with the worker and at least one schedule |

### FixAction (`FixAction` table)

| Question | Answer |
|---|---|
| Purpose | A Fix Center action and its lifecycle |
| Important fields | `issueKey`, `fixType` (RUNTIME/THEME_CODE/MANUAL), `status` (10 values), `title`, `proposal` (JSON), `auditId`, `verificationAuditId`, `themeId`, `fileKey`, `error`, `approvedAt`, `appliedAt`, `verifiedAt`, `rolledBackAt`, `history` (JSON, up to 50 entries) |
| Unused fields | `backupContent`, `backupChecksum`: **schema exists, never written** (only `omit`-ed in reads). Left over from an earlier design where Konvert edited theme files. |
| Created by | `createFixAction` ([fix-actions.server.js:80](../../app/fixes/fix-actions.server.js#L80)) |
| Updated by | `transition` (conditional on the expected status), `appendHistory`, `verifyFixActions` (worker), `verifyScanFixActions` (Fix Center **loader**) |
| Read by | Fix Center, Dashboard |
| Deleted | Never on its own; cascade on redact |
| Status | Active for audit issues. The scan-issue path is effectively dead because of C-1 |

### `_prisma_migrations`

Prisma's own record of the 9 applied migrations. Not used by app code.

## 4. Summary table

| Prisma model | Table | Purpose | Created by | Updated by | Read by | Status |
|---|---|---|---|---|---|---|
| Session | Session | Offline tokens | Shopify library | Library; scopes webhook | Library; scope checks | Active |
| Shop | Shop | Store identity, parent | `findOrCreateShop`, `markShopInstalled` | Lifecycle | All scoped queries | Active |
| ShopSettings | ShopSettings | Switches and sync state | `getShopSettings` | `saveShopSettings`, `recordSyncResult`, `resetSyncState` | 6 pages, RUM, classifier | Active |
| StorefrontAccess | StorefrontAccess | Encrypted storefront password | `saveStorefrontPassword` | `testStorefrontAccess` | Settings, server scan | Active |
| AuditRun | AuditRun | PSI audit and result | `createRunningAudit` | audit-store (8 functions) | Audits, Dashboard, Fix Center, Image Optimizer, worker | Active |
| ResourceScan | ResourceScan | Inventory snapshot | `saveScan` | — | Resources, Dashboard, Fix Center, Image Optimizer, Speed Booster | Active |
| ScannedResource | ScannedResource | One resource | `saveScan` | — | Same as above | Active (C-1 defect) |
| CruxSnapshot | CruxSnapshot | 24 h CrUX cache | `getFieldData` | `getFieldData` | `getFieldData` | Active (cache) |
| RumSample | RumSample | Raw RUM values | `recordRumSamples` | — | Aggregation, Monitoring | Active if switched on |
| RumDaily | RumDaily | Daily RUM p75 | `aggregateRumDay` | `aggregateRumDay` | Monitoring, Dashboard | Active with worker |
| AuditSchedule | AuditSchedule | Recurring audits | `createSchedule` | update/claim/run | Monitoring, Dashboard, worker | Active with worker |
| AuditAlert | AuditAlert | Regression alerts | `evaluateRegressions` | same, `dismissAlert` | Monitoring, Dashboard | Active with worker |
| FixAction | FixAction | Fix lifecycle | `createFixAction` | transitions, verification | Fix Center, Dashboard | Active (2 dead columns) |

## 5. Database write audit

| Model | Operation | File | Function | Trigger | Important fields |
|---|---|---|---|---|---|
| Session | create/update/delete | Shopify library | PrismaSessionStorage | Token exchange or refresh | `accessToken`, `scope`, `expires` |
| Session | update | webhooks.app.scopes_update.jsx | action | `app/scopes_update` webhook | `scope` |
| Session | deleteMany | shop-lifecycle.server.js | `handleAppUninstalled`, `redactShop` | Webhooks | — |
| Shop | upsert | audit-store.server.js | `findOrCreateShop` | Many services | `domain` |
| Shop | upsert + updateMany | shop-lifecycle.server.js | `markShopInstalled` | `afterAuth` | `status`, `installedAt`, `uninstalledAt` |
| Shop | updateMany | shop-lifecycle.server.js | `handleAppUninstalled` | Webhook | `status`, `uninstalledAt` |
| Shop | deleteMany (in transaction) | shop-lifecycle.server.js | `redactShop` | shop/redact | — (cascades) |
| ShopSettings | create | shop-settings.server.js | `getShopSettings` | First page load | defaults |
| ShopSettings | update | shop-settings.server.js | `saveShopSettings` | Settings save; Fix Center apply/rollback | switches, `configVersion` +1 |
| ShopSettings | updateMany | shop-settings.server.js | `recordSyncResult` | After each metafield write | `syncedVersion`, `syncedAt`, `syncError` |
| ShopSettings | updateMany | shop-settings.server.js | `resetSyncState` | Uninstall | sync fields → null |
| StorefrontAccess | upsert | storefront-access.server.js | `saveStorefrontPassword` | Settings | `passwordCipher`, status → UNTESTED |
| StorefrontAccess | update | storefront-access.server.js | `testStorefrontAccess` | Settings "Test" | `status`, `statusMessage`, `checkedAt` |
| StorefrontAccess | deleteMany | storefront-access / lifecycle | `removeStorefrontPassword`, `handleAppUninstalled` | Settings; webhook | — |
| AuditRun | create | audit-store.server.js | `createRunningAudit` | Audits action; schedule tick | QUEUED, `runningLock`, `runCount` 3, target |
| AuditRun | update | audit-store.server.js | `claimAudit` | Worker job start | RUNNING, `startedAt`, `progressAt`, `attempts` +1 |
| AuditRun | update | audit-store.server.js | `recordPsiRequest` | Before each PSI call | `psiRequests` +1 |
| AuditRun | update | audit-store.server.js | `saveRunProgress` | After each PSI run | `runResults`, `completedRuns`, `progressAt` |
| AuditRun | update | audit-store.server.js | `requeueAudit` | Retryable failure | QUEUED (lock kept) |
| AuditRun | update | audit-store.server.js | `completeAudit` | Median done | COMPLETED, scores, `report`, `finalUrl`, lock → null |
| AuditRun | update | audit-store.server.js | `failAudit` | Final failure; queue down | FAILED, `errorMessage`, lock → null |
| AuditRun | updateMany | audit-store.server.js | `failStaleAudits` | Before audit reads and starts | FAILED for RUNNING > 5 min without progress, QUEUED > 30 min |
| ResourceScan + ScannedResource | create + createMany (transaction) | resource-inventory.server.js | `saveScan` | Server scan; report import | all scan and resource fields |
| ResourceScan | deleteMany | resource-inventory.server.js | `pruneOldScans` | After each saved scan (outside the transaction) | — |
| CruxSnapshot | upsert | crux.server.js | `getFieldData` | Worker, per audit | `status`, `data`, `fetchedAt` |
| CruxSnapshot | deleteMany | rum.server.js | `cleanupMonitoringData` | Daily job | — |
| RumSample | createMany | rum.server.js | `recordRumSamples` | Storefront beacon | page, device, metric, value |
| RumSample | deleteMany | rum.server.js | `cleanupMonitoringData` | Daily job | — |
| RumDaily | upsert | rum.server.js | `aggregateRumDay` | Hourly job | count, p75, good, needsWork, poor |
| RumDaily | deleteMany | rum.server.js | `cleanupMonitoringData` | Daily job | — |
| AuditSchedule | create / updateMany / deleteMany | schedules.server.js | `createSchedule`, `updateSchedule`, `deleteSchedule` | Monitoring actions | timing, `enabled`, `nextRunAt` |
| AuditSchedule | updateMany | schedules.server.js | `claimDueSchedules`, `runDueSchedules` | Schedule tick | `nextRunAt`, `lastRunAt`, `lastOutcome`, `lastAuditId` |
| AuditAlert | create / updateMany | schedules.server.js | `evaluateRegressions` | Worker after a scheduled audit | alert; `latestAuditId`; `resolvedAt` |
| AuditAlert | updateMany | schedules.server.js | `dismissAlert` | Monitoring | `dismissedAt` |
| FixAction | create | fix-actions.server.js | `createFixAction` | Fix Center "create" | type, status, `proposal`, `history` |
| FixAction | updateMany + update | fix-actions.server.js | `transition` + `appendHistory` | approve, reject, attempted, apply, rollback | status, timestamps, `history` |
| FixAction | updateMany + update | fix-actions.server.js | `verifyFixActions` | Worker after any completed audit | VERIFIED/FAILED, `verificationAuditId` |
| FixAction | updateMany + update | fix-actions.server.js | `verifyScanFixActions` | **Fix Center page load (GET)** | VERIFIED/FAILED |

### Write behaviour, answered

| Question | Answer |
|---|---|
| Saved immediately or later? | Immediately, in the request, for settings, passwords, scans, fixes, schedules and RUM samples. **Later**, on the worker, for audit results, CrUX, alerts, RUM aggregates and cleanup. |
| Are failures handled? | Audit failures are classified and stored as merchant-safe messages. A failed scan is **stored** as a FAILED scan. A failed metafield sync is stored in `syncError`. RUM write errors would surface as a 500 to the beacon, which the storefront ignores. |
| Transactions | Only scan + resources, and redact. A Fix Center status change and its history append are two separate writes (the history write is not atomic with the status change; acceptable because history is informational). |
| Duplicates possible? | Prevented: one active audit per shop (`runningLock` unique); BullMQ job ID per audit; one schedule run per claim; alerts unique per (audit, metric); RumDaily unique key; CrUX unique (shopId, cacheKey); one open FixAction per issue (checked in code, **not** a constraint, so a double click at the same instant could create two; INFERRED, low likelihood). Scans: the 30-second limit is check-then-insert, not atomic. |
| Unique constraints | `Shop.domain`, `ShopSettings.shopId`, `StorefrontAccess.shopId`, `AuditRun.runningLock`, `CruxSnapshot (shopId, cacheKey)`, `RumDaily (shopId, day, pageType, device, metric)`, `AuditAlert (auditId, metric)` |
| Retained or deleted? | See §7 |

## 6. Database read audit (which page reads what)

| Page or feature | Reads |
|---|---|
| Dashboard `/app` | ShopSettings (+Shop), AuditRun (list of 25, latest completed, previous comparable), ResourceScan + ScannedResource (latest summary and findings), FixAction (100), AuditSchedule, AuditAlert (3), RumSample + RumDaily (only if RUM is on); Admin API: theme, password, products |
| Audits `/app/audits` | AuditRun (25 recent, up to 200 comparable, latest completed); Admin API |
| Report `/app/audits/:id` | AuditRun (one, plus up to 100 candidates for "previous") |
| Status polling | AuditRun (status fields) |
| Resources | ResourceScan (selected or latest completed; 5 kept), ScannedResource (filtered list, distinct vendors, risk counts, one selected) |
| Speed Booster | ShopSettings, newest SERVER ResourceScan's `pages` |
| Image Optimizer | AuditRun (latest completed), ScannedResource (findings, up to 500 images); Admin API products |
| Fix Center | AuditRun (latest and previous), ScannedResource findings, FixAction; Admin API themes |
| Monitoring | AuditAlert, AuditSchedule, RumSample (5 counts + 5 percentile queries), RumDaily (28 days), ShopSettings; Admin API |
| Settings | ShopSettings (+Shop), StorefrontAccess (status only); Admin API |
| Worker | AuditRun, CruxSnapshot, AuditSchedule (+Shop), AuditAlert, FixAction, RumSample (all shops) |

## 7. Retention and growth

| Table | Policy | Where |
|---|---|---|
| ResourceScan / ScannedResource | Newest 5 scans per shop (any status) | `pruneOldScans` |
| RumSample | 7 days | `cleanupMonitoringData` |
| RumDaily | 90 days | same |
| CruxSnapshot | 7 days (cache valid 24 h) | same |
| AuditRun | **None**: grows forever; each row has a `report` JSON | — |
| AuditAlert | **None** | — |
| FixAction | **None** (history capped at 50 entries per action) | — |
| AuditSchedule | Until deleted (max 5 per shop) | — |
| Everything of a shop | Deleted on shop/redact (48 h after uninstall) | `redactShop` |
| Redis jobs | Completed kept 7 days / 1,000; failed 30 days / 5,000 | [config.server.js:24](../../app/jobs/config.server.js#L24) |

Cleanup only happens if the worker is running.

## 8. Indexes and query efficiency

- **Covered well:** history by `(shopId, createdAt)` on AuditRun, ResourceScan and RumSample; `scanId` on ScannedResource; `(enabled, nextRunAt)` on AuditSchedule; the unique keys above.
- **Shop scoping by relation** (`where: { shop: { domain } }`) makes Prisma join Shop on its unique `domain`. Cheap, and it repeats the domain check in every query.
- **RUM percentiles** use `ORDER BY value LIMIT 1 OFFSET n` over a shop's 7-day samples. No index includes `value`, so MySQL sorts all matching rows each time. `getRumSummary` runs 10 such queries per Monitoring or Dashboard load, and `aggregateRumDay` runs 3 queries per group per hour across all shops. Fine at small volume; the main scaling risk (see [09-bugs-and-gaps.md](09-bugs-and-gaps.md) M-1).
- **N+1 patterns (small):**
  - `verifyFixActions` reads the source audit once per pending action;
  - `evaluateRegressions` and the fix transitions each write row by row;
  - all are bounded by small per-shop counts.
- **Large JSON:** `AuditRun.report` (median report, diagnostics and insights, typically tens of KB; not measured) and `runResults` while active (up to 3 parsed reports). The raw PSI response (often over 1 MB) is **not** stored.
- `ScannedResource` filters use `contains` on `url` and `vendor`, which cannot use an index but only run within one scan (at most 400 rows).
