/**
 * @file Protects against server-side request forgery (SSRF): a merchant types
 * a URL and our server connects to it, so it must never reach our own machine,
 * our private network or a cloud metadata service.
 *
 * Checking the text of the URL is not enough, because a public-looking name can
 * resolve to a private address, and a public page can redirect to one. So the
 * addresses behind every name are checked, including on each redirect.
 *
 * Used by run-audit.server.js. Later features that fetch merchant URLs (such
 * as a storefront scanner) should reuse it rather than calling fetch directly.
 * Failures are thrown as AuditErrors (audit-error.server.js).
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import ipaddr from "ipaddr.js";
import {
  AuditError,
  ERROR_CODES,
  isTransientHttpStatus,
} from "./audit-error.server.js";

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;
const PREFLIGHT_TIMEOUT_MS = 10_000;
// Names reserved for local or internal networks.
const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
];
// Connection failures that may well succeed later. Others, such as an unknown
// name or a bad TLS certificate, will not fix themselves.
const TRANSIENT_NETWORK_CODES = [
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN", // the DNS server did not answer in time
];

const invalidUrl = (message) =>
  new AuditError(message, { code: ERROR_CODES.INVALID_URL });
const unsafeUrl = (
  message = "That address is not a public website. Enter your storefront's public URL.",
) => new AuditError(message, { code: ERROR_CODES.UNSAFE_URL });

/**
 * Whether an IP address is an ordinary public one. "unicast" is what
 * ipaddr.js calls ordinary public addresses. Everything else (private,
 * loopback, link-local, reserved, ...) is rejected.
 *
 * @param {string} address An IPv4 or IPv6 address.
 * @returns {boolean} False for anything that is not a valid public address.
 */
export function isPublicIpAddress(address) {
  if (!ipaddr.isValid(address)) return false;
  // process() unwraps IPv4 addresses written in IPv6 form, e.g. ::ffff:127.0.0.1.
  return ipaddr.process(address).range() === "unicast";
}

/**
 * The checks that need no network access: http or https only, no credentials,
 * no custom port, no private IP address and no internal-looking host name.
 * Also used on every redirect target and on the URL PageSpeed ended on.
 *
 * @param {unknown} input The text the merchant entered, or a URL to re-check.
 * @returns {URL} The parsed URL, without its #fragment.
 * @throws {AuditError} INVALID_URL or UNSAFE_URL.
 */
export function parsePublicUrl(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) throw invalidUrl("Enter a storefront URL.");
  if (text.length > MAX_URL_LENGTH) throw invalidUrl("That URL is too long.");

  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalidUrl("Enter a complete URL, such as https://your-store.com.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalidUrl("Only http and https URLs can be audited.");
  }
  if (url.username || url.password) {
    throw invalidUrl("Remove the username and password from the URL.");
  }
  // URL() leaves `port` empty for the default ports 80 and 443.
  if (url.port) {
    throw unsafeUrl("URLs with a custom port cannot be audited.");
  }

  // URL() has already normalised tricks such as http://2130706433 to 127.0.0.1.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const isIpAddress = ipaddr.isValid(host);

  if (isIpAddress && !isPublicIpAddress(host)) {
    throw unsafeUrl();
  }
  if (
    !isIpAddress &&
    (!host.includes(".") ||
      BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix)))
  ) {
    throw unsafeUrl();
  }

  url.hash = "";
  return url;
}

/**
 * A replacement for dns.lookup that refuses names pointing at non-public
 * addresses. Passing it to http.request means the address that was checked is
 * the address that gets connected to, which defeats "DNS rebinding".
 *
 * A name is refused if any one of its addresses is not public.
 *
 * @param {typeof dns.lookup} [lookup] The real resolver; replaced in tests.
 * @returns {Function} A function with dns.lookup's signature. It calls back
 *   with an UNSAFE_URL AuditError for a refused name, or with the resolver's
 *   own error.
 */
export function createGuardedLookup(lookup = dns.lookup) {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (
        addresses.length === 0 ||
        addresses.some(({ address }) => !isPublicIpAddress(address))
      ) {
        return callback(unsafeUrl());
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * Full validation of what the merchant typed: parsePublicUrl plus a DNS check
 * that the name exists and resolves only to public addresses. Does not
 * connect to the site.
 *
 * @param {unknown} input The submitted URL.
 * @param {{ lookup?: typeof dns.lookup }} [options] Replaced in tests.
 * @returns {Promise<string>} The normalised URL.
 * @throws {AuditError} INVALID_URL, UNSAFE_URL, or a retryable NETWORK_ERROR
 *   when DNS did not answer in time.
 */
export async function validatePublicUrl(input, { lookup = dns.lookup } = {}) {
  const url = parsePublicUrl(input);
  const host = url.hostname.replace(/^\[|\]$/g, "");

  if (!ipaddr.isValid(host)) {
    await new Promise((resolve, reject) => {
      createGuardedLookup(lookup)(host, { all: true }, (error) => {
        if (!error) return resolve();
        if (error instanceof AuditError) return reject(error);

        // Same message either way; only a DNS hiccup is worth retrying.
        const temporary = error.code === "EAI_AGAIN";
        reject(
          new AuditError(
            "We could not find that website. Check the address and try again.",
            {
              code: temporary
                ? ERROR_CODES.NETWORK_ERROR
                : ERROR_CODES.INVALID_URL,
              retryable: temporary,
            },
          ),
        );
      });
    });
  }

  return url.href;
}

// Requests only the headers of one URL, without following redirects.
function requestHeaders(url, signal) {
  const client = url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method: "GET",
        lookup: createGuardedLookup(),
        agent: false,
        signal,
        headers: { "user-agent": "KonvertSpeedBooster/1.0", accept: "text/html" },
      },
      (response) => {
        resolve({
          status: response.statusCode,
          location: response.headers.location,
        });
        // The page body is not needed.
        response.destroy();
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/**
 * Follows the page's redirects before auditing it, so that we can:
 * - refuse redirects towards internal destinations,
 * - tell the merchant when the store is password-protected (PageSpeed would
 *   otherwise score the password page as if it were the store), and
 * - report missing or broken pages clearly.
 *
 * Returns the final URL.
 *
 * Makes real requests (headers only, at most 6, within 10 seconds in total),
 * each through the guarded lookup.
 *
 * @param {string} startUrl A URL already accepted by validatePublicUrl.
 * @param {{ send?: Function }} [options] Replaced in tests.
 * @returns {Promise<string>} The URL after the last redirect.
 * @throws {AuditError} PASSWORD_PAGE, PAGE_NOT_FOUND, UPSTREAM_SERVER_ERROR,
 *   TOO_MANY_REDIRECTS, TIMEOUT, NETWORK_ERROR, INVALID_URL or UNSAFE_URL.
 */
export async function checkPageIsReachable(
  startUrl,
  { send = requestHeaders } = {},
) {
  const signal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
  let url = parsePublicUrl(startUrl);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    let response;
    try {
      response = await send(url, signal);
    } catch (error) {
      if (error instanceof AuditError) throw error;
      if (signal.aborted) {
        throw new AuditError("The page took too long to respond.", {
          code: ERROR_CODES.TIMEOUT,
          retryable: true,
        });
      }
      throw new AuditError(
        "We could not connect to that page. Check that it is online and public.",
        {
          code: ERROR_CODES.NETWORK_ERROR,
          retryable: TRANSIENT_NETWORK_CODES.includes(error.code),
        },
      );
    }

    const { status, location } = response;

    if (status >= 300 && status < 400 && location) {
      // Each redirect target gets the same checks as the original URL.
      url = parsePublicUrl(new URL(location, url).href);
      if (url.pathname === "/password") {
        throw new AuditError(
          "This storefront is password-protected, so only the password page could be tested. Remove the password or audit a public page.",
          { code: ERROR_CODES.PASSWORD_PAGE },
        );
      }
      continue;
    }

    // Other 4xx codes (such as 403 or 429) can be bot protection that does not
    // affect PageSpeed, so those are left for PageSpeed to judge.
    if (status === 404 || status === 410 || status >= 500) {
      throw new AuditError(`The page returned an error (HTTP ${status}).`, {
        code:
          status >= 500
            ? ERROR_CODES.UPSTREAM_SERVER_ERROR
            : ERROR_CODES.PAGE_NOT_FOUND,
        retryable: isTransientHttpStatus(status),
      });
    }

    return url.href;
  }

  throw new AuditError("The page redirects too many times.", {
    code: ERROR_CODES.TOO_MANY_REDIRECTS,
  });
}
