// The audit workflow, from the merchant's input to a saved result.
import {
  AuditError,
  classifyError,
  ERROR_CODES,
} from "./audit-error.server.js";
import {
  completeAudit,
  countAuditsSince,
  createRunningAudit,
  failAudit,
  failStaleAudits,
  findOrCreateShop,
} from "./audit-store.server.js";
import { fetchPageSpeed } from "./pagespeed.server.js";
import { parsePageSpeedResponse } from "./psi-report.server.js";
import {
  checkPageIsReachable,
  parsePublicUrl,
  validatePublicUrl,
} from "./url-safety.server.js";

// A simple guard against accidental request floods and wasted Google quota.
export const MAX_AUDITS_PER_HOUR = 20;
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
function logFailure(auditId, error, failure) {
  const type = error instanceof AuditError ? "" : ` type=${error?.name}`;
  console.error(
    `Audit ${auditId} failed: code=${failure.code} retryable=${failure.retryable}${type}`,
  );
}

/**
 * Returns `{ auditId }` once an attempt has been recorded (whether it completed
 * or failed), or `{ error }` when the request was refused before starting.
 *
 * `steps` lets tests replace the parts that use the network.
 */
export async function runAudit({
  db,
  shopDomain,
  url,
  device,
  apiKey,
  steps = defaultSteps,
}) {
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

  // Recorded before calling Google, so a failed attempt stays in the history.
  let audit;
  try {
    audit = await createRunningAudit(db, {
      shopId: shop.id,
      url: safeUrl,
      device: device.toUpperCase(),
    });
  } catch (error) {
    if (error.code === UNIQUE_CONSTRAINT_ERROR) {
      return { error: "An audit is already running. Wait for it to finish." };
    }
    throw error;
  }

  try {
    const finalUrl = await steps.checkPageIsReachable(safeUrl);
    const response = await steps.fetchPageSpeed({
      url: finalUrl,
      strategy: device,
      apiKey,
    });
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

    await completeAudit(db, audit.id, report);
  } catch (error) {
    const failure = classifyError(error);
    logFailure(audit.id, error, failure);
    await failAudit(db, audit.id, failure.message);
  }

  return { auditId: audit.id };
}
