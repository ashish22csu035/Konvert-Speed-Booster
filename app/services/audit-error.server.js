/**
 * @file How audit failures are classified. Every failure gets:
 * - `code`: a stable name for logs, tests and later retry logic,
 * - `message`: text that is safe to show a merchant and to store,
 * - `retryable`: true only if trying again later could succeed by itself.
 *
 * The background worker (app/jobs/run-job.server.js) retries a failed job
 * only when its error is retryable.
 *
 * Used by every other audit service: url-safety, pagespeed and psi-report throw
 * AuditErrors; run-audit turns anything else into one with classifyError and
 * stores only its `message`. Has no dependencies of its own.
 */

/** Treat these values as permanent: change a message freely, but not a code. */
export const ERROR_CODES = Object.freeze({
  INVALID_URL: "INVALID_URL", // malformed, unsupported or unknown website
  UNSAFE_URL: "UNSAFE_URL", // blocked to protect internal services
  PASSWORD_PAGE: "PASSWORD_PAGE",
  PAGE_NOT_FOUND: "PAGE_NOT_FOUND",
  TOO_MANY_REDIRECTS: "TOO_MANY_REDIRECTS",
  PAGE_NOT_ANALYSABLE: "PAGE_NOT_ANALYSABLE", // Lighthouse could not test it
  CONFIGURATION_ERROR: "CONFIGURATION_ERROR", // missing or rejected API key
  RATE_LIMITED: "RATE_LIMITED",
  UPSTREAM_SERVER_ERROR: "UPSTREAM_SERVER_ERROR", // 5xx from Google or the page
  UPSTREAM_REJECTED: "UPSTREAM_REJECTED", // any other refusal from Google
  INVALID_RESPONSE: "INVALID_RESPONSE", // Google answered with unusable data
  DUPLICATE_RUN: "DUPLICATE_RUN", // Google returned an earlier run again (its cache)
  TIMEOUT: "TIMEOUT",
  NETWORK_ERROR: "NETWORK_ERROR",
  DATABASE_ERROR: "DATABASE_ERROR",
  QUEUE_UNAVAILABLE: "QUEUE_UNAVAILABLE", // Redis (background jobs) unreachable
  INTERNAL_ERROR: "INTERNAL_ERROR",
});

// Server errors that usually clear up. Others, such as 501, will not.
const TRANSIENT_HTTP_STATUSES = [500, 502, 503, 504];
// Prisma codes for "could not reach the database" or "it was too busy".
const TRANSIENT_DATABASE_CODES = [
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2034",
];

/**
 * Whether an HTTP status from Google or the audited page usually clears up by
 * itself (500, 502, 503, 504). Used to set `retryable`.
 *
 * @param {number} status
 * @returns {boolean}
 */
export const isTransientHttpStatus = (status) =>
  TRANSIENT_HTTP_STATUSES.includes(status);

/**
 * An error whose message is safe to show to a merchant and to store with an
 * audit. Anything else that goes wrong goes through `classifyError`, so stack
 * traces, API keys and internal details never reach the browser.
 *
 * `retryable` is false unless a caller explicitly says otherwise.
 *
 * @param {string} message Merchant-facing text. Must not contain secrets,
 *   raw upstream responses or internal details.
 * @param {{ code?: string, retryable?: boolean }} [options] `code` is one of
 *   ERROR_CODES (default INTERNAL_ERROR).
 */
export class AuditError extends Error {
  constructor(
    message,
    { code = ERROR_CODES.INTERNAL_ERROR, retryable = false } = {},
  ) {
    super(message);
    this.name = "AuditError";
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Turns anything that was thrown into an AuditError. The original message is
 * deliberately dropped: it may contain queries, hosts or request details.
 *
 * @param {unknown} error Anything caught while running an audit.
 * @returns {AuditError} The same error if it already is an AuditError;
 *   otherwise DATABASE_ERROR for Prisma errors (retryable only for connection
 *   or busy codes) or INTERNAL_ERROR for anything else.
 */
export function classifyError(error) {
  if (error instanceof AuditError) return error;

  if (String(error?.name).startsWith("PrismaClient")) {
    // Connection failures report `errorCode`; query failures report `code`.
    const prismaCode = error.errorCode ?? error.code;
    return new AuditError("We could not save the audit. Try again.", {
      code: ERROR_CODES.DATABASE_ERROR,
      retryable: TRANSIENT_DATABASE_CODES.includes(prismaCode),
    });
  }

  return new AuditError(
    "Something went wrong while running the audit. Try again.",
    { code: ERROR_CODES.INTERNAL_ERROR },
  );
}
