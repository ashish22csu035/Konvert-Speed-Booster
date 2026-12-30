# 08 — Security and data isolation

No secrets, tokens or passwords were printed while preparing this document. Values are described by type only.

## 1. Shopify authentication

| Topic | How it works | Evidence |
|---|---|---|
| OAuth / install | Embedded app with **token exchange**: App Bridge sends a session token; `authenticate.admin` exchanges it for an **offline** access token when the shop has none. Outside Admin, `/auth/login` starts the classic OAuth redirect. | [shopify.server.js:52-76](../../app/shopify.server.js#L52-L76) |
| Session storage | `PrismaSessionStorage` → `Session` table | [shopify.server.js:59](../../app/shopify.server.js#L59) |
| Token used for Admin API | The shop's **offline** session token (`admin` from `authenticate.admin`). The app uses no online (per-user) tokens. | All `admin.graphql` calls |
| Long-lived tokens | `future.expiringOfflineAccessTokens: true`: offline tokens expire and come with a refresh token (stored in `refreshToken`/`refreshTokenExpires`). The **library** refreshes them; no app code does. UNVERIFIED in a running store. | [shopify.server.js:71](../../app/shopify.server.js#L71) |
| Shop identification | `session.shop` (myshopify domain) from the verified token. No route reads a shop ID or domain from the form, the URL or the body. | Every route |
| Install bookkeeping | `afterAuth` → `markShopInstalled` + re-sync settings | [shop-lifecycle.server.js:65](../../app/services/shop-lifecycle.server.js#L65) |
| Uninstall | Webhook → delete sessions, mark UNINSTALLED, reset sync, delete storefront password | [shop-lifecycle.server.js:96](../../app/services/shop-lifecycle.server.js#L96) |
| Webhooks | `authenticate.webhook` verifies the HMAC; invalid → 401, malformed → 400 before app code runs. Compliance handler also requires payload `shop_domain` == verified shop. | [webhooks.compliance.jsx](../../app/routes/webhooks.compliance.jsx), [shop-lifecycle.server.js:142](../../app/services/shop-lifecycle.server.js#L142) |
| Scopes | `read_themes,read_products,write_app_proxy`. No `write_themes`; no product writes. | [shopify.app.konvert-speed-booster.toml:40](../../shopify.app.konvert-speed-booster.toml#L40) |
| Scope checks in code | `session.scope` is checked before theme and product queries; a missing scope shows "missing-scope", not an error | [audit-target.server.js:137](../../app/services/audit-target.server.js#L137), [products.server.js:49](../../app/images/products.server.js#L49) |
| App Proxy | `authenticate.public.appProxy` verifies Shopify's signature over the query string; `shop` is taken only from that signed query | [handle-report.server.js:21](../../app/rum/handle-report.server.js#L21) |
| Storefront requests | The storefront never calls authenticated endpoints. Config is delivered through the metafield; RUM goes through the signed proxy. | — |

## 2. Store isolation (verified query by query)

**Rule used throughout:** every read and write that serves a merchant filters with `shop: { domain: session.shop }` (a join on the unique domain) or with a `shopId` obtained from that domain. This held for every query reviewed.

| Area | How it is scoped | Unscoped functions and why that is safe |
|---|---|---|
| Audits | `findAudit`, `findAuditStatus`, `listAudits`, `listComparableAudits`, `findLatestCompletedAudit`, `findPreviousComparableAudit` filter by shop domain; a foreign ID returns null → 404 | `claimAudit`, `saveRunProgress`, `recordPsiRequest`, `requeueAudit`, `completeAudit`, `failAudit` take an ID only. They are called only by the worker (ID from its own queue) or right after `prepareAudit` created the row. The job payload is an ID created server-side. |
| Resources | `getInventory` (scan filtered by shop; `resource` ID also requires `scanId` = that scan), `listScans`, `latestScanSummary`, `listScanImages`, `listScanFindings`, `getNativePrefetchEvidence` | `pruneOldScans` uses `shopId` from `findOrCreateShop` |
| Settings | `getShopSettings`/`saveShopSettings` by domain | `recordSyncResult` by settings ID from the same request |
| Storefront password | By domain; the cipher is bound to the domain (GCM authenticated data), so a cipher copied to another shop's row cannot be decrypted | — |
| Fix Center | `transition` uses `{ id, shop: { domain } }` and the expected status; creation needs the issue to be in the shop's own rebuilt list; theme IDs must be in the shop's own theme list | `appendHistory`, `verifyFixActions` by ID or the audit's `shopId` (worker, after a scoped check) |
| Monitoring | Schedules, alerts and RUM by domain; update and delete through `updateMany`/`deleteMany` with the domain, so a foreign ID changes nothing | `claimDueSchedules`, `aggregateRumDay`, `cleanupMonitoringData` act on all shops (worker only), each row keeping its own `shopId` |
| CrUX cache | Key `(shopId, cacheKey)` | — |
| RUM ingest | Shop from the App Proxy signature; saved only for INSTALLED shops with both switches on | — |

**Conclusion: no query was found that could return or modify another store's data** through a merchant-facing request. INFERRED from reading. A test suite covers several of these (`*.db.test.js` create two shops and check isolation), but not every function.

## 3. Sensitive data at rest

| Data | Stored where | Protected how |
|---|---|---|
| Offline access token, refresh token | `Session.accessToken`, `Session.refreshToken` | **Plain text** (the session library's default). Anyone with database read access can use the token against the store's Admin API, within the granted scopes. |
| Storefront password | `StorefrontAccess.passwordCipher` | AES-256-GCM, random 12-byte IV, domain as authenticated data, key from `STOREFRONT_CREDENTIALS_KEY` (never in the database). Never returned to the browser (`getStorefrontAccess` selects status fields only). |
| Merchant staff details | `Session` user fields (`firstName`, `lastName`, `email`) | Only filled for online sessions, which the app does not use, so normally empty. INFERRED. |
| Customer data | None stored | RUM has no URL, IP or visitor ID; scans have no query strings or HTML |
| API keys (PSI, CrUX) | Environment only | Sent as `X-Goog-Api-Key` headers, never in URLs; the browser only learns whether a key exists (`hasApiKey`) |
| Redis password | Environment only | `describeRedis` logs "password set/not set" only |

## 4. Logging

- 25 `console.*` calls in `app/`, all reviewed. They log fixed text, error **types** or **codes**, IDs (audit, settings, job, webhook) and shop domains.
- No log line prints a token, password, cookie, API key or request body. VERIFIED by search: the only matching line logs `error.name`.
- The metafield-sync failure log includes up to 120 characters of the error message. The messages are the app's own short summaries ("GraphQL errors: n", "metafieldsSet userErrors: CODE"), not Shopify's raw response ([storefront-config.server.js:106-108](../../app/services/storefront-config.server.js#L106-L108)).
- The worker logs job IDs, names, attempts and error codes, never job data.

## 5. Network safety (SSRF)

- Every merchant-influenced URL goes through `validatePublicUrl`/`parsePublicUrl` and a guarded DNS lookup that refuses private, loopback, link-local and metadata addresses, on every redirect ([url-safety.server.js](../../app/services/url-safety.server.js)).
- Audit targets must be on the store's own hosts.
- The server scan only fetches `https://<shop>/` and same-host links it found.
- Limits: 5 redirects, 10 to 15 s timeouts, a 3 MB body cap.

## 6. Security risks found

| ID | Risk | Severity | Evidence | Recommendation |
|---|---|---|---|---|
| S-1 | Offline and refresh tokens stored unencrypted | Medium (standard for Shopify apps, but a database leak exposes every store's Admin API, within the scopes) | `Session.accessToken @db.Text` | Restrict database access and backups; consider an encrypting session-storage wrapper later; keep scopes minimal (already done) |
| S-2 | shop/redact deletes the shop whatever its current status | Medium if Shopify ever sends shop/redact for a store that has since reinstalled (UNVERIFIED whether it does) | `redactShop` has no status check ([shop-lifecycle.server.js:115](../../app/services/shop-lifecycle.server.js#L115)) | Confirm Shopify's behaviour; consider skipping, or logging loudly, when the shop is INSTALLED and its `installedAt` is after the uninstall |
| S-3 | Public RUM endpoint accepts plausible fake values | Low (bounded values, 1 KB body, 600 reports per shop per minute, signed shop) | [rum.server.js:25](../../app/services/rum.server.js#L25) | Accept as inherent; optionally lower the limit, or detect outliers before rating |
| S-4 | Browser report trusts `page.host` as a store host for first-party labels | Low (affects only the merchant's own classification) | [resource-inventory.server.js:300](../../app/services/resource-inventory.server.js#L300) | Keep only hosts equal to the shop domain or its primary domain |
| S-5 | A Fix Center GET performs writes | Low (scoped, idempotent) | `verifyScanFixActions` in the loader | Move to the action or the worker |
| S-6 | `/app/speed-booster` has no `headers` export | Low: on a re-authentication redirect thrown by `authenticate.admin`, the boundary headers Shopify needs may be missing (INFERRED from the template convention) | [app.speed-booster.jsx](../../app/routes/app.speed-booster.jsx) | Add `export const headers = (args) => boundary.headers(args)` like the other pages |
| S-7 | Scan rate limit is check-then-insert | Low | `refuseIfTooSoon` | Accept, or use a per-shop lock |

No **critical** security issue (cross-store data exposure, secret leakage or missing authentication) was found.
