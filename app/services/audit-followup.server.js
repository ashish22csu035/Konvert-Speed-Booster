/**
 * @file Work done after an audit completes on the worker: verification of
 * Fix Center actions waiting for a later audit. Never changes the audit
 * itself; a failure is logged by type only.
 */
import { verifyFixActions } from "../fixes/fix-actions.server.js";

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} auditId
 * @returns {Promise<{ verification: object | null }>}
 */
export async function afterAuditCompleted(db, auditId) {
  try {
    return { verification: await verifyFixActions(db, auditId) };
  } catch (error) {
    console.error(`Audit ${auditId} fix verification failed: type=${error?.name ?? "Error"}`);
    return { verification: null };
  }
}
