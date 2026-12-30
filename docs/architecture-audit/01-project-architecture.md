# 01 — Project architecture

Audit of the working tree at commit `780273d` plus uncommitted changes, 29 December 2026. This is a read-only audit: no application code was changed.

Labels used in all ten documents:

- **VERIFIED**: read in the source, and for the few flagged cases also run.
- **INFERRED**: follows from the code, but not observed running.
- **UNVERIFIED**: depends on something outside the repository (Shopify, Google, a deployment) that was not checked.
- **NOT IMPLEMENTED**, **IMPLEMENTED BUT NOT CONNECTED**, **MOCK DATA**: as defined in the audit request.

## 1. The application in one paragraph

Konvert Speed Booster is an embedded Shopify app. A merchant opens it inside Shopify Admin. It measures storefront speed with Google PageSpeed Insights (PSI) and the Chrome UX Report (CrUX), lists the files the storefront loads, suggests fixes, and can switch on two small storefront optimizations through a theme app embed. It has three running parts: a **web server** (React Router 7, which serves the admin pages and receives webhooks), a **background worker** (BullMQ on Redis, which runs audits and recurring jobs), and a **storefront script** (plain JavaScript loaded by the theme app embed on the merchant's shop). All of the app's own data lives in **MySQL** through **Prisma**.

## 2. Architecture diagram

```mermaid
flowchart TB
  subgraph Admin["Shopify Admin (merchant's browser)"]
    UI["React admin pages<br/>app/routes/app.*.jsx<br/>Polaris web components"]
  end

  subgraph Shop["Merchant's storefront (visitor's browser)"]
    Embed["Theme app embed<br/>speed-booster-embed.liquid"]
    Core["konvert-speed-booster.js<br/>(runtime core)"]
    Obs["konvert-speed-booster-observer.js<br/>(scanner + classifier)"]
    Rum["konvert-rum.js<br/>(web-vitals)"]
    Embed --> Core --> Obs --> Rum
  end

  subgraph Shopify["Shopify platform"]
    AdminAPI["Admin GraphQL API"]
    Metafield["App-data metafield<br/>konvert_speed_booster.storefront_config"]
    Proxy["App Proxy<br/>/apps/konvert/*"]
    Webhooks["Webhooks"]
  end

  subgraph Server["Konvert web server (React Router)"]
    Routes["Loaders and actions<br/>app/routes"]
    Services["Services<br/>app/services, app/fixes, app/images"]
    ProxyRoute["/proxy/rum"]
    WebhookRoutes["/webhooks/*"]
  end

  subgraph Worker["Konvert worker (npm run worker)"]
    Jobs["BullMQ worker<br/>app/jobs/worker.js"]
  end

  Redis[("Redis<br/>job queue + RUM rate limit")]
  MySQL[("MySQL<br/>13 app tables + Session")]
  Google["Google PSI + CrUX APIs"]
  Storefront["Storefront HTML<br/>(fetched by the server scan)"]

  UI -- "fetch: loaders/actions<br/>session token" --> Routes
  Routes --> Services
  Services -- Prisma --> MySQL
  Services -- "Admin API (offline token)" --> AdminAPI
  Services -- "metafieldsSet" --> Metafield
  Metafield -- "Liquid prints JSON" --> Embed
  Services -- "enqueue audit-run" --> Redis
  Redis --> Jobs
  Jobs -- Prisma --> MySQL
  Jobs --> Google
  Services -- "server scan (HTTP GET)" --> Storefront
  Rum -- "POST /apps/konvert/rum" --> Proxy --> ProxyRoute --> Services
  Webhooks --> WebhookRoutes --> Services
```

Differences from the example diagram in the audit request, all VERIFIED:

- **The storefront does not call the backend to fetch its configuration.** Settings travel the other way: the server writes them to a Shopify app-data metafield, and the Liquid embed prints that JSON into the page ([storefront-config.server.js:77](../../app/services/storefront-config.server.js#L77), [speed-booster-embed.liquid:22](../../extensions/speed-booster/blocks/speed-booster-embed.liquid#L22)).
- **The only storefront-to-backend traffic is real-user monitoring (RUM)**, through the App Proxy. Resource scans made in the browser are **not** sent anywhere.
- **Audits do not run in the web request.** They run on a separate worker process through Redis.

## 3. Folder structure

| Folder | What it contains | Why it exists | Used by | Talks to |
|---|---|---|---|---|
| `app/routes/` | One file per URL: 10 admin pages (`app.*.jsx`), auth, 3 webhook routes, the RUM proxy route, the landing page | React Router "flat routes" ([app/routes.js](../../app/routes.js)) | Browser (admin), Shopify (webhooks, App Proxy) | `app/services`, `app/fixes`, `app/images`, `db.server.js`, `shopify.server.js` |
| `app/services/` | Server business logic: audits, PSI, CrUX, URL safety, storefront scan, resource inventory, settings, config sync, storefront password, lifecycle, schedules, RUM | Keeps database and network logic out of routes; each function takes `db` as an argument so tests can pass a test database | Routes and the worker | MySQL (Prisma), Google, Shopify Admin API, storefront |
| `app/jobs/` | Redis/BullMQ producer (`queue.server.js`), worker process (`worker.js`), handlers, retry logic, recurring jobs | Runs slow or recurring work outside web requests | Web server (enqueue only), worker | Redis, services |
| `app/fixes/` | Fix Center rules, fix types, action lifecycle, theme-file reader | Fix Center feature | Fix Center and Dashboard routes, worker follow-up | MySQL, Admin API (read only) |
| `app/images/` | Image Optimizer analysis and the product-image query | Image Optimizer feature | Image Optimizer route | Admin API (read only) |
| `app/audits/` | Pure helpers: formatting, median, comparison, progress, page types, polling hook | Shared by server and browser | Audits, Dashboard, Fix Center pages | Nothing (pure) |
| `app/rum/` | RUM payload validation, request handler, rate limiter | RUM endpoint | `routes/proxy.rum.jsx` | Redis, MySQL |
| `app/schedules/` | Time-zone schedule maths, regression detection | Monitoring | `services/schedules.server.js` | Nothing (pure) |
| `app/prefetch/` | Native-prefetch evidence and status wording | Speed Booster page | Speed Booster route, storefront scanner | Nothing (pure) |
| `app/settings/`, `app/dashboard/`, `app/resources/`, `app/navigation/` | Status wording, embed-status hook, formatting, sidebar sections | Page helpers | Routes | Nothing (pure) |
| `app/components/` | React components for audit reports, gauges, comparisons | UI reuse | Audit and Dashboard pages | Nothing |
| `storefront/src/` | Source of the three storefront bundles: runtime core, observer, RUM; classification and rules shared with the server | Storefront runtime, and one shared classifier for both sides | Built by `scripts/build-storefront.mjs`; also imported by server code | Browser APIs only |
| `extensions/speed-booster/` | Theme app extension: the embed block and the **built** bundles in `assets/` | How Shopify puts the script on the storefront without editing theme files | Shopify (deployed with `shopify app deploy`) | The app-data metafield |
| `prisma/` | `schema.prisma` and 9 migrations | Database schema | Prisma client, `npm run setup` | MySQL |
| `tests/` | 43 `node --test` files; `*.db.test.js` need a test MySQL, `*.redis.test.js` need Redis | Automated checks | `npm test` | Test DB, test Redis |
| `tools/browser-lab/` | Chrome DevTools Protocol scripts for manual lab runs | Measuring storefront behaviour in a real browser | Developers, by hand | Local fixtures |
| `scripts/` | `build-storefront.mjs` (esbuild bundles and size limit), `jobs-check.mjs` (queue smoke test) | Build and operations | Developers | Redis |
| `docs/` | Phase 3/4 design notes, lab results, and this audit | Documentation | People | — |

## 4. Entry points

| Entry point | Started by | File |
|---|---|---|
| Web server, development | `npm run dev` → `shopify app dev` → `shopify.web.toml` runs `prisma migrate deploy` then `react-router dev` | [shopify.web.toml](../../shopify.web.toml) |
| Web server, production | `npm run start` (`react-router-serve ./build/server/index.js`); Docker runs `npm run setup && npm run start` | [package.json](../../package.json), [Dockerfile](../../Dockerfile) |
| Server-side rendering | Every full-page request | [app/entry.server.jsx](../../app/entry.server.jsx) |
| HTML shell | Every page | [app/root.jsx](../../app/root.jsx) |
| Embedded-app layout and authentication | Every `/app/*` request | [app/routes/app.jsx:23](../../app/routes/app.jsx#L23) |
| Background worker | `npm run worker` (a separate process) | [app/jobs/worker.js:87](../../app/jobs/worker.js#L87) |
| Storefront runtime | Visitor's browser, through the app embed | [storefront/src/runtime.js:124](../../storefront/src/runtime.js#L124) |
| Storefront bundle build | `npm run build:storefront` | [scripts/build-storefront.mjs](../../scripts/build-storefront.mjs) |

## 5. Routing structure

`flatRoutes()` turns file names into URLs. `app.jsx` is the layout for every `/app/*` page and authenticates each request. A trailing `_` (as in `app.audits_.$auditId.jsx`) makes a page that does not nest inside its parent's layout.

| URL | File | Kind |
|---|---|---|
| `/` | `_index/route.jsx` | Public landing page |
| `/auth/login` | `auth.login/route.jsx` | Login outside Admin |
| `/auth/*` | `auth.$.jsx` | OAuth and token-exchange redirects |
| `/app` | `app._index.jsx` | Dashboard |
| `/app/audits` | `app.audits.jsx` | Audits (loader + action) |
| `/app/audits/:auditId` | `app.audits_.$auditId.jsx` | One report |
| `/app/audit-status/:auditId` | `app.audit-status.$auditId.jsx` | JSON resource route for polling |
| `/app/resources` | `app.resources.jsx` | Resources |
| `/app/speed-booster` | `app.speed-booster.jsx` | Speed Booster (read only) |
| `/app/image-optimizer` | `app.image-optimizer.jsx` | Image Optimizer (read only) |
| `/app/fix-center` | `app.fix-center.jsx` | Fix Center |
| `/app/monitoring` | `app.monitoring.jsx` | Monitoring |
| `/app/settings` | `app.settings.jsx` | Settings |
| `/webhooks/app/uninstalled` | `webhooks.app.uninstalled.jsx` | Webhook |
| `/webhooks/app/scopes_update` | `webhooks.app.scopes_update.jsx` | Webhook |
| `/webhooks/compliance` | `webhooks.compliance.jsx` | 3 mandatory privacy webhooks |
| `/proxy/rum` | `proxy.rum.jsx` | App Proxy target for `/apps/konvert/rum` |

The full endpoint inventory is in [07-api-inventory.md](07-api-inventory.md).

## 6. Shopify-specific files

| File | Role |
|---|---|
| [shopify.app.konvert-speed-booster.toml](../../shopify.app.konvert-speed-booster.toml) | App config: client ID, scopes `read_themes,read_products,write_app_proxy`, webhooks (API 2026-07), App Proxy (`apps/konvert` → `/proxy`). `application_url` is a placeholder that `shopify app dev` replaces. |
| [app/shopify.server.js](../../app/shopify.server.js) | `shopifyApp(...)`: Prisma session storage, App Store distribution, `afterAuth` hook, `expiringOfflineAccessTokens: true` |
| [extensions/speed-booster/shopify.extension.toml](../../extensions/speed-booster/shopify.extension.toml) | Theme app extension `speed-booster` |
| [extensions/speed-booster/blocks/speed-booster-embed.liquid](../../extensions/speed-booster/blocks/speed-booster-embed.liquid) | The app embed, target `head` |
| [shopify.web.toml](../../shopify.web.toml) | How the CLI starts the web process |
| [.graphqlrc.js](../../.graphqlrc.js) | GraphQL codegen config (API version kept in step by `tests/api-version.test.js`) |

## 7. Scripts injected into the storefront

All three come from `storefront/src` and are built into `extensions/speed-booster/assets/`:

| Bundle | Size (built) | Loaded when | Source entry |
|---|---|---|---|
| `konvert-speed-booster.js` | 9,995 B (test limit 10,000 B) | On every page where the embed is switched on in the theme editor, with `defer` | `storefront/src/runtime.js` |
| `konvert-speed-booster-observer.js` | 24,568 B | Only when the config says `enabled: true`, after `load` and idle | `storefront/src/observer.js` |
| `konvert-rum.js` | 10,592 B | Only when RUM is on **and** optimizations are on, for the sampled share of page views | `storefront/src/rum.js` |

Sizes are from the last build in this working tree (recorded in the README); they were not re-measured for this audit.

## 8. Background jobs, queues and Redis

- **One queue**, `konvert-jobs` ([config.server.js:12](../../app/jobs/config.server.js#L12)).
- **Producer**: the web server only adds `audit-run` jobs ([queue.server.js:67](../../app/jobs/queue.server.js#L67)).
- **Consumer**: `npm run worker`, concurrency 2 ([worker.js:38](../../app/jobs/worker.js#L38)).
- **Recurring jobs**, registered by the worker on start ([schedulers.server.js:12](../../app/jobs/schedulers.server.js#L12)):
  - `schedule-tick` every 5 minutes
  - `rum-aggregate` every hour
  - `monitoring-cleanup` every day
- **Second Redis use**: the RUM endpoint's per-shop rate limit ([rate-limiter.server.js](../../app/rum/rate-limiter.server.js)), which falls back to in-process counting if Redis is down.
- **Local Redis**: `docker-compose.yml` runs `redis:7-alpine` bound to 127.0.0.1, with append-only persistence.

Details are in [06-audit-and-monitoring.md](06-audit-and-monitoring.md).

## 9. Configuration and environment variables

| Variable | Read in | Required? | Purpose |
|---|---|---|---|
| `DATABASE_URL` | `prisma/schema.prisma` | Yes | MySQL connection |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL`, `SCOPES` | `app/shopify.server.js` | Yes (CLI sets them in development) | Shopify auth |
| `SHOP_CUSTOM_DOMAIN` | `app/shopify.server.js` | No | Extra allowed shop domain |
| `PAGESPEED_API_KEY` | `app/services/config.server.js` | Yes for audits | PSI; read by the worker per job |
| `CRUX_API_KEY` | `config.server.js` | No (falls back to the PSI key) | CrUX field data |
| `STOREFRONT_CREDENTIALS_KEY` | `config.server.js` | No (without it, saving a storefront password is unavailable) | AES-256-GCM key for storefront passwords |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB` | `app/jobs/config.server.js` | Yes for audits | Queue and rate limit |
| `NODE_ENV` | `app/db.server.js` | — | Prisma client caching in development |
| `TEST_DATABASE_URL`, `TEST_REDIS_DB` | `tests/helpers` | Tests only | Without them the DB and Redis suites **skip silently** |

`.env.example` documents all of these. Small gap: its `SCOPES` example leaves out `write_app_proxy` ([.env.example:37](../../.env.example#L37)).

## 10. How the parts talk to each other (summary)

1. **Merchant ↔ app**: Shopify Admin loads the app in an iframe. Every page request carries an App Bridge session token. `authenticate.admin(request)` verifies it and returns `session.shop`, the **only** trusted source of the store's identity.
2. **App → Shopify**: the Admin GraphQL API with the shop's offline access token, used for:
   - themes, products and collections, the password flag, the time zone (read);
   - writing the storefront config metafield (write; needs no scope).
3. **Shopify → storefront**: the embed prints the metafield JSON and loads the core bundle.
4. **Storefront → app**: only RUM beacons, signed by the App Proxy.
5. **App → Google**: PSI and CrUX, from the worker only.
6. **App → storefront HTML**: the server-side resource scan, from the web request.
7. **Shopify → app**: webhooks for uninstall, scope changes and privacy.
