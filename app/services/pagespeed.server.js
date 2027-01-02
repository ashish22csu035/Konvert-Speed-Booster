/**
 * @file Talks to Google's PageSpeed Insights API (v5). It only fetches the raw
 * response; psi-report.server.js turns it into the data we keep.
 *
 * Called by run-audit.server.js after the URL has passed the checks in
 * url-safety.server.js. Every failure is thrown as an AuditError
 * (audit-error.server.js) with a merchant-safe message: Google's error text
 * and the API key never appear in it.
 */
import {
  AuditError,
  ERROR_CODES,
  isTransientHttpStatus,
} from "./audit-error.server.js";

const ENDPOINT =
  "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
// A PageSpeed run often takes 30-60 seconds. This stays under the roughly
// 100-second limit of the tunnel used by `shopify app dev`.
const TIMEOUT_MS = 80_000;
// PageSpeed only runs Performance unless the other categories are requested.
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"];

// Google's response is only inspected, never copied into the message.
function errorForHttpStatus(status, body) {
  const detail = `${body?.error?.message ?? ""} ${JSON.stringify(body?.error?.details ?? "")}`;

  if (status === 429) {
    return new AuditError(
      "Google's PageSpeed quota has been reached. Wait a while and try again.",
      { code: ERROR_CODES.RATE_LIMITED, retryable: true },
    );
  }
  if (status === 401 || status === 403 || /API_KEY|API key/i.test(detail)) {
    return new AuditError(
      "Google rejected the PageSpeed API key. Check that the key is correct and the PageSpeed Insights API is enabled.",
      { code: ERROR_CODES.CONFIGURATION_ERROR },
    );
  }

  let code = ERROR_CODES.UPSTREAM_REJECTED;
  if (status >= 500) code = ERROR_CODES.UPSTREAM_SERVER_ERROR;
  else if (status === 400) code = ERROR_CODES.PAGE_NOT_ANALYSABLE;

  // Lighthouse reports pages it cannot load as 400 or 500 errors.
  const message =
    status === 400 || status === 500
      ? "PageSpeed could not analyse this page. Check that it loads publicly and try again."
      : `PageSpeed is unavailable right now (HTTP ${status}). Try again later.`;

  return new AuditError(message, {
    code,
    retryable: isTransientHttpStatus(status),
  });
}

/**
 * Runs one PageSpeed Insights test (performance, accessibility, best
 * practices and SEO) and returns Google's raw JSON. Makes one request and
 * never retries.
 *
 * @param {object} options
 * @param {string} options.url A URL already checked by url-safety.server.js.
 * @param {"mobile" | "desktop"} options.strategy The device to emulate.
 * @param {string} options.apiKey From getPageSpeedApiKey(). Sent in a header,
 *   never in the URL.
 * @param {typeof fetch} [options.fetchImpl] Replaced in tests.
 * @param {number} [options.timeoutMs] Default 80 seconds.
 * @param {object | null} [options.meta] Filled with what happened on the
 *   wire, for the run's diagnostics: `startedAt` and `completedAt` (ISO
 *   times around the HTTP request) and `httpStatus`. Never holds the URL.
 * @returns {Promise<object>} The raw response (often over 1 MB). Pass it to
 *   parsePageSpeedResponse.
 * @throws {AuditError} CONFIGURATION_ERROR for a missing, malformed or
 *   rejected key; RATE_LIMITED; TIMEOUT; NETWORK_ERROR; PAGE_NOT_ANALYSABLE;
 *   UPSTREAM_SERVER_ERROR or UPSTREAM_REJECTED for other HTTP errors;
 *   INVALID_RESPONSE for unreadable JSON.
 */
export async function fetchPageSpeed({
  url,
  strategy,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = TIMEOUT_MS,
  meta = null,
}) {
  if (!apiKey) {
    throw new AuditError(
      "The PageSpeed API key is not configured. Add PAGESPEED_API_KEY to the app's environment and restart it.",
      { code: ERROR_CODES.CONFIGURATION_ERROR },
    );
  }
  // A key with spaces or odd characters cannot be sent as a header. Without
  // this check it would look like a network failure and seem worth retrying.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new AuditError(
      "The PageSpeed API key contains invalid characters. Check PAGESPEED_API_KEY and restart the app.",
      { code: ERROR_CODES.CONFIGURATION_ERROR },
    );
  }

  const requestUrl = new URL(ENDPOINT);
  requestUrl.searchParams.set("url", url);
  requestUrl.searchParams.set("strategy", strategy); // "mobile" or "desktop"
  for (const category of CATEGORIES) {
    requestUrl.searchParams.append("category", category);
  }

  let response;
  let body;
  let bodyError;
  if (meta) meta.startedAt = new Date().toISOString();
  try {
    response = await fetchImpl(requestUrl, {
      // Sent as a header, not in the URL, so the key cannot end up in URL logs.
      headers: { "X-Goog-Api-Key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json();
  } catch (error) {
    if (error.name === "TimeoutError") {
      throw new AuditError("PageSpeed took too long to respond. Try again.", {
        code: ERROR_CODES.TIMEOUT,
        retryable: true,
      });
    }
    // A response that is not JSON is still best explained by its status code.
    if (!response) {
      throw new AuditError("We could not reach Google PageSpeed. Try again.", {
        code: ERROR_CODES.NETWORK_ERROR,
        retryable: true,
      });
    }
    bodyError = error;
  }

  if (meta) {
    meta.completedAt = new Date().toISOString();
    meta.httpStatus = response.status;
  }
  if (!response.ok) {
    throw errorForHttpStatus(response.status, body);
  }
  if (!body) {
    // Bad JSON is a SyntaxError; anything else means the connection broke
    // while the answer was still arriving.
    const interrupted = Boolean(bodyError) && bodyError.name !== "SyntaxError";
    throw new AuditError("PageSpeed returned an unreadable response.", {
      code: interrupted
        ? ERROR_CODES.NETWORK_ERROR
        : ERROR_CODES.INVALID_RESPONSE,
      retryable: interrupted,
    });
  }
  return body;
}
