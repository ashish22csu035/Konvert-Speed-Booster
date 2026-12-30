/**
 * @file Job handlers by job name (T-11, T-12). Each handler receives the
 * job's data (IDs and small values only — never tokens, passwords or
 * customer data) and the BullMQ job, and returns a small result.
 *
 * Handlers are built with their dependencies (the Prisma client, the
 * PageSpeed key) so tests can pass their own; the worker process builds them
 * once at start-up (worker.js).
 */
import { AUDIT_JOB, processAuditJob } from "../services/run-audit.server.js";
import { getCruxApiKey, getPageSpeedApiKey } from "../services/config.server.js";
import { getFieldData } from "../services/crux.server.js";
import { afterAuditCompleted } from "../services/audit-followup.server.js";
import { runDueSchedules } from "../services/schedules.server.js";
import { aggregateRumDay, cleanupMonitoringData } from "../services/rum.server.js";
import { RECURRING_JOBS } from "./schedulers.server.js";

export const JOB_NAMES = Object.freeze({
  SYSTEM_PING: "system-ping",
  AUDIT_RUN: AUDIT_JOB,
  SCHEDULE_TICK: RECURRING_JOBS.SCHEDULE_TICK.name,
  RUM_AGGREGATE: RECURRING_JOBS.RUM_AGGREGATE.name,
  MONITORING_CLEANUP: RECURRING_JOBS.MONITORING_CLEANUP.name,
});

/**
 * @param {{ db?: import("@prisma/client").PrismaClient,
 *   getApiKey?: () => string, getCruxKey?: () => string, steps?: object,
 *   fieldData?: Function | null, followUp?: Function, now?: () => Date }} [deps]
 *   `db` is required for every job but the ping; keys are read from the
 *   environment when each job runs; tests replace the network parts
 *   (`steps`, `fieldData`) and the follow-up.
 * @returns {Record<string, (data: unknown, job: object) => Promise<unknown>>}
 */
export function createHandlers({
  db,
  getApiKey = getPageSpeedApiKey,
  getCruxKey = getCruxApiKey,
  steps,
  fieldData,
  followUp = afterAuditCompleted,
  now = () => new Date(),
} = {}) {
  const needDb = () => {
    if (!db) throw new Error("This job needs a database client.");
  };
  // T-14: field data with the CrUX key, unless tests pass their own.
  const lookupFieldData =
    fieldData !== undefined
      ? fieldData
      : (options) => getFieldData({ ...options, apiKey: getCruxKey() });

  return {
    // Used by `npm run jobs:check` to prove a job travels from the queue to a
    // running worker and back.
    [JOB_NAMES.SYSTEM_PING]: async (data) => ({
      ok: true,
      nonce: typeof data?.nonce === "string" ? data.nonce.slice(0, 64) : null,
      processedAt: new Date().toISOString(),
    }),

    // T-12: one PageSpeed audit (run-audit.server.js decides retries and
    // records QUEUED / RUNNING / COMPLETED / FAILED in MySQL).
    [JOB_NAMES.AUDIT_RUN]: async (data, job) => {
      if (!db) throw new Error("Audit jobs need a database client.");
      const result = await processAuditJob({
        db,
        data,
        attempt: job.attemptsMade + 1,
        maxAttempts: job.opts?.attempts ?? 1,
        apiKey: getApiKey(),
        fieldData: lookupFieldData,
        ...(steps && { steps }),
      });
      // T-30 regression alerts and Fix Center verification. Never fails
      // the job: the audit is already saved.
      if (result.status === "COMPLETED") await followUp(db, data.auditId);
      return result;
    },

    // T-30: starts merchant schedules that are due (every 5 minutes).
    [JOB_NAMES.SCHEDULE_TICK]: async () => {
      needDb();
      return runDueSchedules({ db, now: now() });
    },

    // T-29: daily RUM aggregates for today and yesterday (UTC), hourly.
    [JOB_NAMES.RUM_AGGREGATE]: async () => {
      needDb();
      const today = now();
      const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
      return { yesterday: await aggregateRumDay(db, yesterday), today: await aggregateRumDay(db, today) };
    },

    // T-29 / T-14 retention, daily.
    [JOB_NAMES.MONITORING_CLEANUP]: async () => {
      needDb();
      return cleanupMonitoringData(db, now());
    },
  };
}
