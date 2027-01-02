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
 *
 * Password-protected stores (decideAccess, before the audit is recorded):
 * PageSpeed cannot enter the storefront password, so a protected store is
 * audited through the theme preview link saved in Settings
 * (storefront-access.server.js). The audit is recorded with accessMode
 * PREVIEW_LINK and the plain page URL; the worker decrypts the link, builds
 * the URL with the bypass token in memory only, checks it still opens the
 * storefront and sends it to PageSpeed. Without a usable link the request is
 * refused with a code the Audits page turns into a link to Settings. Public
 * stores (accessMode PUBLIC) go through the same steps as before.
 *
 * Every PageSpeed result is then checked (audits/storefront-check.js): a
 * result that shows the password page fails the audit; the outcome
 * (STOREFRONT_CONFIRMED or UNVERIFIED) is saved with the report, and any
 * bypass token left in the parsed report's strings is removed first.
 */
import crypto from "node:crypto";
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
import {
  buildPreviewAuditUrl,
  checkPreviewLink,
  PREVIEW_LINK_EXPIRED_MESSAGE,
  previewLinkSecrets,
  readPreviewLink,
  recordPreviewLinkCheck,
} from "./storefront-access.server.js";
import { enqueueJob } from "../jobs/queue.server.js";
import {
  CHECK_STATUSES,
  checkAuditedPage,
  combineStorefrontChecks,
  redactAccessTokens,
} from "../audits/storefront-check.js";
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
  readPreviewLink,
  checkPreviewLink,
};

/** How PageSpeed reaches the page, saved as AuditRun.accessMode. */
export const ACCESS_MODES = Object.freeze({ PUBLIC: "PUBLIC", PREVIEW_LINK: "PREVIEW_LINK" });

/** Codes on a refused request that the Audits page answers with a link to Settings. */
export const ACCESS_REFUSAL_CODES = Object.freeze({
  PASSWORD_PROTECTED: "PASSWORD_PROTECTED",
  PREVIEW_LINK_EXPIRED: "PREVIEW_LINK_EXPIRED",
  PREVIEW_LINK_UNREADABLE: "PREVIEW_LINK_UNREADABLE",
});

export const PASSWORD_PROTECTED_MESSAGE =
  "Your Shopify storefront is password-protected. To audit your actual storefront instead of the password page, add a theme preview link in Settings.";
const UNREADABLE_LINK_MESSAGE =
  "Your saved preview link can no longer be read (the app's encryption key changed). Save it again in Settings.";

// The steps a caller left out keep their defaults, so callers (and tests)
// that pass only the original three steps keep working.
const withDefaults = (steps) => ({ ...defaultSteps, ...steps });

/**
 * Is the store password-protected, and if so can it be audited?
 *
 * Protected means the Admin API says so (`passwordEnabled`, from the Audits
 * page), or the page redirects to /password. When the Admin API says the
 * store is public nothing extra is requested, so public audits are
 * unchanged. A failed preflight (timeout, network, server error) is not
 * taken as protection: the audit goes ahead as before and the worker's own
 * checks report the failure.
 *
 * @returns {Promise<{ mode: string } | { error: string, code: string }>}
 */
async function decideAccess({ db, shopDomain, safeUrl, target, steps }) {
  const hint = target?.passwordEnabled;
  if (hint === false) return { mode: ACCESS_MODES.PUBLIC };

  let isProtected = hint === true;
  if (!isProtected) {
    try {
      await steps.checkPageIsReachable(safeUrl);
    } catch (error) {
      isProtected = error instanceof AuditError && error.code === ERROR_CODES.PASSWORD_PAGE;
    }
  }
  if (!isProtected) return { mode: ACCESS_MODES.PUBLIC };

  const saved = await steps.readPreviewLink(db, { shopDomain });
  if (saved.state === "none") {
    return { error: PASSWORD_PROTECTED_MESSAGE, code: ACCESS_REFUSAL_CODES.PASSWORD_PROTECTED };
  }
  if (saved.state !== "ok") {
    return { error: UNREADABLE_LINK_MESSAGE, code: ACCESS_REFUSAL_CODES.PREVIEW_LINK_UNREADABLE };
  }

  const liveThemeId = target?.theme?.role === "MAIN" ? target.theme.id : null;
  try {
    await steps.checkPreviewLink(buildPreviewAuditUrl(saved.link, safeUrl, liveThemeId));
    await recordPreviewLinkCheck(db, { shopDomain }, {
      status: "OK",
      message: "The preview link opened your storefront for the last audit.",
    });
  } catch (error) {
    if (error instanceof AuditError && error.code === ERROR_CODES.PASSWORD_PAGE) {
      await recordPreviewLinkCheck(db, { shopDomain }, { status: "EXPIRED", message: PREVIEW_LINK_EXPIRED_MESSAGE });
      return { error: PREVIEW_LINK_EXPIRED_MESSAGE, code: ACCESS_REFUSAL_CODES.PREVIEW_LINK_EXPIRED };
    }
    // A known, lasting problem (another theme rendered, page missing).
    if (error instanceof AuditError && !error.retryable) return { error: error.message };
    // Could not check now (network, timeout): the worker checks again. An
    // unexpected error is not rethrown: its details could include the URL,
    // and so the token. Only its type is logged.
    if (!(error instanceof AuditError)) console.error(`Preview link check failed before queueing (${error?.name ?? "Error"}).`);
  }
  return { mode: ACCESS_MODES.PREVIEW_LINK };
}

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
async function prepareAudit({ db, shopDomain, url, device, steps: givenSteps, target, status, runCount = 1 }) {
  const steps = withDefaults(givenSteps);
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

  const access = await decideAccess({ db, shopDomain, safeUrl, target, steps });
  if (access.error) return access;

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
        accessMode: access.mode,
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
async function runPageSpeedOnce({ db, auditId, url, strategy, apiKey, steps, viaPreviewLink = false, secrets = [], run = 1 }) {
  // Counted before sending, so failed requests count against the quota too.
  // A missing key sends nothing, so nothing is counted.
  if (apiKey) await recordPsiRequest(db, auditId);
  const requestId = crypto.randomUUID();
  const meta = {};
  const started = new Date();
  const response = await steps.fetchPageSpeed({ url: withRunMarker(url, requestId), strategy, apiKey, meta });
  const completed = new Date();
  const parsed = parsePageSpeedResponse(response);
  // The marker comes back in the final URL and in Google's warnings.
  const report = stripRunMarker(parsed, requestId);
  const psiRequest = {
    run,
    requestId,
    startedAt: meta.startedAt ?? started.toISOString(),
    completedAt: meta.completedAt ?? completed.toISOString(),
    durationMs: completed.getTime() - started.getTime(),
    // Null when the request function did not report it (test doubles).
    httpStatus: meta.httpStatus ?? null,
    // Google's own time for this Lighthouse run: two runs with the same one
    // are the same run served twice (see assertIndependentRun).
    fetchTime: typeof response?.lighthouseResult?.fetchTime === "string" ? response.lighthouseResult.fetchTime : null,
    analysisUTCTimestamp: typeof response?.analysisUTCTimestamp === "string" ? response.analysisUTCTimestamp : null,
  };

  // Google's browser may follow further redirects (for example in
  // JavaScript), so the page it ended on is checked as well.
  if (report.finalUrl) {
    const endedOn = parsePublicUrl(report.finalUrl);
    if (endedOn.pathname === "/password") throw passwordPageError(viaPreviewLink);
  }
  // A result can end on a normal-looking URL and still show the password
  // page, so its content is checked too.
  const storefrontCheck = checkAuditedPage(response);
  if (storefrontCheck.status === CHECK_STATUSES.PASSWORD_PAGE) throw passwordPageError(viaPreviewLink);
  // The preview URL's token can come back in URLs inside the report.
  return { ...redactAccessTokens(report, secrets), storefrontCheck, psiRequest };
}

// Each PageSpeed request gets its own query parameter. PageSpeed caches
// results "for a short period of time" (Google's FAQ, no duration given)
// and answered the second and third request of an audit with the first
// run's result, so the three runs were one run shown three times. A unique
// address makes each request a new Lighthouse run. Shopify ignores unknown
// parameters. The marker is never stored: stripRunMarker removes it.
export const RUN_MARKER_PARAM = "ksb_run";

function withRunMarker(url, requestId) {
  const hashAt = url.indexOf("#");
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}${RUN_MARKER_PARAM}=${requestId}${hash}`;
}

function stripRunMarker(value, requestId) {
  const marker = `${RUN_MARKER_PARAM}=${requestId}`;
  const strip = (item) => {
    if (typeof item === "string") {
      return item.split(`?${marker}&`).join("?").split(`?${marker}`).join("").split(`&${marker}`).join("");
    }
    if (Array.isArray(item)) return item.map(strip);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, strip(entry)]));
    return item;
  };
  return strip(value);
}

/**
 * Refuses a run that is an earlier run served again: same Lighthouse
 * fetchTime as a run already kept. Retryable, so the worker tries again
 * later (keeping the runs it has); after the last attempt the audit fails
 * rather than showing one result as several runs.
 *
 * @param {object} report The new run.
 * @param {object[]} runs The runs kept so far.
 * @throws {AuditError} DUPLICATE_RUN
 */
export function assertIndependentRun(report, runs) {
  const fetchTime = report.psiRequest?.fetchTime;
  if (!fetchTime) return;
  if (runs.some((run) => run.psiRequest?.fetchTime === fetchTime)) {
    throw new AuditError(
      "PageSpeed returned a copy of an earlier run instead of testing the page again. The audit will try again shortly.",
      { code: ERROR_CODES.DUPLICATE_RUN, retryable: true },
    );
  }
}

function passwordPageError(viaPreviewLink) {
  return new AuditError(
    viaPreviewLink
      ? PREVIEW_LINK_EXPIRED_MESSAGE
      : "PageSpeed was sent to the password page, so these results would not describe your store.",
    { code: ERROR_CODES.PASSWORD_PAGE },
  );
}

/**
 * The URL to send PageSpeed. Public audits: the requested URL after its
 * redirects (or the requested URL itself for theme previews), as before.
 * Preview link audits: the saved link applied to the audited page, checked
 * first; the result holds the bypass token and stays in memory.
 *
 * @param {{ db: object, audit: object, steps: object, keepRequestedUrl: boolean }} options
 * @returns {Promise<{ url: string, viaPreviewLink: boolean, secrets: string[] }>}
 *   `secrets`: the token's forms, removed from the report before saving.
 * @throws {AuditError} PASSWORD_PAGE when no usable link is saved or it has
 *   expired (the link is then marked EXPIRED); the check's other errors.
 */
async function resolvePageSpeedUrl({ db, audit, steps, keepRequestedUrl }) {
  if (audit.accessMode !== ACCESS_MODES.PREVIEW_LINK) {
    const reachedUrl = await steps.checkPageIsReachable(audit.requestedUrl);
    return { url: keepRequestedUrl ? audit.requestedUrl : reachedUrl, viaPreviewLink: false, secrets: [] };
  }

  const saved = await steps.readPreviewLink(db, { shopId: audit.shopId });
  if (saved.state !== "ok") {
    throw new AuditError(saved.state === "none" ? PASSWORD_PROTECTED_MESSAGE : UNREADABLE_LINK_MESSAGE, {
      code: ERROR_CODES.PASSWORD_PAGE,
    });
  }
  const liveThemeId = audit.themeRole === "MAIN" ? audit.themeId : null;
  const url = buildPreviewAuditUrl(saved.link, audit.requestedUrl, liveThemeId);
  try {
    await steps.checkPreviewLink(url);
  } catch (error) {
    if (error instanceof AuditError && error.code === ERROR_CODES.PASSWORD_PAGE) {
      await recordPreviewLinkCheck(db, { shopId: audit.shopId }, { status: "EXPIRED", message: PREVIEW_LINK_EXPIRED_MESSAGE });
    }
    throw error;
  }
  return { url, viaPreviewLink: true, secrets: previewLinkSecrets(saved.link) };
}

// A preview link that led PageSpeed to the password page has expired.
async function markLinkIfExpired(db, audit, error, viaPreviewLink) {
  if (viaPreviewLink && error instanceof AuditError && error.code === ERROR_CODES.PASSWORD_PAGE) {
    await recordPreviewLinkCheck(db, { shopId: audit.shopId }, { status: "EXPIRED", message: PREVIEW_LINK_EXPIRED_MESSAGE });
  }
}

// The audit's report with one storefront check for all its runs.
function withStorefrontCheck(report, runs) {
  const combined = combineStorefrontChecks(runs.map((run) => run.storefrontCheck));
  return combined ? { ...report, storefrontCheck: combined } : report;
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
async function executeAudit({ db, audit, strategy, apiKey, steps, keepRequestedUrl = false }) {
  const { url, viaPreviewLink, secrets } = await resolvePageSpeedUrl({ db, audit, steps, keepRequestedUrl });
  let report;
  try {
    report = await runPageSpeedOnce({ db, auditId: audit.id, url, strategy, apiKey, steps, viaPreviewLink, secrets });
  } catch (error) {
    await markLinkIfExpired(db, audit, error, viaPreviewLink);
    throw error;
  }
  return completeAudit(db, audit.id, withStorefrontCheck(report, [report]));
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
    const { url, viaPreviewLink, secrets } = await resolvePageSpeedUrl({ db, audit, steps, keepRequestedUrl });
    while (runs.length < planned) {
      let report;
      try {
        report = await runPageSpeedOnce({
          db, auditId: audit.id, url, strategy, apiKey, steps, viaPreviewLink, secrets, run: runs.length + 1,
        });
      } catch (error) {
        await markLinkIfExpired(db, audit, error, viaPreviewLink);
        throw error;
      }
      assertIndependentRun(report, runs);
      runs.push(report);
      // IDs, times and status only: never the URL, which can hold a token.
      const request = report.psiRequest;
      console.log(
        `Audit ${audit.id} run ${request.run}/${planned}: request=${request.requestId} status=${request.httpStatus ?? "n/a"} ` +
          `durationMs=${request.durationMs} fetchTime=${request.fetchTime ?? "n/a"}`,
      );
      if (!(await saveRunProgress(db, audit.id, runs))) return false;
    }
  }

  const report = withStorefrontCheck(planned === 1 ? runs[0] : buildMedianReport(runs), runs);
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
      // The URL just checked, as saved on the audit.
      audit: { ...audit, requestedUrl: safeUrl },
      strategy: device,
      apiKey,
      steps: withDefaults(steps),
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
}) {
  const prepared = await prepareAudit({
    db, shopDomain, url, device, steps, target, status: "QUEUED", runCount,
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
      steps: withDefaults(steps),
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
