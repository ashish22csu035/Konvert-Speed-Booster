// Protects against server-side request forgery (SSRF): a merchant types a URL
// and our server connects to it, so it must never reach our own machine, our
// private network or a cloud metadata service.
//
// Checking the text of the URL is not enough, because a public-looking name can
// resolve to a private address, and a public page can redirect to one. So the
// addresses behind every name are checked, including on each redirect.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import ipaddr from "ipaddr.js";
import { AuditError } from "./audit-error.server.js";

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
const NOT_PUBLIC_MESSAGE =
  "That address is not a public website. Enter your storefront's public URL.";

// "unicast" is what ipaddr.js calls ordinary public addresses. Everything else
// (private, loopback, link-local, reserved, ...) is rejected.
export function isPublicIpAddress(address) {
  if (!ipaddr.isValid(address)) return false;
  // process() unwraps IPv4 addresses written in IPv6 form, e.g. ::ffff:127.0.0.1.
  return ipaddr.process(address).range() === "unicast";
}

// Checks that need no network access. Returns a parsed URL.
export function parsePublicUrl(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) throw new AuditError("Enter a storefront URL.");
  if (text.length > MAX_URL_LENGTH) throw new AuditError("That URL is too long.");

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new AuditError(
      "Enter a complete URL, such as https://your-store.com.",
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AuditError("Only http and https URLs can be audited.");
  }
  if (url.username || url.password) {
    throw new AuditError("Remove the username and password from the URL.");
  }
  // URL() leaves `port` empty for the default ports 80 and 443.
  if (url.port) {
    throw new AuditError("URLs with a custom port cannot be audited.");
  }

  // URL() has already normalised tricks such as http://2130706433 to 127.0.0.1.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const isIpAddress = ipaddr.isValid(host);

  if (isIpAddress && !isPublicIpAddress(host)) {
    throw new AuditError(NOT_PUBLIC_MESSAGE);
  }
  if (
    !isIpAddress &&
    (!host.includes(".") ||
      BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix)))
  ) {
    throw new AuditError(NOT_PUBLIC_MESSAGE);
  }

  url.hash = "";
  return url;
}

// A replacement for dns.lookup that refuses names pointing at non-public
// addresses. Passing it to http.request means the address that was checked is
// the address that gets connected to, which defeats "DNS rebinding".
export function createGuardedLookup(lookup = dns.lookup) {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (
        addresses.length === 0 ||
        addresses.some(({ address }) => !isPublicIpAddress(address))
      ) {
        return callback(new AuditError(NOT_PUBLIC_MESSAGE));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// Full validation of what the merchant typed, including a DNS check.
export async function validatePublicUrl(input, { lookup = dns.lookup } = {}) {
  const url = parsePublicUrl(input);
  const host = url.hostname.replace(/^\[|\]$/g, "");

  if (!ipaddr.isValid(host)) {
    await new Promise((resolve, reject) => {
      createGuardedLookup(lookup)(host, { all: true }, (error) => {
        if (!error) return resolve();
        reject(
          error instanceof AuditError
            ? error
            : new AuditError(
                "We could not find that website. Check the address and try again.",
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
      throw new AuditError(
        signal.aborted
          ? "The page took too long to respond."
          : "We could not connect to that page. Check that it is online and public.",
      );
    }

    const { status, location } = response;

    if (status >= 300 && status < 400 && location) {
      // Each redirect target gets the same checks as the original URL.
      url = parsePublicUrl(new URL(location, url).href);
      if (url.pathname === "/password") {
        throw new AuditError(
          "This storefront is password-protected, so only the password page could be tested. Remove the password or audit a public page.",
        );
      }
      continue;
    }

    // Other 4xx codes (such as 403 or 429) can be bot protection that does not
    // affect PageSpeed, so those are left for PageSpeed to judge.
    if (status === 404 || status === 410 || status >= 500) {
      throw new AuditError(`The page returned an error (HTTP ${status}).`);
    }

    return url.href;
  }

  throw new AuditError("The page redirects too many times.");
}
