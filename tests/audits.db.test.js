/* eslint-env node */
// Shop isolation and the audit lifecycle against a real MySQL database.
// Skipped unless TEST_DATABASE_URL points at a database whose name contains
// "test" and already has the migrations applied. PageSpeed is mocked.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { AuditError } from "../app/services/audit-error.server.js";
import {
  findAudit,
  findOrCreateShop,
  listAudits,
} from "../app/services/audit-store.server.js";
import {
  MAX_AUDITS_PER_HOUR,
  runAudit,
} from "../app/services/run-audit.server.js";
import { fetchPageSpeed } from "../app/services/pagespeed.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const isTestDatabase = /\/[^/?]*test[^/?]*(\?|$)/i.test(databaseUrl ?? "");

const steps = (overrides = {}) => ({
  validatePublicUrl: async (url) => url,
  checkPageIsReachable: async (url) => url,
  fetchPageSpeed: async () => mockPsiResponse(),
  ...overrides,
});

describe("audits in the database", { skip: !isTestDatabase && "TEST_DATABASE_URL is not set" }, () => {
  let db;
  const domains = [];
  const newShop = () => {
    const domain = `${randomUUID()}.myshopify.com`;
    domains.push(domain);
    return domain;
  };
  const run = (shopDomain, extra = {}) =>
    runAudit({
      db,
      shopDomain,
      url: "https://shop.example.com/",
      device: "mobile",
      apiKey: "test-key",
      steps: steps(),
      ...extra,
    });

  before(() => {
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  });

  after(async () => {
    // Removes only the shops these tests created (audits cascade).
    await db.shop.deleteMany({ where: { domain: { in: domains } } });
    await db.$disconnect();
  });

  test("saves a completed audit with its report", async () => {
    const shop = newShop();
    const { auditId } = await run(shop);
    const audit = await findAudit(db, shop, auditId);

    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.device, "MOBILE");
    assert.equal(audit.performanceScore, 62);
    assert.equal(audit.seoScore, 0);
    assert.equal(audit.report.metrics.lcpMs, 3300);
    assert.equal(audit.report.diagnostics.length, 2);
    assert.equal(audit.runningLock, null);
    assert.ok(audit.completedAt);
  });

  test("another shop cannot read or list the audit", async () => {
    const owner = newShop();
    const stranger = newShop();
    const { auditId } = await run(owner);
    await findOrCreateShop(db, stranger);

    assert.equal(await findAudit(db, stranger, auditId), null);
    assert.deepEqual(await listAudits(db, stranger), []);
    assert.equal((await listAudits(db, owner)).length, 1);
  });

  test("records a failed attempt when the API key is missing", async () => {
    const shop = newShop();
    const { auditId } = await run(shop, {
      apiKey: undefined,
      steps: steps({ fetchPageSpeed }),
    });
    const audit = await findAudit(db, shop, auditId);

    assert.equal(audit.status, "FAILED");
    assert.match(audit.errorMessage, /API key is not configured/);
    assert.equal(audit.performanceScore, null);
    assert.equal(audit.report, null);
  });

  test("hides the details of unexpected errors", async () => {
    const shop = newShop();
    const { auditId } = await run(shop, {
      steps: steps({
        fetchPageSpeed: async () => {
          throw new Error("password=hunter2");
        },
      }),
    });
    const audit = await findAudit(db, shop, auditId);

    assert.equal(audit.status, "FAILED");
    assert.equal(audit.errorMessage.includes("hunter2"), false);
  });

  test("an invalid URL is refused without creating a record", async () => {
    const shop = newShop();
    const result = await run(shop, {
      steps: steps({
        validatePublicUrl: async () => {
          throw new AuditError("Bad URL");
        },
      }),
    });

    assert.deepEqual(result, { error: "Bad URL" });
    assert.deepEqual(await listAudits(db, shop), []);
  });

  test("fails an audit that ends on the password page", async () => {
    const shop = newShop();
    const response = mockPsiResponse();
    response.lighthouseResult.finalDisplayedUrl = "https://shop.example.com/password";
    const { auditId } = await run(shop, {
      steps: steps({ fetchPageSpeed: async () => response }),
    });

    assert.match((await findAudit(db, shop, auditId)).errorMessage, /password page/);
  });

  test("allows only one running audit per shop", async () => {
    const shop = newShop();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const slow = steps({
      fetchPageSpeed: async () => {
        await gate;
        return mockPsiResponse();
      },
    });

    // Both start together; the database lock must let only one through.
    const attempts = [run(shop, { steps: slow }), run(shop, { steps: slow })];
    const refused = await Promise.race(attempts);
    assert.match(refused.error, /already running/);
    release();

    const results = await Promise.all(attempts);
    assert.equal(results.filter((result) => result.auditId).length, 1);
    assert.ok((await run(shop)).auditId, "a new audit is allowed afterwards");
  });

  test("marks an interrupted audit as failed and frees the lock", async () => {
    const domain = newShop();
    const shop = await findOrCreateShop(db, domain);
    await db.auditRun.create({
      data: {
        shopId: shop.id,
        requestedUrl: "https://shop.example.com/",
        device: "MOBILE",
        runningLock: shop.id,
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    });

    const [audit] = await listAudits(db, domain);
    assert.equal(audit.status, "FAILED");
    assert.ok((await run(domain)).auditId);
  });

  test("limits the number of audits per hour", async () => {
    const domain = newShop();
    const shop = await findOrCreateShop(db, domain);
    await db.auditRun.createMany({
      data: Array.from({ length: MAX_AUDITS_PER_HOUR }, () => ({
        shopId: shop.id,
        requestedUrl: "https://shop.example.com/",
        device: "MOBILE",
        status: "COMPLETED",
      })),
    });

    assert.match((await run(domain)).error, /an hour/);
  });
});
