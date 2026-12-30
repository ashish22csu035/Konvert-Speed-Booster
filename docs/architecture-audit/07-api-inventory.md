# 07 — API inventory

The app has **no separate REST API**. Its "endpoints" are React Router routes:

- a GET runs the route's `loader`;
- a POST runs its `action`;
- admin pages receive loader data as JSON when navigated client-side (React Router's data requests), or as HTML on full loads.

Every `/app/*` endpoint authenticates with `authenticate.admin(request)` (App Bridge session token, or redirect to OAuth) and uses `session.shop` as the store.

## 1. Inventory

| Endpoint | Method | Purpose | Called from | Handler | DB models | Authentication |
|---|---|---|---|---|---|---|
| `/` | GET | Landing page; `?shop=` redirects to `/app` | Browser outside Admin | `_index/route.jsx` loader | — | None (public) |
| `/auth/login` | GET, POST | Shop-domain login form | Landing page form | `auth.login/route.jsx` | Session (through the library) | None → Shopify OAuth |
| `/auth/*` | GET | OAuth and token-exchange redirects | Shopify, App Bridge | `auth.$.jsx` | Session | Shopify library |
| `/app` | GET | Dashboard data | Admin sidebar | `app._index.jsx` loader | ShopSettings, Shop, AuditRun, ResourceScan, ScannedResource, FixAction, AuditSchedule, AuditAlert, RumSample, RumDaily | Admin session |
| `/app/audits` | GET | Audits page data | Sidebar | `app.audits.jsx` loader | AuditRun | Admin session |
| `/app/audits` | POST | Queue an audit | `AuditForm` fetcher | `app.audits.jsx` action | Shop, AuditRun (+ Redis job) | Admin session |
| `/app/audits/:auditId` | GET | One report + previous comparable | Links | `app.audits_.$auditId.jsx` loader | AuditRun | Admin session; other shops' IDs → 404 |
| `/app/audit-status/:auditId` | GET | Status JSON for polling | `useAuditStatus` | `app.audit-status.$auditId.jsx` loader | AuditRun | Admin session; `Cache-Control: no-store`; 404 for unknown or foreign IDs |
| `/app/resources` | GET | Inventory (filters in query) | Sidebar, filter links | `app.resources.jsx` loader | ResourceScan, ScannedResource | Admin session |
| `/app/resources` | POST `intent=scan` | Server scan | "Scan now" | action → `runServerScan` | Shop, ShopSettings, StorefrontAccess, ResourceScan, ScannedResource | Admin session |
| `/app/resources` | POST `intent=import` | Store a pasted report | "Import" | action → `importBrowserReport` | Same, minus StorefrontAccess | Admin session |
| `/app/speed-booster` | GET | Engine status + prefetch evidence | Sidebar | `app.speed-booster.jsx` loader | ShopSettings, ResourceScan | Admin session |
| `/app/image-optimizer` | GET | Image analysis | Sidebar | `app.image-optimizer.jsx` loader | AuditRun, ResourceScan, ScannedResource (+ Admin API products) | Admin session |
| `/app/fix-center` | GET | Issues, actions, drafts | Sidebar | `app.fix-center.jsx` loader | AuditRun, ResourceScan, ScannedResource, FixAction (**writes** through `verifyScanFixActions`) | Admin session |
| `/app/fix-center` | POST `create`, `approve`, `reject`, `attempted`, `apply`, `rollback` | Fix lifecycle | Fix Center buttons | action | FixAction, ShopSettings, AuditRun | Admin session |
| `/app/monitoring` | GET | Alerts, schedules, RUM (`?device=`) | Sidebar | `app.monitoring.jsx` loader | AuditAlert, AuditSchedule, RumSample, RumDaily, ShopSettings | Admin session |
| `/app/monitoring` | POST `create-schedule`, `toggle-schedule`, `delete-schedule`, `dismiss-alert` | Schedules and alerts | Monitoring forms | action | AuditSchedule, AuditAlert | Admin session |
| `/app/settings` | GET | Settings + access status (first visit may publish the config) | Sidebar | `app.settings.jsx` loader | ShopSettings, Shop, StorefrontAccess | Admin session |
| `/app/settings` | POST `save`, `sync`, `savePassword`, `testPassword`, `removePassword` | Settings and password | Settings forms | action | ShopSettings, StorefrontAccess | Admin session |
| `/webhooks/app/uninstalled` | POST | Uninstall cleanup | Shopify | `webhooks.app.uninstalled.jsx` | Session, Shop, ShopSettings, StorefrontAccess | HMAC (`authenticate.webhook`) |
| `/webhooks/app/scopes_update` | POST | Store new scopes | Shopify | `webhooks.app.scopes_update.jsx` | Session | HMAC |
| `/webhooks/compliance` | POST | customers/data_request, customers/redact, shop/redact | Shopify | `webhooks.compliance.jsx` | Session, Shop (+cascade) | HMAC + payload `shop_domain` must equal the verified shop |
| `/proxy/rum` (public as `/apps/konvert/rum`) | POST | RUM beacon | Storefront `konvert-rum.js` | `proxy.rum.jsx` → `handleRumReport` | Shop, ShopSettings, RumSample | App Proxy signature; the shop comes from the signed query |
| `/proxy/rum` | GET | — | — | loader | — | Answers 405 |

## 2. Request and response details

### POST /app/audits

- **Body (form):** `pageType` (home|collection|product|cart|custom), `theme` ("live" or a numeric theme ID), `url` (custom only), `handle` (optional product or collection handle), `device` (mobile|desktop).
- **Validation:**
  - the page type must be known;
  - the theme must be in the shop's list;
  - a custom URL must be HTTPS on the store's own host;
  - handles are re-looked up through the Admin API;
  - `validatePublicUrl` (DNS and IP checks);
  - hourly limits;
  - one active audit per shop.
- **Response:** `{ auditId, status: "QUEUED" }`, or `{ auditId, status: "FAILED", errorMessage }` (queue down), or `{ error }`.

### GET /app/audit-status/:auditId

- **Response:** `{ audit: { id, status, attempts, createdAt, startedAt, completedAt, errorMessage, performanceScore, runCount, completedRuns } | null }`, status 200 or 404.

### POST /app/resources

- `intent=scan` → `{ ok: true, message }` or `{ ok: false, error }` (the error comes from the saved FAILED scan or the rate limit).
- `intent=import`, `report=<JSON text ≤ 1,000,000 chars>` → `{ ok, message }`, or 400 `{ ok: false, error }`.
- Unknown intent → 400.

### POST /app/settings

- `save`: `optimizationEnabled` ("true"/"false", required), `excludedScripts` (text), `lazyEmbedsEnabled`, `prefetchEnabled`, `rumEnabled` ("true"/"false"/absent), `rumSampleRate` (one of 1, 5, 10, 25, 50, 100). 400 `{ errors: { field: message } }` on invalid input.
- `sync`: no body.
- `savePassword`: `password` (1–100 chars, no control characters). `testPassword` and `removePassword`: no body.
- The password is never echoed back.

### POST /app/fix-center

- Fields: `intent`, `id` (action ID), `issueKey` (create), `themeId` (create, THEME_CODE: must be an unpublished theme of this shop).
- Response: `{ ok: true }`, `{ action }`, or `{ error }` (400 for an unknown issue or intent).

### POST /app/monitoring

- `create-schedule`: `frequency` (DAILY|WEEKLY), `hour` 0–23, `weekday` 0–6 (weekly), `device`, plus `pageType`, `url`, `handle` (resolved like Audits). Response: `{ schedule }` or `{ error }`.
- `toggle-schedule`: `id`, `enabled`. `delete-schedule` and `dismiss-alert`: `id`. 404 if the ID is not the shop's.

### POST /apps/konvert/rum

- **Body** (text/plain JSON, ≤ 1,024 bytes): `{ "v": 1, "page": "<type>", "device": "mobile|desktop", "metrics": { "LCP"?: n, "INP"?: n, "CLS"?: n, "FCP"?: n, "TTFB"?: n } }`.
- **Responses** (always empty): 204 accepted (saved or silently ignored), 400 bad signature or payload, 401, 405, 413, 429.

## 3. Outbound calls (the app as a client)

| Target | From | Auth | Purpose |
|---|---|---|---|
| Shopify Admin GraphQL | Web (loaders and actions), `afterAuth` | Offline access token | `shop.primaryDomain`, `onlineStore.passwordProtection`, `themes`, `products`/`collections` (picker and images), `productByIdentifier`/`collectionByIdentifier`, `shop.ianaTimezone`, `theme.files` (read), `currentAppInstallation`, `metafieldsSet` (the only mutation) |
| Google PSI v5 | Worker | `X-Goog-Api-Key` header | Lab audits |
| Google CrUX `records:queryRecord` | Worker | `X-Goog-Api-Key` header | Field data |
| The shop's storefront | Web (Resources, Settings test, Audits product fallback and reachability) | Storefront password cookie, if saved | HTML scan, login check |

## 4. Findings

| Check | Result |
|---|---|
| Unused endpoints | None. Every route has a caller. `runAudit` (in-process audit) is an unused **function**, kept for tests. |
| Duplicate endpoints | None. Product and collection lookup logic is shared, not duplicated. |
| Endpoints with no frontend caller | Webhooks and `/proxy/rum` (called by Shopify or the storefront, as intended). |
| Frontend calls with no route | None found. Fetchers post to their own page; the poller hits the existing status route. |
| Potentially insecure | No endpoint skips authentication. Notes: (1) the Fix Center **GET** writes (`verifyScanFixActions`); (2) the RUM endpoint is public by nature, so any shopper can post plausible fake values within the bounds and rate limit; (3) `/app/speed-booster` lacks the `headers` boundary export the other pages have. Details in [08-security-and-data-isolation.md](08-security-and-data-isolation.md). |
