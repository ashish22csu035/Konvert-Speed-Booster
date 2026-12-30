/**
 * @file Work done after an audit completes on the worker (T-30, Fix
 * Center): regression alerts for scheduled audits, and verification of Fix
 * Center actions waiting for a later audit. Each part is independent and
 * never changes the audit itself; failures are logged by type only.
 */
import { evaluateRegressions } from "./schedules.server.js";
import { verifyFixActions } from "../fixes/fix-actions.server.js";

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} auditId
 * @returns {Promise<{ regressions: object | null, verification: object | null }>}
 */
export async function afterAuditCompleted(db, auditId) {
  const outcome = { regressions: null, verification: null };
  try {
    outcome.regressions = await evaluateRegressions(db, auditId);
  } catch (error) {
    console.error(`Audit ${auditId} regression check failed: type=${error?.name ?? "Error"}`);
  }
  try {
    outcome.verification = await verifyFixActions(db, auditId);
  } catch (error) {
    console.error(`Audit ${auditId} fix verification failed: type=${error?.name ?? "Error"}`);
  }
  return outcome;
}
