# Konvert Speed Booster

A Shopify app that will audit store performance, diagnose problems, recommend fixes and
later apply safe optimizations.

**Current state: Phase 1 (speed audit MVP).** Merchants can audit a public storefront URL
with Google PageSpeed Insights and reopen saved reports. The other sections are still
placeholders.

## Prerequisites

- Node.js 20.19+ (below 22) or 22.12+
- MySQL 8.0
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli) (`npm install -g @shopify/cli`)
- A Shopify Partner account (or Dev Dashboard access) and a development store
- A Google Cloud account, for a PageSpeed Insights API key

## Environment variables

| Variable | Who sets it | Example placeholder |
| --- | --- | --- |
| `DATABASE_URL` | You, in `.env` | `mysql://DB_USER:DB_PASSWORD@localhost:3306/konvert_speed_booster` |
| `SHOPIFY_API_KEY` | Shopify CLI in development | `your-app-client-id` |
| `SHOPIFY_API_SECRET` | Shopify CLI in development | `your-app-client-secret` |
| `SHOPIFY_APP_URL` | Shopify CLI in development | `https://your-app.example.com` |
| `SCOPES` | Shopify CLI, from `shopify.app.toml` | empty for now |
| `PAGESPEED_API_KEY` | You, in `.env` | `your-pagespeed-api-key` |

In production you must set all of them yourself in the host's environment: `npm start`
does not read `.env` for you. `.env` is ignored by git; never commit it.

## Setup

### 1. Install dependencies

```shell
npm install
```

### 2. Create the local database

In a MySQL shell as an administrator (`mysql -u root -p`), using your own password:

```sql
CREATE DATABASE konvert_speed_booster CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'konvert'@'localhost' IDENTIFIED BY 'CHOOSE_A_PASSWORD';
GRANT ALL PRIVILEGES ON konvert_speed_booster.* TO 'konvert'@'localhost';
```

Then copy `.env.example` to `.env` and put those details in `DATABASE_URL`.

### 3. Run migrations

```shell
npm run setup
```

This generates the Prisma client and runs `prisma migrate deploy`, which only applies
migrations that have not run yet. It never resets data.

To change the schema later, edit `prisma/schema.prisma` and run
`npx prisma migrate dev --name describe_the_change`. `migrate dev` needs permission to
create a temporary "shadow" database, and it may offer to **reset** your database if the
history does not match. Read its prompt, and never run it against production.

### 4. Link the app to Shopify (first time only)

```shell
npm run config:link
```

Log in, then create a new app (or choose an existing one). This writes your app's
`client_id` into `shopify.app.toml`. The client ID is not a secret.

### 5. Start the development server

```shell
npm run dev
```

Choose your development store when asked. The CLI creates a tunnel, supplies the Shopify
variables, applies pending migrations and starts the app.

### 6. Install and open the app

Press `p` in the CLI to open the preview, then approve the install. Afterwards the app is
under **Apps** in the store's admin. Clicking the app name opens the Dashboard; the other
sections are listed beneath it.

## PageSpeed Insights

### How it works

1. You enter a URL and choose Mobile or Desktop on the Audits page.
2. The server validates the URL, then follows its redirects to check that each one is
   public, reachable and not the password page.
3. The attempt is saved as **Running**, and the server calls the PageSpeed Insights v5
   API once. This often takes 30-60 seconds; the request is abandoned after 80 seconds.
4. Scores, lab metrics and up to 10 failing performance diagnostics are saved, and the
   attempt becomes **Completed**, or **Failed** with a plain-language reason.
5. Saved reports are read from the database; Google is not called again.

The scores and metrics are Lighthouse **lab** results from a simulated test. Real-user
(Chrome UX Report) data is not read or shown.

### Get and configure the API key

Google gave a request without a key a daily quota of zero when tested, so a key is
required.

1. In the [Google Cloud console](https://console.cloud.google.com/), create or pick a project.
2. Under **APIs & Services > Library**, enable **PageSpeed Insights API**.
3. Under **APIs & Services > Credentials**, choose **Create credentials > API key**.
4. Restrict the key to the PageSpeed Insights API.
5. Add it to `.env` and restart the dev server:

```
PAGESPEED_API_KEY="your-pagespeed-api-key"
```

The key is only used on the server and is sent to Google in a request header.

### Try an audit

1. Run `npm run dev`, open the app and go to **Audits**.
2. Enter a public URL, pick a device and click **Run audit**.
3. The report opens when the run finishes. It also appears in **Audit history**.

A password-protected storefront cannot be audited, and development stores are normally
password-protected. The audit fails with a message saying so. Use a public site or a live
store.

### Limits

- One audit at a time per shop, and 20 attempts per shop per hour.
- An audit still Running after 5 minutes is marked Failed.

### Failure codes

Each failure has a code, a merchant-safe message and a `retryable` flag, defined in
`app/services/audit-error.server.js`. The server log shows only the audit ID, code and flag.
Neither the code nor the flag is saved to the database, and **nothing is retried yet**.

| Retryable | Cases |
| --- | --- |
| Yes | `TIMEOUT`, `RATE_LIMITED` (HTTP 429), temporary `NETWORK_ERROR`, `UPSTREAM_SERVER_ERROR` for 500/502/503/504, temporary `DATABASE_ERROR` |
| No | `INVALID_URL`, `UNSAFE_URL`, `PASSWORD_PAGE`, `PAGE_NOT_FOUND`, `TOO_MANY_REDIRECTS`, `PAGE_NOT_ANALYSABLE`, `CONFIGURATION_ERROR`, `UPSTREAM_REJECTED`, `INVALID_RESPONSE`, `INTERNAL_ERROR`, and other network, server or database errors |

### URL safety (SSRF)

Only `http`/`https` on the default ports is accepted, without credentials. Local names and
private, loopback, link-local and other reserved IP addresses are refused, after DNS
resolution and again on every redirect. The server's own connections are pinned to the
checked address.

What this cannot control: Google loads the page from its own network and may follow
redirects there that the server did not see. The final URL it reports is checked before
results are saved.

## Checks

```shell
npm run lint
npm test
npm run build
```

`npm test` needs no network or API key. The database tests (shop isolation and the audit
lifecycle) are **skipped** unless you give them a separate test database whose name
contains `test`. As a MySQL administrator:

```sql
CREATE DATABASE konvert_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON konvert_test.* TO 'konvert'@'localhost';
```

Then in PowerShell:

```powershell
$env:DATABASE_URL = "mysql://konvert:YOUR_PASSWORD@localhost:3306/konvert_test"
npx prisma migrate deploy
$env:TEST_DATABASE_URL = $env:DATABASE_URL
npm test
Remove-Item Env:DATABASE_URL, Env:TEST_DATABASE_URL
```

## What has been verified

**By automated or scripted tests** (locally, with mocked PageSpeed responses or a signed
test session): URL validation, response parsing, error handling, shop isolation,
migrating a MySQL 8.0 database that already had sessions, and the request flow over HTTP.

**Still to check by hand:**

- [ ] The app installs and opens in Shopify Admin (real OAuth).
- [ ] A real audit with your API key completes, and its numbers are close to
      [pagespeed.web.dev](https://pagespeed.web.dev/) for the same URL. The parser has only
      been tested against hand-written sample responses.
- [ ] A real audit of a heavy page finishes without a tunnel timeout.
- [ ] The loading state, history links and report look right on desktop and mobile.

## Project layout

| Path | Purpose |
| --- | --- |
| `app/shopify.server.js` | Shopify configuration: OAuth, session storage, `authenticate` |
| `app/db.server.js` | The shared Prisma (database) client |
| `app/routes/` | One file per URL; file names map to paths |
| `app/routes/app.jsx` | Layout for the embedded app: session check and sidebar navigation |
| `app/routes/app.*.jsx` | The section pages (`app._index.jsx` is the Dashboard) |
| `app/routes/auth.*` | Login and OAuth routes |
| `app/routes/webhooks.*` | Handlers for uninstall and scope-change events from Shopify |
| `app/routes/_index/` | Public landing page outside Shopify Admin |
| `app/navigation/sections.js` | Section names, paths and descriptions |
| `app/components/` | Reusable UI; `audits/` holds the form, history and report |
| `app/audits/format.js` | Display formatting for scores, metrics and dates |
| `app/services/run-audit.server.js` | The audit workflow and its limits |
| `app/services/url-safety.server.js` | URL validation and redirect checks |
| `app/services/pagespeed.server.js` | The PageSpeed Insights request |
| `app/services/psi-report.server.js` | Extracts the values we keep from the response |
| `app/services/audit-store.server.js` | Audit database queries, scoped by shop |
| `app/services/config.server.js` | Reads server-only settings |
| `tests/` | Automated tests |
| `prisma/` | Database schema and migrations |
| `shopify.app.toml` | App settings synced to Shopify: scopes and webhooks |

Files ending in `.server.js` run only on the server and are never sent to the browser.

## Database

| Table | Contents |
| --- | --- |
| `Session` | Shopify OAuth sessions, including access tokens. Protect the database and its backups. |
| `Shop` | One row per store that has started an audit |
| `AuditRun` | One row per audit attempt: URL, device, status, scores and report JSON |

Apply new migrations with `npm run setup`. Stop `npm run dev` first: on Windows it locks a
Prisma file and generation fails with `EPERM`.

## Current limitations

- Each audit is **one** PageSpeed run, so scores vary between runs. There is no median yet.
- The audit runs inside the web request. Closing the page does not stop it, but there is
  no queue, retry or live progress.
- No theme selection, theme scanning or fixes.
- Password-protected storefronts cannot be audited.
- History shows the latest 25 audits; there is no pagination or deletion.
- Audit data is **kept after uninstall**. Deleting it, and the privacy compliance webhooks
  (`customers/data_request`, `customers/redact`, `shop/redact`), are required before App
  Store submission.
- Google has said it plans to remove real-user data from this API; a later field-data
  feature should use the CrUX API.
- No Admin API scopes are requested.
- No background jobs, billing or monitoring.

## Next phase

Reliability and depth for audits, for example a three-run median and background processing.
