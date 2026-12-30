/**
 * @file The app's single Prisma database client (MySQL, via DATABASE_URL).
 *
 * Imported by shopify.server.js (session storage), by routes that read or
 * write app data, and passed into services as their `db` argument. Services
 * never import this module themselves, so tests can hand them a client that
 * points at a separate test database instead.
 *
 * The schema lives in prisma/schema.prisma; migrations in prisma/migrations.
 */
import { PrismaClient } from "@prisma/client";

// One shared client. In development, hot reloading re-runs this file, so the
// client is cached globally to avoid opening a new connection pool each time.
if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = new PrismaClient();
  }
}

const prisma = global.prismaGlobal ?? new PrismaClient();

export default prisma;
