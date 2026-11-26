// Talks to Google's PageSpeed Insights API (v5). It only fetches the raw
// response; psi-report.server.js turns it into the data we keep.
import { AuditError } from "./audit-error.server.js";

const ENDPOINT =
  "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
// A PageSpeed run often takes 30-60 seconds. This stays under the roughly
// 100-second limit of the tunnel used by `shopify app dev`.
const TIMEOUT_MS = 80_000;
// PageSpeed only runs Performance unless the other categories are requested.
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"];

function messageForHttpError(status, body) {
  const detail = `${body?.error?.message ?? ""} ${JSON.stringify(body?.error?.details ?? "")}`;

  if (status === 429) {
    return "Google's PageSpeed quota has been reached. Wait a while and try again.";
  }
  if (status === 401 || status === 403 || /API_KEY|API key/i.test(detail)) {
    return "Google rejected the PageSpeed API key. Check that the key is correct and the PageSpeed Insights API is enabled.";
  }
  // Lighthouse reports pages it cannot load as 400 or 500 errors.
  if (status === 400 || status === 500) {
    return "PageSpeed could not analyse this page. Check that it loads publicly and try again.";
  }
  return `PageSpeed is unavailable right now (HTTP ${status}). Try again later.`;
}

export async function fetchPageSpeed({
  url,
  strategy,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = TIMEOUT_MS,
}) {
  if (!apiKey) {
    throw new AuditError(
      "The PageSpeed API key is not configured. Add PAGESPEED_API_KEY to the app's environment and restart it.",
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
  try {
    response = await fetchImpl(requestUrl, {
      // Sent as a header, not in the URL, so the key cannot end up in URL logs.
      headers: { "X-Goog-Api-Key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json();
  } catch (error) {
    if (error.name === "TimeoutError") {
      throw new AuditError("PageSpeed took too long to respond. Try again.");
    }
    // A response that is not JSON is still best explained by its status code.
    if (!response) {
      throw new AuditError("We could not reach Google PageSpeed. Try again.");
    }
  }

  if (!response.ok) {
    throw new AuditError(messageForHttpError(response.status, body));
  }
  if (!body) {
    throw new AuditError("PageSpeed returned an unreadable response.");
  }
  return body;
}
