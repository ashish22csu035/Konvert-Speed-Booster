/* eslint-env node */
// Shared setup for tests that need a real MySQL database. They run only when
// TEST_DATABASE_URL points at a database whose name contains "test" and that
// already has the migrations applied; otherwise they are skipped, so a test
// run can never touch the development or production database.
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.TEST_DATABASE_URL;

export const isTestDatabase = /\/[^/?]*test[^/?]*(\?|$)/i.test(databaseUrl ?? "");
export const skipReason = !isTestDatabase && "TEST_DATABASE_URL is not set";

/**
 * A Prisma client for the test database plus a generator of unique shop
 * domains. `cleanup()` deletes only the shops and sessions it created.
 */
export function createTestDatabase() {
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const domains = [];

  return {
    db,
    newShopDomain() {
      const domain = `${randomUUID()}.myshopify.com`;
      domains.push(domain);
      return domain;
    },
    async cleanup() {
      await db.session.deleteMany({ where: { shop: { in: domains } } });
      await db.shop.deleteMany({ where: { domain: { in: domains } } });
      await db.$disconnect();
    },
  };
}

/** A minimal offline session row, as PrismaSessionStorage would store it. */
export function sessionFor(domain) {
  return {
    id: `offline_${domain}`,
    shop: domain,
    state: "test",
    isOnline: false,
    accessToken: "test-token-not-real",
  };
}

// An Admin API client that answers like Shopify for the two sync requests.
export function fakeAdmin(calls) {
  return {
    async graphql(query, options) {
      calls.push({ query, options });
      const data = query.includes("currentAppInstallation")
        ? { currentAppInstallation: { id: "gid://shopify/AppInstallation/1" } }
        : { metafieldsSet: { metafields: [{ id: "gid://shopify/Metafield/1" }], userErrors: [] } };
      return new Response(JSON.stringify({ data }));
    },
  };
}
