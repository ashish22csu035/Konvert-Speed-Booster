/**
 * @file Fix Center actions (FixAction table): create, approve, reject,
 * apply, mark attempted, roll back and verify. Types and statuses are
 * described in fix-types.js.
 *
 * Every function that takes a shop domain scopes its reads and writes to
 * it, and every status change is a conditional update on the expected
 * current status, so two clicks (or two tabs) cannot apply a fix twice.
 * The issue an action is for is always taken from the shop's own saved
 * audit or scan (the route rebuilds the issue list), never from the browser.
 *
 * Side effects are passed in (`deps`) so tests can run without Shopify:
 * RUNTIME uses saveSetting; THEME_CODE uses propose (theme-fix.server.js),
 * which only reads theme files. Only RUNTIME actions are applied or rolled
 * back by Konvert; THEME_CODE and MANUAL changes are made by the merchant.
 *
 * Every status change is also appended to `history` ([{ status, at, note }]).
 */
import { auditPath } from "../audits/before-after.js";
import { isReliableAudit } from "../audits/storefront-check.js";
import { auditIssues, canEvaluate, scanIssues } from "./rules.js";
import { FINISHED_STATUSES, FIX_TYPES, fixTypeFor } from "./fix-types.js";

const PENDING_VERIFICATION = ["APPLIED", "VERIFICATION_PENDING"];

const shopWhere = (shopDomain, id) => ({ id, shop: { domain: shopDomain } });

const HISTORY_LIMIT = 50;

// Appends a status change to the action's history. Runs after the
// conditional status update succeeded, so only one caller appends a given
// change; history is a record for the merchant, never used for decisions.
async function appendHistory(db, id, status, note = null, at = new Date()) {
  const current = await db.fixAction.findUnique({ where: { id }, select: { history: true } });
  const history = Array.isArray(current?.history) ? current.history : [];
  const entry = note ? { status, at: at.toISOString(), note: note.slice(0, 300) } : { status, at: at.toISOString() };
  await db.fixAction.update({ where: { id }, data: { history: [...history, entry].slice(-HISTORY_LIMIT) } });
}

// Moves an action from one of `from` to the new data; false if it was not
// in one of those statuses (or not the shop's).
async function transition(db, shopDomain, id, from, data, note = null) {
  const result = await db.fixAction.updateMany({
    where: { ...shopWhere(shopDomain, id), status: { in: from } },
    data,
  });
  if (result.count !== 1) return false;
  await appendHistory(db, id, data.status, note ?? data.error ?? null);
  return true;
}

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @returns {Promise<object[]>} Newest first, without the file backup.
 */
export async function listFixActions(db, shopDomain) {
  return db.fixAction.findMany({
    where: { shop: { domain: shopDomain } },
    orderBy: { createdAt: "desc" },
    take: 100,
    omit: { backupContent: true, backupChecksum: true },
  });
}

/**
 * Creates an action for an issue that the shop's saved data currently shows.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {object} options
 * @param {object} options.issue From buildFixList on the shop's own data.
 * @param {{ id: string } | null} options.audit The audit the issue came from.
 * @param {{ lazyEmbedsEnabled?: boolean, optimizationEnabled?: boolean }} [options.settings]
 *   Current settings, for RUNTIME proposals.
 * @param {string | null} [options.themeId] Unpublished theme for THEME_CODE.
 * @param {object} [deps] `propose({ themeId, snippet })` for THEME_CODE:
 *   reads the theme's files and locates the line (theme-fix.server.js).
 * @returns {Promise<{ action: object } | { error: string }>}
 */
export async function createFixAction(db, shopDomain, { issue, audit = null, settings = {}, themeId = null }, deps = {}) {
  const shop = await db.shop.findUnique({ where: { domain: shopDomain }, select: { id: true } });
  if (!shop) return { error: "Your store was not found. Reload the page." };
  const open = await db.fixAction.findFirst({
    where: { shopId: shop.id, issueKey: issue.id, status: { notIn: FINISHED_STATUSES } },
  });
  if (open) return { error: "This issue already has an action in progress." };

  const { type, runtime } = fixTypeFor(issue.id);
  const created = (status) => [{ status, at: new Date().toISOString() }];
  const base = { shopId: shop.id, issueKey: issue.id, fixType: type, title: issue.title.slice(0, 255), auditId: issue.source === "audit" ? audit?.id ?? null : null };

  if (type === FIX_TYPES.RUNTIME) {
    const action = await db.fixAction.create({
      data: {
        ...base,
        status: "AWAITING_APPROVAL",
        history: created("AWAITING_APPROVAL"),
        proposal: {
          setting: runtime.setting,
          label: runtime.label,
          from: settings[runtime.setting] === true,
          to: runtime.to,
          note: settings.optimizationEnabled
            ? "The setting is published to your storefront when applied. It can be rolled back."
            : "Storefront optimizations are off, so this setting will have no effect until you turn them on in Settings.",
        },
      },
    });
    return { action };
  }

  if (type === FIX_TYPES.THEME_CODE) {
    if (!themeId) return { error: "Choose an unpublished theme for the proposed change." };
    const snippet = issue.evidence?.find((item) => /^<img\b/i.test(item.value ?? item.label ?? ""));
    const html = snippet ? snippet.value ?? snippet.label : (issue.evidence ?? []).map((item) => item.value ?? "").find((value) => value.includes("<"));
    if (!html) return { error: "The audit did not report the image's HTML, so the code cannot be located." };
    const proposed = await deps.propose({ themeId, snippet: html });
    if (proposed.error) return { error: proposed.error };
    // A recommendation for the merchant to apply: no approval step (Konvert
    // does not apply it) and no file backup (Konvert does not change files;
    // Shopify keeps the theme file's own version history).
    const action = await db.fixAction.create({
      data: {
        ...base,
        status: "AVAILABLE",
        history: created("AVAILABLE"),
        themeId,
        fileKey: proposed.proposal.filename.slice(0, 255),
        proposal: proposed.proposal,
      },
      omit: { backupContent: true, backupChecksum: true },
    });
    return { action };
  }

  const action = await db.fixAction.create({
    data: { ...base, status: "AVAILABLE", history: created("AVAILABLE"), proposal: { steps: issue.fix, verification: issue.verification } },
  });
  return { action };
}

/** AWAITING_APPROVAL → APPROVED. @returns {Promise<boolean>} */
export function approveFixAction(db, shopDomain, id, now = new Date()) {
  return transition(db, shopDomain, id, ["AWAITING_APPROVAL"], { status: "APPROVED", approvedAt: now, error: null });
}

/** AWAITING_APPROVAL or APPROVED → REJECTED. @returns {Promise<boolean>} */
export function rejectFixAction(db, shopDomain, id) {
  return transition(db, shopDomain, id, ["AWAITING_APPROVAL", "APPROVED", "AVAILABLE"], { status: "REJECTED" });
}

/**
 * The merchant made the change themselves (MANUAL or THEME_CODE):
 * VERIFICATION_PENDING until a later audit decides. Also the retry after a
 * failed verification (FAILED → VERIFICATION_PENDING): appliedAt moves to
 * now, so only audits after the new attempt count.
 *
 * @returns {Promise<boolean>}
 */
export async function markFixAttempted(db, shopDomain, id, now = new Date()) {
  const action = await db.fixAction.findFirst({ where: shopWhere(shopDomain, id), select: { fixType: true, status: true } });
  if (!action || action.fixType === FIX_TYPES.RUNTIME) return false;
  return transition(
    db,
    shopDomain,
    id,
    ["AVAILABLE", "AWAITING_APPROVAL", "APPROVED", "FAILED"],
    { status: "VERIFICATION_PENDING", appliedAt: now, verifiedAt: null, verificationAuditId: null, error: null },
    action.status === "FAILED" ? "Marked as tried again after a failed verification." : "Marked as made by the merchant.",
  );
}

/**
 * Applies an APPROVED RUNTIME action: saves the Konvert setting and
 * publishes it. The only kind of fix Konvert applies itself.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {string} id
 * @param {{ saveSetting: Function }} deps
 *   saveSetting({ setting, value }) → { ok } | { error }.
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export async function applyFixAction(db, shopDomain, id, deps, now = new Date()) {
  const action = await db.fixAction.findFirst({ where: shopWhere(shopDomain, id) });
  if (!action) return { error: "That action was not found." };
  if (action.fixType === FIX_TYPES.MANUAL) return { error: "This fix is done by you; mark it as made instead." };
  if (action.fixType !== FIX_TYPES.RUNTIME) return { error: "Konvert does not change theme code. Make this change yourself, then mark it as made." };
  if (!(await transition(db, shopDomain, id, ["APPROVED"], { status: "APPLYING", error: null }))) {
    return { error: "Only an approved action can be applied." };
  }

  let outcome;
  try {
    outcome = await deps.saveSetting({ setting: action.proposal.setting, value: action.proposal.to });
  } catch (error) {
    console.error(`Fix ${id} failed while applying: type=${error?.name ?? "Error"}`);
    await transition(db, shopDomain, id, ["APPLYING"], { status: "FAILED", error: "Applying the change failed. Check the theme or settings before trying again." });
    return { error: "Applying the change failed." };
  }

  if (outcome?.error) {
    // Refused before anything changed: back to APPROVED with the reason.
    await transition(db, shopDomain, id, ["APPLYING"], { status: "APPROVED", error: outcome.error.slice(0, 500) });
    return { error: outcome.error };
  }
  await transition(db, shopDomain, id, ["APPLYING"], { status: "APPLIED", appliedAt: now });
  return { ok: true };
}

/**
 * Undoes an applied RUNTIME action by restoring the setting's previous
 * value. Theme code and manual changes are undone by the merchant (Shopify
 * keeps each theme file's version history in the code editor).
 *
 * @param {{ saveSetting: Function }} deps
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export async function rollbackFixAction(db, shopDomain, id, deps, now = new Date()) {
  const action = await db.fixAction.findFirst({ where: shopWhere(shopDomain, id) });
  if (!action) return { error: "That action was not found." };
  if (action.fixType !== FIX_TYPES.RUNTIME || !action.appliedAt || !["APPLIED", "VERIFIED", "FAILED"].includes(action.status)) {
    return { error: "Only a setting Konvert applied can be rolled back. Undo theme or manual changes where you made them." };
  }
  const outcome = await deps.saveSetting({ setting: action.proposal.setting, value: action.proposal.from });
  if (outcome?.error) {
    await db.fixAction.updateMany({ where: shopWhere(shopDomain, id), data: { error: outcome.error.slice(0, 500) } });
    return { error: outcome.error };
  }
  await transition(db, shopDomain, id, ["APPLIED", "VERIFIED", "FAILED"], { status: "ROLLED_BACK", rolledBackAt: now, error: null });
  return { ok: true };
}

/**
 * After an audit completes: decides pending actions for audit issues whose
 * evidence audit tested the same page and device (and, for theme fixes,
 * the same theme). VERIFIED when the new audit checked for the issue (see
 * canEvaluate in rules.js) and no longer detects it;
 * FAILED when it still does.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} auditId
 * @returns {Promise<{ verified: number, failed: number }>}
 */
export async function verifyFixActions(db, auditId) {
  const summary = { verified: 0, failed: 0 };
  const audit = await db.auditRun.findUnique({ where: { id: auditId }, omit: { runResults: true } });
  if (!audit || audit.status !== "COMPLETED") return summary;
  // An unconfirmed preview link result may be the password page, whose
  // issues say nothing about whether a fix worked.
  if (!isReliableAudit(audit)) return summary;
  const pending = await db.fixAction.findMany({
    where: { shopId: audit.shopId, status: { in: PENDING_VERIFICATION }, auditId: { not: null }, appliedAt: { lt: audit.createdAt } },
    omit: { backupContent: true },
  });
  if (pending.length === 0) return summary;
  const detected = new Set(auditIssues(audit).map((issue) => issue.id));

  for (const action of pending) {
    const source = await db.auditRun.findFirst({
      where: { id: action.auditId, shopId: audit.shopId },
      select: { requestedUrl: true, device: true },
    });
    if (!source || source.device !== audit.device || auditPath(source) !== auditPath(audit)) continue;
    if (action.fixType === FIX_TYPES.THEME_CODE && action.themeId !== audit.themeId) continue;
    const stillThere = detected.has(action.issueKey);
    // Not found only counts when this audit could have found it.
    if (!stillThere && !canEvaluate(action.issueKey, audit)) continue;
    const ok = await db.fixAction.updateMany({
      where: { id: action.id, status: { in: PENDING_VERIFICATION } },
      data: stillThere
        ? { status: "FAILED", verificationAuditId: audit.id, error: "A later audit of the same page still detects this issue." }
        : { status: "VERIFIED", verificationAuditId: audit.id, verifiedAt: new Date(), error: null },
    });
    if (ok.count === 1) {
      summary[stillThere ? "failed" : "verified"] += 1;
      await appendHistory(db, action.id, stillThere ? "FAILED" : "VERIFIED", `Audit ${audit.id} ${stillThere ? "still detects" : "no longer detects"} the issue.`);
    }
  }
  return summary;
}

/**
 * The same for scan issues, using the shop's latest resource scan (called
 * by the Fix Center loader).
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {{ id: string, createdAt: Date } | null} scan
 * @param {object[]} resources The scan's findings.
 * @returns {Promise<number>} Actions decided.
 */
export async function verifyScanFixActions(db, shopDomain, scan, resources) {
  if (!scan) return 0;
  const pending = await db.fixAction.findMany({
    where: { shop: { domain: shopDomain }, status: { in: PENDING_VERIFICATION }, issueKey: { startsWith: "scan-" }, appliedAt: { lt: new Date(scan.createdAt) } },
    select: { id: true, issueKey: true },
  });
  const detected = new Set(scanIssues(scan, resources).map((issue) => issue.id));
  let decided = 0;
  for (const action of pending) {
    const stillThere = detected.has(action.issueKey);
    const result = await db.fixAction.updateMany({
      where: { id: action.id, status: { in: PENDING_VERIFICATION } },
      data: stillThere
        ? { status: "FAILED", error: "A later resource scan still detects this issue." }
        : { status: "VERIFIED", verifiedAt: new Date(), error: null },
    });
    if (result.count === 1) {
      decided += 1;
      await appendHistory(db, action.id, stillThere ? "FAILED" : "VERIFIED", `The resource scan of ${new Date(scan.createdAt).toISOString()} ${stillThere ? "still detects" : "no longer detects"} the issue.`);
    }
  }
  return decided;
}
