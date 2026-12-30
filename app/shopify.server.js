/**
 * @file Shopify integration setup: authentication, sessions and webhooks.
 *
 * Every route that talks to Shopify uses the helpers exported here rather than
 * configuring the library itself:
 * - `authenticate.admin(request)` in every /app/* loader and action. It checks
 *   the App Bridge session token, obtains an offline access token through token
 *   exchange when the shop has no session yet, and returns `{ session, admin }`.
 *   `session.shop` is the only trusted source of the current store's domain.
 * - `authenticate.webhook(request)` in webhook routes. It verifies the HMAC
 *   signature and rejects forged requests.
 * - `login` for the login page outside Shopify Admin (routes/auth.login).
 * - `addDocumentResponseHeaders` in entry.server.jsx, which adds the headers
 *   Shopify needs, such as the policy that lets Admin show the app in a frame.
 *
 * The `afterAuth` hook runs when authentication creates a new offline session
 * (install and reinstall). It records the install and restores the storefront
 * settings copy through services/shop-lifecycle.server.js, and never blocks
 * the merchant from opening the app if that bookkeeping fails.
 *
 * Sessions, including access tokens, are stored in the `Session` table through
 * PrismaSessionStorage (see db.server.js).
 *
 * Environment: SHOPIFY_API_KEY, SHOPIFY_API_SECRET, SHOPIFY_APP_URL and SCOPES
 * are supplied by `shopify app dev` in development and must be set by hand in
 * production. SHOP_CUSTOM_DOMAIN is optional.
 *
 * `unauthenticated`, `registerWebhooks`, `sessionStorage` and `apiVersion` are
 * not used yet. They are kept as part of the template's public surface for
 * background jobs and later features.
 */
import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { handleShopAuthenticated } from "./services/shop-lifecycle.server";

// The Admin API version for every request this app makes. Keep it equal to
// `[webhooks] api_version` in shopify.app.konvert-speed-booster.toml and to the
// version in .graphqlrc.js; tests/api-version.test.js checks this. Use a stable
// version that Shopify still supports (each is supported for about 12 months,
// see https://shopify.dev/docs/api/usage/versioning) and that the installed
// @shopify/shopify-app-react-router package knows.
const API_VERSION = ApiVersion.July26;

// Single configuration point for Shopify: OAuth, session storage and webhooks.
// Routes import `authenticate` from here instead of setting up their own.
const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: API_VERSION,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  hooks: {
    afterAuth: async ({ session, admin }) => {
      await handleShopAuthenticated({
        db: prisma,
        admin,
        shopDomain: session.shop,
      });
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = API_VERSION;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
