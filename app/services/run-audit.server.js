/**
 * @file The audit workflow, from the merchant's input to a saved result.
 *
 * Since T-12 audits run on the background worker:
 *
 * - startAudit (web request, routes/app.audits.jsx): checks the request,
 *   records the audit as QUEUED and adds an "audit-run" job. Returns at once;
 *   the page polls for progress (routes/app.audit-status.$auditId.jsx).
 * - processAuditJob (worker, app/jobs/handlers.server.js): takes the audit
 *   (RUNNING), runs PageSpeed three times (T-16), saving each finished run,
 *   and saves the median as COMPLETED; or puts it back to QUEUED for a retry
 *   (finished runs are kept and not repeated), or saves FAILED.
 * - runAudit: one PageSpeed run in one process, waiting for the result. Used
 *   by tests and scripts; the web app does not call it.
 *
 * Shared steps, in order:
 * 1. prepareAudit: check the device and the URL (url-safety.server.js; a
 *    refusal creates no record), find or create the Shop, fail stale audits,
 *    apply the hourly limits (audits, and PageSpeed requests including the
 *    new audit's runs), and record the audit. The database allows one active
 *    (queued or running) audit per shop.
 * 2. executeAudit: follow redirects (url-safety), call PageSpeed
 *    (pagespeed.server.js), parse the result (psi-report.server.js) and save
 *    it as COMPLETED.
 * 3. On failure the error is classified (audit-error.server.js); only the
 *    merchant-safe message is stored. Retryable failures are retried by the
 *    worker; everything else ends as FAILED.
 */
import {
  AuditError,
  classifyError,
  ERROR_CODES,
} from "./audit-error.server.js";
import {
  claimAudit,
  completeAudit,
  countAuditsSince,
  countPsiRequestsSince,
  createRunningAudit,
  failAudit,
  failStaleAudits,
  findOrCreateShop,
  recordPsiRequest,
  requeueAudit,
  saveRunProgress,
} from "./audit-store.server.js";
import { fetchPageSpeed } from "./pagespeed.server.js";
import { parsePageSpeedResponse } from "./psi-report.server.js";
import {
  checkPageIsReachable,
  parsePublicUrl,
  validatePublicUrl,
} from "./url-safety.server.js";
import { enqueueJob } from "../jobs/queue.server.js";
import { jobIdFor } from "../jobs/run-job.server.js";
import { AUDIT_MAX_ATTEMPTS } from "../audits/progress.js";
import { buildMedianReport, MEDIAN_RUNS } from "../audits/median.js";

// A simple guard against accidental request floods and wasted Google quota.
export const MAX_AUDITS_PER_HOUR = 20;
// PageSpeed requests per shop per hour, counting every request actually
// sent (each queued audit makes MEDIAN_RUNS, plus one per failed attempt).
// One audit can send at most runCount + AUDIT_MAX_ATTEMPTS - 1 requests,
// because a failed request ends its attempt.
export const MAX_PSI_REQUESTS_PER_HOUR = 60;
/** The job name the worker registers for audits (handlers.server.js). */
export const AUDIT_JOB = "audit-run";
const DEVICES = ["mobile", "desktop"];
// Prisma's error code for breaking a unique constraint.
const UNIQUE_CONSTRAINT_ERROR = "P2002";

const defaultSteps = {
  validatePublicUrl,
  checkPageIsReachable,
  fetchPageSpeed,
};

// Logs only fixed names and flags: error messages could contain request or
// database details, and the audited URL is the merchant's business.
function logFailure(auditId, error, failure, suffix = "") {
  const type = error instanceof AuditError ? "" : ` type=${error?.name}`;
  console.error(
    `Audit ${auditId} failed: code=${failure.code} retryable=${failure.retryable}${type}${suffix}`,
  );
}

/**
 * Step 1: checks the request and records the audit.
 *
 * @param {object} options See runAudit; `status` is "QUEUED" or "RUNNING".
 * @returns {Promise<{ audit: object, safeUrl: string } | { error: string }>}
 * @throws Unexpected (database) errors.
 */
async function prepareAudit({ db, shopDomain, url, device, steps, target, status, runCount = 1, scheduleId = null }) {
  if (!DEVICES.includes(device)) {
    return { error: "Choose Mobile or Desktop." };
  }

  let safeUrl;
  try {
    safeUrl = await steps.validatePublicUrl(url);
  } catch (error) {
    if (error instanceof AuditError) return { error: error.message };
    throw error;
  }

  const shop = await findOrCreateShop(db, shopDomain);
  await failStaleAudits(db, shopDomain);

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  if ((await countAuditsSince(db, shop.id, oneHourAgo)) >= MAX_AUDITS_PER_HOUR) {
    return {
      error: `You can run up to ${MAX_AUDITS_PER_HOUR} audits an hour. Try again later.`,
    };
  }
  if ((await countPsiRequestsSince(db, shop.id, oneHourAgo)) + runCount > MAX_PSI_REQUESTS_PER_HOUR) {
    return {
      error: "This store has used its PageSpeed requests for this hour (each audit makes several). Try again later.",
    };
  }

  // Recorded before calling Google, so a failed attempt stays in the history.
  try {
    const audit = await createRunningAudit(
      db,
      {
        shopId: shop.id,
        url: safeUrl,
        device: device.toUpperCase(),
        pageType: target?.pageType ?? null,
        theme: target?.theme ?? null,
        runCount,
        scheduleId,
      },
      status,
    );
    return { audit, safeUrl };
  } catch (error) {
    if (error.code === UNIQUE_CONSTRAINT_ERROR) {
      return { error: "An audit is already running. Wait for it to finish." };
    }
    throw error;
  }
}

/**
 * One PageSpeed run of an already checked URL: counts the request, calls
 * PageSpeed and parses the result. Refuses a result that ended on the
 * password page.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {string} options.auditId
 * @param {string} options.url The URL to send Google.
 * @param {"mobile" | "desktop"} options.strategy
 * @param {string} options.apiKey
 * @param {object} options.steps
 * @returns {Promise<object>} parsePageSpeedResponse's result.
 * @throws Any failure, for the caller to classify.
 */
async function runPageSpeedOnce({ db, auditId, url, strategy, apiKey, steps }) {
  // Counted before sending, so failed requests count against the quota too.
  // A missing key sends nothing, so nothing is counted.
  if (apiKey) await recordPsiRequest(db, auditId);
  const response = await steps.fetchPageSpeed({ url, strategy, apiKey });
  const report = parsePageSpeedResponse(response);

  // Google's browser may follow further redirects (for example in
  // JavaScript), so the page it ended on is checked as well.
  if (report.finalUrl) {
    const endedOn = parsePublicUrl(report.finalUrl);
    if (endedOn.pathname === "/password") {
      throw new AuditError(
        "PageSpeed was sent to the password page, so these results would not describe your store.",
        { code: ERROR_CODES.PASSWORD_PAGE },
      );
    }
  }
  return report;
}

/**
 * Step 2 for in-process runs: checks the page is reachable, runs PageSpeed
 * once and saves the result as COMPLETED.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {string} options.auditId
 * @param {string} options.requestedUrl The checked URL saved on the audit.
 * @param {"mobile" | "desktop"} options.strategy
 * @param {string} options.apiKey
 * @param {object} options.steps
 * @param {boolean} [options.keepRequestedUrl] See runAudit's target.
 * @returns {Promise<boolean>} False when the audit was no longer RUNNING
 *   (failed as stale meanwhile), so the result was not saved.
 * @throws Any failure, for the caller to classify.
 */
async function executeAudit({ db, auditId, requestedUrl, strategy, apiKey, steps, keepRequestedUrl = false }) {
  const reachedUrl = await steps.checkPageIsReachable(requestedUrl);
  const url = keepRequestedUrl ? requestedUrl : reachedUrl;
  const report = await runPageSpeedOnce({ db, auditId, url, strategy, apiKey, steps });
  return completeAudit(db, auditId, report);
}

/**
 * Step 2 for the worker (T-16): makes the audit's remaining PageSpeed runs,
 * saving each one as it finishes, then saves the median of all runs as
 * COMPLETED. Runs saved by an earlier attempt are not repeated.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {object} options.audit The claimed AuditRun.
 * @param {string} options.apiKey
 * @param {object} options.steps
 * @param {boolean} options.keepRequestedUrl
 * @returns {Promise<boolean>} False when the audit stopped being RUNNING
 *   meanwhile, so nothing more was saved.
 * @throws Any failure, for the caller to classify. Finished runs stay saved.
 */
async function executeRuns({ db, audit, apiKey, steps, keepRequestedUrl, fieldData }) {
  const planned = Math.max(1, audit.runCount ?? 1);
  const saved = Array.isArray(audit.runResults) ? audit.runResults : [];
  const runs = saved.slice(0, Math.min(audit.completedRuns ?? 0, planned));
  const strategy = audit.device.toLowerCase();

  if (runs.length < planned) {
    const reachedUrl = await steps.checkPageIsReachable(audit.requestedUrl);
    const url = keepRequestedUrl ? audit.requestedUrl : reachedUrl;
    while (runs.length < planned) {
      const report = await runPageSpeedOnce({ db, auditId: audit.id, url, strategy, apiKey, steps });
      runs.push(report);
      if (!(await saveRunProgress(db, audit.id, runs))) return false;
    }
  }

  const report = planned === 1 ? runs[0] : buildMedianReport(runs);
  const crux = await collectFieldData({ db, audit, fieldData });
  return completeAudit(db, audit.id, crux ? { ...report, crux } : report);
}

/**
 * T-14: Chrome UX Report field data for the audited page, saved on the
 * report as `crux`. Never fails the audit: an error is saved as
 * `{ status: "ERROR", code, message }` with a merchant-safe message.
 *
 * @param {{ db: object, audit: object, fieldData?: Function | null }} options
 *   `fieldData` is getFieldData (crux.server.js) bound to the API key;
 *   without it nothing is collected.
 * @returns {Promise<object | undefined>}
 */
async function collectFieldData({ db, audit, fieldData }) {
  if (!fieldData) return undefined;
  try {
    const result = await fieldData({
      db,
      shopId: audit.shopId,
      url: audit.requestedUrl,
      device: audit.device,
    });
    return { status: result.status, data: result.data ?? null, fetchedAt: result.fetchedAt };
  } catch (error) {
    const failure = classifyError(error);
    console.error(`Audit ${audit.id} field data unavailable: code=${failure.code}`);
    return { status: "ERROR", code: failure.code, message: failure.message };
  }
}

/**
 * Runs one audit in this process and saves its outcome, waiting for
 * PageSpeed. Used by tests and scripts; the web app queues audits instead
 * (startAudit).
 *
 * Returns `{ auditId }` once an attempt has been recorded (whether it completed
 * or failed), or `{ error }` when the request was refused before starting.
 *
 * `steps` lets tests replace the parts that use the network.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {string} options.shopDomain From the verified session, never from
 *   the browser.
 * @param {unknown} options.url The URL as submitted in the form.
 * @param {unknown} options.device "mobile" or "desktop" from the form.
 * @param {string} options.apiKey The PageSpeed API key; may be "" (the audit
 *   is then recorded as failed).
 * @param {object} [options.steps] validatePublicUrl, checkPageIsReachable and
 *   fetchPageSpeed. Tests pass their own.
 * @param {object} [options.target] What the Audits page chose (from
 *   resolveAuditTarget in audit-target.server.js); optional, so callers that
 *   only pass a URL keep working.
 * @param {string} [options.target.pageType] Saved on the audit.
 * @param {{ id: string | null, name: string | null, role: string } | null} [options.target.theme]
 *   Saved on the audit.
 * @param {boolean} [options.target.keepRequestedUrl] Send Google the
 *   requested URL rather than where it redirects. Needed for theme preview
 *   links, whose redirect drops the preview (the theme is kept in a cookie
 *   that only Google's own browser will then have). Redirects are still
 *   checked for safety first.
 * @returns {Promise<{ auditId: string } | { error: string }>} `error` is a
 *   merchant-safe reason for refusing: invalid input, the hourly limit, or an
 *   audit already running.
 * @throws Unexpected errors (such as database errors) that occur before the
 *   attempt is recorded. After that, failures are saved on the audit instead
 *   of thrown, unless saving the failure itself fails.
 */
export async function runAudit({
  db,
  shopDomain,
  url,
  device,
  apiKey,
  steps = defaultSteps,
  target = null,
}) {
  const prepared = await prepareAudit({ db, shopDomain, url, device, steps, target, status: "RUNNING" });
  if (prepared.error) return prepared;
  const { audit, safeUrl } = prepared;

  try {
    await executeAudit({
      db,
      auditId: audit.id,
      requestedUrl: safeUrl,
      strategy: device,
      apiKey,
      steps,
      keepRequestedUrl: target?.keepRequestedUrl,
    });
  } catch (error) {
    const failure = classifyError(error);
    logFailure(audit.id, error, failure);
    await failAudit(db, audit.id, failure.message);
  }

  return { auditId: audit.id };
}

/**
 * Starts an audit on the background worker and returns immediately.
 *
 * The job ID is derived from the audit's ID, so the same audit can never be
 * queued twice; a second request while one is queued or running is refused
 * by the running lock. If the queue cannot be reached, the audit is saved as
 * FAILED with that reason, so it does not block the shop.
 *
 * @param {object} options Same as runAudit, without `apiKey` (the worker
 *   reads the key itself, so it never passes through Redis), plus:
 * @param {Function} [options.enqueue] enqueueJob; tests pass their own.
 * @param {number} [options.runCount] PageSpeed runs (T-16), 3 by default.
 * @param {string | null} [options.scheduleId] Set by the scheduler (T-30).
 * @returns {Promise<{ auditId: string, status: "QUEUED" | "FAILED",
 *   errorMessage?: string } | { error: string }>}
 * @throws Unexpected (database) errors before the audit is recorded.
 */
export async function startAudit({
  db,
  shopDomain,
  url,
  device,
  steps = defaultSteps,
  target = null,
  enqueue = enqueueJob,
  runCount = MEDIAN_RUNS,
  scheduleId = null,
}) {
  const prepared = await prepareAudit({
    db, shopDomain, url, device, steps, target, status: "QUEUED", runCount, scheduleId,
  });
  if (prepared.error) return prepared;
  const { audit } = prepared;

  try {
    await enqueue(
      AUDIT_JOB,
      // IDs and flags only: no shop domain, URL, token or API key.
      { auditId: audit.id, keepRequestedUrl: Boolean(target?.keepRequestedUrl) },
      { jobId: jobIdFor("audit", audit.id), attempts: AUDIT_MAX_ATTEMPTS },
    );
  } catch (error) {
    const failure = classifyError(error);
    logFailure(audit.id, error, failure, " stage=enqueue");
    await failAudit(db, audit.id, failure.message);
    return { auditId: audit.id, status: "FAILED", errorMessage: failure.message };
  }

  return { auditId: audit.id, status: "QUEUED" };
}

/**
 * The worker's audit job: takes the audit, runs it and records the outcome.
 *
 * - A finished, deleted or unknown audit is skipped (duplicate or late job).
 * - Success: COMPLETED with the median of the runs (T-16) and the
 *   representative run's diagnostics and T-13 insights.
 * - Retryable failure with attempts left: back to QUEUED (the lock and the
 *   finished runs are kept) and the error is thrown, so BullMQ retries with
 *   backoff and the next attempt continues with the next run.
 * - Anything else: FAILED with the merchant-safe message, then thrown so the
 *   job is recorded as failed (runJob stops retries for non-retryable errors).
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {{ auditId: string, keepRequestedUrl?: boolean }} options.data The job's data.
 * @param {number} options.attempt This attempt, from 1.
 * @param {number} options.maxAttempts The job's total attempts.
 * @param {string} options.apiKey Read by the worker from its environment.
 * @param {object} [options.steps] As for runAudit.
 * @param {Function | null} [options.fieldData] T-14 field data lookup (see
 *   collectFieldData); the worker passes it, tests may.
 * @returns {Promise<{ status: "COMPLETED" | "SKIPPED" }>} Kept small: BullMQ
 *   stores it in Redis.
 * @throws {AuditError} The classified failure.
 */
export async function processAuditJob({ db, data, attempt, maxAttempts, apiKey, steps = defaultSteps, fieldData = null }) {
  const audit = typeof data?.auditId === "string" ? await claimAudit(db, data.auditId) : null;
  if (!audit) return { status: "SKIPPED" };

  try {
    const saved = await executeRuns({
      db,
      audit,
      apiKey,
      steps,
      keepRequestedUrl: Boolean(data.keepRequestedUrl),
      fieldData,
    });
    return { status: saved ? "COMPLETED" : "SKIPPED" };
  } catch (error) {
    const failure = classifyError(error);
    const willRetry = failure.retryable && attempt < maxAttempts;
    logFailure(audit.id, error, failure, ` attempt=${attempt}/${maxAttempts}${willRetry ? " retrying" : ""}`);
    if (willRetry) {
      await requeueAudit(db, audit.id);
    } else {
      await failAudit(db, audit.id, failure.message);
    }
    throw failure;
  }
}
