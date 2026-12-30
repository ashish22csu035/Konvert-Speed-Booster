/**
 * @file Audit progress shown while an audit is queued or running (T-12).
 * Pure and browser-safe; the values come from the status route
 * (routes/app.audit-status.$auditId.jsx) or the page's loader.
 */

/** PageSpeed attempts per audit, retries included. Used when queueing. */
export const AUDIT_MAX_ATTEMPTS = 3;
/** How often the page asks for the audit's status. */
export const POLL_INTERVAL_MS = 3_000;
/** After this long in the queue, the page suggests the worker may be down. */
export const SLOW_QUEUE_MS = 60_000;

/**
 * @param {string | null | undefined} status
 * @returns {boolean} True for QUEUED and RUNNING, which hold the shop's lock.
 */
export const isActiveStatus = (status) => status === "QUEUED" || status === "RUNNING";

const seconds = (from, now) => Math.max(0, Math.round((now - new Date(from).getTime()) / 1000));

/**
 * One sentence describing where an active audit stands.
 *
 * @param {{ status: string, attempts?: number, createdAt?: Date | string | null,
 *   startedAt?: Date | string | null, runCount?: number,
 *   completedRuns?: number }} audit
 * @param {number | null} now Milliseconds since 1970, or null on the server
 *   (times are left out so server and browser render the same text).
 * @returns {string | null} Null when the audit is not active.
 */
export function describeProgress(audit, now) {
  if (!audit || !isActiveStatus(audit.status)) return null;
  const attempts = audit.attempts ?? 0;

  const runCount = audit.runCount ?? 1;
  const completedRuns = Math.min(audit.completedRuns ?? 0, runCount);

  if (audit.status === "RUNNING") {
    const elapsed = now !== null && audit.startedAt ? ` ${seconds(audit.startedAt, now)} s so far.` : "";
    const attempt = attempts > 1 ? ` (attempt ${attempts} of ${AUDIT_MAX_ATTEMPTS})` : "";
    if (runCount > 1) {
      const run = Math.min(completedRuns + 1, runCount);
      return `Run ${run} of ${runCount}: testing the page with Google PageSpeed${attempt}.${elapsed} Each run often takes 30 to 60 seconds; the result is the median of all ${runCount}. You can leave this page; the audit continues.`;
    }
    return `Testing the page with Google PageSpeed${attempt}.${elapsed} A run often takes 30 to 60 seconds. You can leave this page; the audit continues.`;
  }

  if (attempts > 0) {
    const kept = runCount > 1 && completedRuns > 0
      ? ` ${completedRuns} of ${runCount} runs are done and will not be repeated.`
      : "";
    return `Attempt ${attempts} hit a temporary problem. The audit will be tried again shortly (up to ${AUDIT_MAX_ATTEMPTS} attempts).${kept}`;
  }
  const waited = now !== null && audit.createdAt ? now - new Date(audit.createdAt).getTime() : 0;
  return waited > SLOW_QUEUE_MS
    ? "Still waiting for the background worker. If this does not change in a few minutes, the worker may not be running."
    : "Queued. The audit starts in a moment.";
}
