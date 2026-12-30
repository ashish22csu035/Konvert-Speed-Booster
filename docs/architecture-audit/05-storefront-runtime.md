# 05 — Storefront runtime

Everything that runs in a **shopper's** browser on the merchant's store. Source in `storefront/src/`, built into `extensions/speed-booster/assets/` by `npm run build:storefront`.

## 1. The definitive answer

> **Does enabling the Theme App Embed alone collect and save all resources, or is a separate scan/report trigger required?**

**A separate trigger is required. Enabling the embed saves nothing to the database.** (VERIFIED by tracing the code.)

The proof, step by step:

1. With the embed on, the runtime core starts ([runtime.js:124](../../storefront/src/runtime.js#L124)). If optimizations are **off** (the default), it stops at once ([runtime.js:134](../../storefront/src/runtime.js#L134)). It does not even observe.
2. With optimizations **on**, it loads the observer after `load` and idle, and calls `observer.observe(...)` ([runtime.js:192-207](../../storefront/src/runtime.js#L192-L207)).
3. `observePage` scans and classifies the page and **returns the result into browser memory** ([observer.js:38-46](../../storefront/src/observer.js#L38-L46)). The file header says so: "Read-only: it changes nothing on the page and sends nothing anywhere."
4. There is no `fetch`, `sendBeacon` or `XMLHttpRequest` in `scanner.js`, `observer.js`, `classify.js` or `rules.js`. The **only** network send in all of `storefront/src` is RUM's, in `rum.js`.
5. The result leaves the browser only when someone runs this in the storefront's developer console:

   ```js
   copy(await KonvertSpeedBooster.whenObserved() && KonvertSpeedBooster.getReport())
   ```

   and pastes the JSON into **Resources → Import a browser report** ([app.resources.jsx:322](../../app/routes/app.resources.jsx#L322)).

So the database gets resources in only two ways:

- **"Scan now" on the Resources page:** a server-side HTML fetch. It needs no embed at all.
- **A pasted browser report:** a manual copy from the storefront.

A PSI audit is **not** needed for either. PSI audits are a separate feature, saved in AuditRun.

If the embed is on but no scan or import happens: the Resources page shows "no scan yet", and each visitor's browser still downloads the observer and scans the page (when optimizations are on) with no use for the result. See M-6 in [09-bugs-and-gaps.md](09-bugs-and-gaps.md).

## 2. How the script gets onto the page

```mermaid
sequenceDiagram
  participant M as Merchant (Settings)
  participant S as Konvert server
  participant API as Shopify Admin API
  participant TE as Theme editor
  participant L as Liquid (embed)
  participant B as Shopper's browser

  M->>S: Save settings (POST /app/settings intent=save)
  S->>S: saveShopSettings (configVersion +1)
  S->>API: currentAppInstallation { id }
  S->>API: metafieldsSet(konvert_speed_booster.storefront_config, JSON)
  S->>S: recordSyncResult (syncedVersion = configVersion)
  M->>TE: Switch on "Konvert Speed Booster" under App embeds
  B->>L: Request any storefront page
  L-->>B: <script type="application/json" id="konvert-speed-booster-config">{...}</script><br/><script src=".../konvert-speed-booster.js" defer data-observer-src data-rum-src data-page-type>
  B->>B: runtime core runs after HTML parsing (defer)
```

Key facts (VERIFIED):

- **Configuration is not fetched from Konvert.** It is printed into the HTML from an app-data metafield ([speed-booster-embed.liquid:22](../../extensions/speed-booster/blocks/speed-booster-embed.liquid#L22)). A storefront page view never contacts the Konvert server, except the RUM beacon.
- **Missing metafield:** Liquid prints `null`, and the runtime stays inactive (`config-missing`).
- **Settings take effect** on the next page view after the metafield write, subject to Shopify's own page caching (UNVERIFIED how long that lasts).
- **Versions:**
  - `CONFIG_SCHEMA = 3`; the runtime accepts 1, 2 and 3 ([config.js:17-23](../../storefront/src/config.js#L17-L23));
  - `configVersion` (from settings) is exposed as `KonvertSpeedBooster.configVersion`;
  - `RUNTIME_VERSION = "0.3.0"` ([runtime.js:44](../../storefront/src/runtime.js#L44)) is included in browser reports.
- **Bundle versions:** Shopify serves the asset files deployed with the extension. A change to `storefront/src` reaches stores only after `npm run build:storefront` **and** `shopify app deploy`.

## 3. Runtime initialisation, in order

[storefront/src/runtime.js](../../storefront/src/runtime.js):

| Step | What happens | Line |
|---|---|---|
| 1 | Already started (`window.KonvertSpeedBooster` exists) → stop | 125 |
| 2 | `readConfig`: missing, invalid, unsupported schema or `enabled:false` → publish an inactive status object and stop | 127-134 |
| 3 | `?konvert=off` in the address → inactive for this page view (kill switch per page) | 135 |
| 4 | Start the Resource Timing collector (PerformanceObserver, `buffered: true`) | 167 |
| 5 | Lazy embeds, at once, if `features.lazyEmbeds` | 172-178 |
| 6 | After `load` + idle (`requestIdleCallback`, 3 s timeout): prefetch, if `features.prefetch` | 180-189 |
| 7 | Load the observer bundle (same host and protocol as the core only; 15 s timeout) | 192 |
| 8 | `observer.observe(...)`, which also starts the RUM loader | 200-206 |
| 9 | Publish frozen `window.KonvertSpeedBooster`: `status`, `reason`, `features`, `whenObserved()`, `getInventory()`, `getReport()`, `getActions()`, `rollback()` | 219-257 |

**Feature flags:** only an explicit `true` turns a feature on; unknown flags are ignored ([config.js:56-59](../../storefront/src/config.js#L56-L59)).

**Errors:** every step is wrapped. A failure sets `status: "error"`, restores held embeds, removes Konvert's prefetch rules, and leaves the page working ([runtime.js:159-164](../../storefront/src/runtime.js#L159-L164)).

**Embed disabled:** Liquid renders nothing. No Konvert script, no RUM, no prefetch. Admin features (audits, server scans) are unaffected.

**Script fails to load:** it is `defer`red, so the page is not blocked. Nothing else happens; there is no fallback and no error report.

**Overhead:**

- The core is under 10 KB and does little until `load`.
- The observer (≈ 24.5 KB) and a full DOM scan run **after** load and idle, on **every page view** while optimizations are on.
- RUM (≈ 10.6 KB) runs only for the sampled share.
- No overhead was measured on a real store (NOT MEASURED).

## 4. Status of each storefront feature in seven states

| Feature | Code exists | Initialised | Enabled by | Executes | Sends data | Backend receives | DB persists |
|---|---|---|---|---|---|---|---|
| Config reading | Yes | Every page with the embed | — | Yes | No | — | — |
| Resource timing collection | Yes | When `enabled:true` | master switch | Yes | No | — | — |
| Resource scan (observer) | Yes | After load + idle | master switch | Yes | **No** | Only via manual paste | Only via manual paste |
| Lazy video embeds | Yes | At once | `lazyEmbeds` + master | Yes, on eligible iframes | No | — | — |
| Prefetch | Yes | After load + idle | `prefetch` + master | Runs the checks; **in production always skips** (`native-prefetch-assumed` or `page-has-speculation-rules`) | No | — | — |
| RUM | Yes | Inside `observe` | `rum.enabled` + master + sample | Yes, for sampled views | Yes, on page hide | Yes (`/proxy/rum`) | Yes (RumSample), if shop INSTALLED and both switches on |

## 5. Browser resource collection

Files: [timing.js](../../storefront/src/timing.js), [scanner.js](../../storefront/src/scanner.js), [resources.js](../../storefront/src/resources.js), [urls.js](../../storefront/src/urls.js).

| Question | Answer |
|---|---|
| When does collection start? | The timing collector starts as soon as the deferred core runs (after HTML parsing). The DOM scan runs once, after `load` + idle. |
| Previously loaded resources? | Yes: `PerformanceObserver.observe({ type: "resource", buffered: true })` returns entries from before it started ([timing.js:35](../../storefront/src/timing.js#L35)). Without PerformanceObserver it falls back to `performance.getEntriesByType("resource")`. |
| Resources after the scan? | Timing entries keep arriving in the collector, but the DOM scan and its merge happen **once**. Files loaded after that moment are not in the report. |
| Dynamically injected scripts? | Yes if they were in the DOM or Resource Timing before the scan ran; otherwise no. |
| Third-party apps' resources? | Yes: everything in the DOM or Resource Timing, classified by host (vendors table). |
| Every page or selected pages? | Every page view where the runtime is enabled. The report covers only the page it was copied from. |
| Maximum count? | 400 resources per scan (`MAX_RESOURCES`), 600 timing entries ([resources.js:19](../../storefront/src/resources.js#L19), [timing.js:8](../../storefront/src/timing.js#L8)). Extra ones are counted in `summary.droppedResources`. |
| Cross-origin limits | Without `Timing-Allow-Origin`, sizes are 0 in the browser. The scanner stores `null` ("unavailable"), never 0 ([scanner.js header](../../storefront/src/scanner.js)). |
| Resource loaded before the observer? | Covered by `buffered: true`, but the browser's default buffer holds 250 entries. Entries beyond that, from before the collector started, may be missing. Konvert deliberately does not resize the page's buffer. |
| Navigation before submission? | Nothing is submitted, so nothing is lost; the scan simply disappears with the page. |
| What is recorded? | URL without query string, host, kind, loading mode, size, duration, initiator, format, image natural and displayed sizes, `inViewport`, `hasDimensions`, `responsive`, occurrences. Never form values, cookies or text content (only inline script and style lengths). |

## 6. Browser report path (manual)

| Step | File and function | What happens |
|---|---|---|
| Collection | `timing.js` `createTimingCollector`; `scanner.js` `scanDocument` | Timing entries + DOM |
| Filtering | `resources.js` `createResourceSet` | Normalise URLs, drop query strings, dedupe, cap at 400 |
| Classification (browser) | `classify.js` `classifyResource`, `rules.js` `evaluateResource` | For `getInventory()` only |
| Report generation | `observer.js` `toReport` ([observer.js:80](../../storefront/src/observer.js#L80)) | JSON: `format`, `formatVersion`, `runtimeVersion`, `page`, `summary`, resources **without** classification |
| "HTTP request" | None. The merchant copies and pastes. | — |
| Backend endpoint | `POST /app/resources` with `intent=import`, `report=<text>` | Admin session required |
| Authentication | `authenticate.admin`; the store is `session.shop`. The report's own `page.host` is **not** used to choose the store. | — |
| Validation | `validateBrowserReport` ([resource-inventory.server.js:207](../../app/services/resource-inventory.server.js#L207)): at most 1,000,000 characters, JSON, matching format and version, valid page, at most 400 resources, each URL normalised again, each field type- and range-checked, unknown fields dropped | Invalid → 400 with a merchant message; **nothing saved** |
| Server reclassification | `toResourceRows` with the shop's exclusions and features | Labels in the report are ignored, so a report cannot mark anything as safe |
| Persistence | `saveScan` (transaction), then prune to 5 | — |
| UI | Resources loader | — |

Duplicate reports: each import is a new scan, subject to the 30-second limit. There is no retry and no partial save: the transaction saves all rows or none.

## 7. Prefetch in the browser

See [02-feature-audit.md §4](02-feature-audit.md). The five stages:

| Stage | Today in production |
|---|---|
| Enabled in settings | Possible (`prefetchEnabled`) |
| Initialised in the runtime | Yes, after load + idle, if master and feature are on |
| Conditions satisfied | **No.** Either Shopify's `{}` tag is present (`page-has-speculation-rules`), or there is no permission (`native-prefetch-assumed`) |
| Rules inserted | No |
| Browser prefetches | Only through **Shopify's** header rules (moderate eagerness), which Konvert never touches |

## 8. Lazy embeds

[lazy-embeds.js](../../storefront/src/lazy-embeds.js): eligible iframes are replaced by a copy without `src`, and the original `src` is restored when the frame comes within 400 px of the viewport (`IntersectionObserver`). All attributes are kept, so there is no layout shift. `rollback()` restores everything at once.

## 9. RUM in the browser

[rum-loader.js](../../storefront/src/rum-loader.js) and [rum.js](../../storefront/src/rum.js):

- **Loader** (inside the observer bundle):
  - `rum.enabled === true` and `0 < sampleRate ≤ 100`;
  - not already loaded;
  - no Save-Data;
  - `Math.random()*100 < sampleRate`;
  - the RUM script URL must be on the core's own host and protocol.
- **RUM bundle:**
  - `web-vitals` `onLCP/onINP/onCLS/onFCP/onTTFB`;
  - page type from `data-page-type` (Liquid `template.name`, mapped to 9 types);
  - device: "mobile" below 750 px wide.
- **Send:**
  - on `visibilitychange` to hidden, and on `pagehide`;
  - each metric at most once per page view;
  - `navigator.sendBeacon('/apps/konvert/rum', text/plain JSON)`, or `fetch` with `keepalive`;
  - body: `{ v: 1, page, device, metrics: { LCP: 2345.6, ... } }`;
  - failures are ignored.

Server side: [06-audit-and-monitoring.md](06-audit-and-monitoring.md).
