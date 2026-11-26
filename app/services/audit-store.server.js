// All database access for audits. Every read takes the shop domain from the
// verified Shopify session, which is what keeps one store from seeing another's
// data. `db` is passed in so that tests can use their own database.

// A request cannot run this long, so an audit still "running" after it was
// interrupted (for example by a server restart).
const STALE_AFTER_MS = 5 * 60 * 1000;
const HISTORY_LIMIT = 25;

export async function findOrCreateShop(db, domain) {
  try {
    return await db.shop.upsert({
      where: { domain },
      update: {},
      create: { domain },
    });
  } catch (error) {
    // Two first-time requests can both try to create the row. The one that
    // loses (P2002, unique constraint) reads the row the other one created.
    if (error.code !== "P2002") throw error;
    return db.shop.findUniqueOrThrow({ where: { domain } });
  }
}

export async function failStaleAudits(db, shopDomain, now = new Date()) {
  await db.auditRun.updateMany({
    where: {
      shop: { domain: shopDomain },
      status: "RUNNING",
      createdAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) },
    },
    data: {
      status: "FAILED",
      runningLock: null,
      errorMessage: "The audit was interrupted before it finished.",
      completedAt: now,
    },
  });
}

export async function countAuditsSince(db, shopId, since) {
  return db.auditRun.count({ where: { shopId, createdAt: { gte: since } } });
}

// `runningLock` is unique, so the database itself refuses a second running
// audit for the same shop, even if two requests arrive at the same moment.
export async function createRunningAudit(db, { shopId, url, device }) {
  return db.auditRun.create({
    data: { shopId, requestedUrl: url, device, runningLock: shopId },
  });
}

export async function completeAudit(db, id, report) {
  const { scores, finalUrl, ...details } = report;

  await db.auditRun.update({
    where: { id },
    data: {
      status: "COMPLETED",
      runningLock: null,
      completedAt: new Date(),
      finalUrl: finalUrl?.slice(0, 2048) ?? null,
      performanceScore: scores.performance,
      accessibilityScore: scores.accessibility,
      bestPracticesScore: scores.bestPractices,
      seoScore: scores.seo,
      report: details,
    },
  });
}

export async function failAudit(db, id, errorMessage) {
  await db.auditRun.update({
    where: { id },
    data: {
      status: "FAILED",
      runningLock: null,
      completedAt: new Date(),
      errorMessage: errorMessage.slice(0, 500),
    },
  });
}

export async function listAudits(db, shopDomain) {
  await failStaleAudits(db, shopDomain);

  return db.auditRun.findMany({
    where: { shop: { domain: shopDomain } },
    orderBy: { createdAt: "desc" },
    take: HISTORY_LIMIT,
    // The report JSON is only needed on the report page.
    select: {
      id: true,
      requestedUrl: true,
      device: true,
      status: true,
      performanceScore: true,
      createdAt: true,
    },
  });
}

// Returns null both for unknown IDs and for another shop's audit, so a caller
// cannot find out which IDs exist.
export async function findAudit(db, shopDomain, id) {
  await failStaleAudits(db, shopDomain);

  return db.auditRun.findFirst({
    where: { id, shop: { domain: shopDomain } },
  });
}
