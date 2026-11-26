import test from "node:test";
import assert from "node:assert/strict";
import {
  checkPageIsReachable,
  createGuardedLookup,
  isPublicIpAddress,
  parsePublicUrl,
  validatePublicUrl,
} from "../app/services/url-safety.server.js";
import { AuditError } from "../app/services/audit-error.server.js";

// A stand-in for dns.lookup that answers with the given addresses.
const resolvesTo =
  (...addresses) =>
  (hostname, options, callback) =>
    callback(
      null,
      addresses.map((address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      })),
    );

test("accepts public http and https URLs and drops the fragment", () => {
  assert.equal(
    parsePublicUrl(" https://shop.example.com/products/a?x=1#top ").href,
    "https://shop.example.com/products/a?x=1",
  );
  assert.equal(parsePublicUrl("http://93.184.216.34/").hostname, "93.184.216.34");
});

test("rejects malformed, unsupported and internal URLs", () => {
  const rejected = [
    "",
    null,
    "not a url",
    "shop.example.com",
    "ftp://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "http://localhost",
    "http://localhost.",
    "http://app.localhost",
    "http://printer.local",
    "http://db.internal",
    "http://intranet",
    "http://127.0.0.1",
    "http://127.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://0.0.0.0",
    "http://10.0.0.5",
    "http://172.16.1.1",
    "http://192.168.1.1",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1",
    "http://[::1]",
    "http://[::]",
    "http://[fe80::1]",
    "http://[fd00::1]",
    "http://[::ffff:127.0.0.1]",
    "http://user:pass@example.com",
    "http://example.com:3306",
    `https://example.com/${"a".repeat(2100)}`,
  ];

  for (const input of rejected) {
    assert.throws(() => parsePublicUrl(input), AuditError, String(input).slice(0, 60));
  }
});

test("classifies IP addresses", () => {
  assert.equal(isPublicIpAddress("8.8.8.8"), true);
  assert.equal(isPublicIpAddress("2606:4700:4700::1111"), true);
  assert.equal(isPublicIpAddress("::ffff:10.0.0.1"), false);
  assert.equal(isPublicIpAddress("nonsense"), false);
});

test("rejects a public-looking name that resolves to a private address", async () => {
  await assert.rejects(
    validatePublicUrl("https://sneaky.example.com", {
      lookup: resolvesTo("93.184.216.34", "127.0.0.1"),
    }),
    /not a public website/,
  );
});

test("accepts a name that resolves only to public addresses", async () => {
  assert.equal(
    await validatePublicUrl("https://shop.example.com", {
      lookup: resolvesTo("93.184.216.34"),
    }),
    "https://shop.example.com/",
  );
});

test("reports a name that does not exist", async () => {
  const lookup = (hostname, options, callback) =>
    callback(Object.assign(new Error("nx"), { code: "ENOTFOUND" }));

  await assert.rejects(
    validatePublicUrl("https://missing.example.com", { lookup }),
    /could not find that website/,
  );
});

test("the connection-time lookup refuses private addresses", async () => {
  const error = await new Promise((resolve) => {
    createGuardedLookup(resolvesTo("10.0.0.1"))("a.example.com", {}, resolve);
  });
  assert.ok(error instanceof AuditError);
});

// `send` stands in for the network request.
const respondWith = (...responses) => {
  const requested = [];
  const send = async (url) => {
    requested.push(url.href);
    return responses[requested.length - 1];
  };
  return { send, requested };
};

test("follows safe redirects and returns the final URL", async () => {
  const { send } = respondWith(
    { status: 301, location: "https://www.example.com/" },
    { status: 200 },
  );
  assert.equal(
    await checkPageIsReachable("https://example.com", { send }),
    "https://www.example.com/",
  );
});

test("never requests a redirect target that is internal", async () => {
  for (const location of ["http://127.0.0.1/admin", "http://169.254.169.254/", "file:///etc/passwd"]) {
    const { send, requested } = respondWith({ status: 302, location });
    await assert.rejects(
      checkPageIsReachable("https://example.com", { send }),
      AuditError,
    );
    assert.equal(requested.length, 1);
  }
});

test("detects password-protected stores", async () => {
  const { send } = respondWith({ status: 302, location: "/password" });
  await assert.rejects(
    checkPageIsReachable("https://shop.example.com", { send }),
    /password-protected/,
  );
});

test("reports missing pages, redirect loops and connection failures", async () => {
  await assert.rejects(
    checkPageIsReachable("https://example.com", respondWith({ status: 404 })),
    /HTTP 404/,
  );
  await assert.rejects(
    checkPageIsReachable("https://example.com", {
      send: async () => ({ status: 302, location: "/again" }),
    }),
    /too many times/,
  );
  await assert.rejects(
    checkPageIsReachable("https://example.com", {
      send: async () => {
        throw new Error("ECONNREFUSED");
      },
    }),
    /could not connect/,
  );
});
