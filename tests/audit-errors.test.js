// Every kind of failure must get the right code and retry flag, with a message
// that leaks nothing. No network, database or API key is needed.
import test from "node:test";
import assert from "node:assert/strict";
import {
  AuditError,
  classifyError,
  ERROR_CODES,
} from "../app/services/audit-error.server.js";
import { fetchPageSpeed } from "../app/services/pagespeed.server.js";
import { parsePageSpeedResponse } from "../app/services/psi-report.server.js";
import { runAudit } from "../app/services/run-audit.server.js";
import {
  checkPageIsReachable,
  createGuardedLookup,
  parsePublicUrl,
  validatePublicUrl,
} from "../app/services/url-safety.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const SECRET = "secret-test-key";
const withCode = (code) => Object.assign(new Error(SECRET), { code });

// Checks the classification and that the message does not repeat a secret.
const classified = (code, retryable) => (error) => {
  assert.equal(error.name, "AuditError");
  assert.equal(error.code, code);
  assert.equal(error.retryable, retryable);
  assert.equal(error.message.includes(SECRET), false);
  return true;
};

const psi = (fetchImpl, apiKey = SECRET) =>
  fetchPageSpeed({
    url: "https://shop.example.com/",
    strategy: "mobile",
    apiKey,
    fetchImpl,
  });
const respond = (status, body = {}) => async () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const failWith = (error) => async () => {
  throw error;
};

test("PageSpeed timeouts and network failures are retryable", async () => {
  await assert.rejects(
    psi(failWith(new DOMException(SECRET, "TimeoutError"))),
    classified(ERROR_CODES.TIMEOUT, true),
  );
  await assert.rejects(
    psi(failWith(new TypeError(`fetch failed ${SECRET}`))),
    classified(ERROR_CODES.NETWORK_ERROR, true),
  );
  // The connection drops while the answer is still arriving.
  await assert.rejects(
    psi(async () => ({ ok: true, status: 200, json: failWith(new TypeError("terminated")) })),
    classified(ERROR_CODES.NETWORK_ERROR, true),
  );
});

test("PageSpeed HTTP statuses are classified", async () => {
  const cases = [
    [429, ERROR_CODES.RATE_LIMITED, true],
    [500, ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [502, ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [503, ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [504, ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [501, ERROR_CODES.UPSTREAM_SERVER_ERROR, false],
    [400, ERROR_CODES.PAGE_NOT_ANALYSABLE, false],
    [404, ERROR_CODES.UPSTREAM_REJECTED, false],
  ];

  for (const [status, code, retryable] of cases) {
    await assert.rejects(
      psi(respond(status, { error: { message: `upstream ${SECRET}` } })),
      classified(code, retryable),
      `HTTP ${status}`,
    );
  }
});

test("a missing, rejected or malformed API key is not retryable", async () => {
  const expected = classified(ERROR_CODES.CONFIGURATION_ERROR, false);
  await assert.rejects(psi(respond(200), ""), expected);
  await assert.rejects(psi(respond(200), "two words"), expected);
  await assert.rejects(
    psi(respond(400, { error: { message: "API key not valid." } })),
    expected,
  );
  await assert.rejects(psi(respond(401)), expected);
  await assert.rejects(psi(respond(403)), expected);
});

test("unusable PageSpeed results are not retryable", async () => {
  await assert.rejects(
    psi(respond(200, "not json")),
    classified(ERROR_CODES.INVALID_RESPONSE, false),
  );
  assert.throws(
    () => parsePageSpeedResponse({}),
    classified(ERROR_CODES.INVALID_RESPONSE, false),
  );
  assert.throws(
    () => parsePageSpeedResponse({ lighthouseResult: { runtimeError: { code: "NO_FCP" } } }),
    classified(ERROR_CODES.PAGE_NOT_ANALYSABLE, false),
  );
});

test("invalid and unsafe URLs are not retryable", () => {
  for (const url of ["", "not a url", "ftp://example.com", "https://a:b@example.com"]) {
    assert.throws(() => parsePublicUrl(url), classified(ERROR_CODES.INVALID_URL, false), url);
  }
  for (const url of ["http://127.0.0.1", "http://169.254.169.254", "http://db.internal", "http://example.com:3306"]) {
    assert.throws(() => parsePublicUrl(url), classified(ERROR_CODES.UNSAFE_URL, false), url);
  }
});

test("DNS failures are retryable only when temporary", async () => {
  const resolve = (lookup) => validatePublicUrl("https://shop.example.com", { lookup });
  const failing = (code) => (host, options, callback) => callback(withCode(code));

  await assert.rejects(resolve(failing("ENOTFOUND")), classified(ERROR_CODES.INVALID_URL, false));
  await assert.rejects(resolve(failing("EAI_AGAIN")), classified(ERROR_CODES.NETWORK_ERROR, true));

  const privateAddress = (host, options, callback) =>
    callback(null, [{ address: "10.0.0.1", family: 4 }]);
  const error = await new Promise((done) =>
    createGuardedLookup(privateAddress)("a.example.com", {}, done),
  );
  classified(ERROR_CODES.UNSAFE_URL, false)(error);
});

test("problems found while checking the page are classified", async () => {
  const check = (send) => checkPageIsReachable("https://shop.example.com", { send });
  const status = (value, location) => async () => ({ status: value, location });

  const cases = [
    [status(302, "/password"), ERROR_CODES.PASSWORD_PAGE, false],
    [status(302, "http://127.0.0.1/"), ERROR_CODES.UNSAFE_URL, false],
    [status(302, "/again"), ERROR_CODES.TOO_MANY_REDIRECTS, false],
    [status(404), ERROR_CODES.PAGE_NOT_FOUND, false],
    [status(410), ERROR_CODES.PAGE_NOT_FOUND, false],
    [status(503), ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [status(501), ERROR_CODES.UPSTREAM_SERVER_ERROR, false],
    [failWith(withCode("ECONNRESET")), ERROR_CODES.NETWORK_ERROR, true],
    [failWith(withCode("CERT_HAS_EXPIRED")), ERROR_CODES.NETWORK_ERROR, false],
  ];

  for (const [send, code, retryable] of cases) {
    await assert.rejects(check(send), classified(code, retryable), code);
  }
});

test("a slow page check is a retryable timeout", async (t) => {
  // Replaces the 10-second timer with a signal that has already expired.
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());

  await assert.rejects(
    checkPageIsReachable("https://shop.example.com", {
      send: failWith(withCode("ABORT_ERR")),
    }),
    classified(ERROR_CODES.TIMEOUT, true),
  );
});

test("database and unexpected errors lose their details", () => {
  const prisma = (name, fields) => Object.assign(new Error(SECRET), { name }, fields);

  classified(ERROR_CODES.DATABASE_ERROR, true)(
    classifyError(prisma("PrismaClientInitializationError", { errorCode: "P1001" })),
  );
  classified(ERROR_CODES.DATABASE_ERROR, true)(
    classifyError(prisma("PrismaClientKnownRequestError", { code: "P2024" })),
  );
  classified(ERROR_CODES.DATABASE_ERROR, false)(
    classifyError(prisma("PrismaClientKnownRequestError", { code: "P2002" })),
  );
  classified(ERROR_CODES.INTERNAL_ERROR, false)(classifyError(new Error(SECRET)));
  classified(ERROR_CODES.INTERNAL_ERROR, false)(classifyError(null));

  const original = new AuditError("Safe", { code: ERROR_CODES.TIMEOUT, retryable: true });
  assert.equal(classifyError(original), original);
});

// Just enough of Prisma for runAudit, so this runs without a database.
const fakeDb = (saved) => ({
  shop: { upsert: async () => ({ id: "shop-1" }) },
  auditRun: {
    updateMany: async () => {},
    count: async () => 0,
    aggregate: async () => ({ _sum: { psiRequests: 0 } }),
    findMany: async () => [],
    create: async () => ({ id: "audit-1" }),
    // Records outcome updates; the PageSpeed request counter (T-16 quota)
    // is checked separately below.
    update: async ({ data }) => {
      if ("psiRequests" in data) saved.requests = (saved.requests ?? 0) + 1;
      else saved.push(data);
    },
  },
});

test("a failed audit is saved and logged without secrets, and not retried", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const cases = [
    [new Error(`password=${SECRET}`), "code=INTERNAL_ERROR retryable=false type=Error"],
    [
      new AuditError("PageSpeed took too long to respond. Try again.", {
        code: ERROR_CODES.TIMEOUT,
        retryable: true,
      }),
      "code=TIMEOUT retryable=true",
    ],
  ];

  for (const [thrown, expectedLog] of cases) {
    const saved = [];
    let calls = 0;
    const result = await runAudit({
      db: fakeDb(saved),
      shopDomain: "a.myshopify.com",
      url: "https://shop.example.com/",
      device: "mobile",
      apiKey: SECRET,
      steps: {
        validatePublicUrl: async (url) => url,
        checkPageIsReachable: async (url) => url,
        fetchPageSpeed: async () => {
          calls += 1;
          throw thrown;
        },
      },
    });

    assert.deepEqual(result, { auditId: "audit-1" });
    assert.equal(calls, 1);
    assert.equal(saved.requests, 1, "the request sent to Google is counted");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].status, "FAILED");
    assert.equal(saved[0].errorMessage.includes(SECRET), false);

    const line = log.mock.calls.at(-1).arguments.join(" ");
    assert.equal(line, `Audit audit-1 failed: ${expectedLog}`);
  }
});

test("a successful audit logs no failure", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const saved = [];
  await runAudit({
    db: fakeDb(saved),
    shopDomain: "a.myshopify.com",
    url: "https://shop.example.com/",
    device: "mobile",
    apiKey: SECRET,
    steps: {
      validatePublicUrl: async (url) => url,
      checkPageIsReachable: async (url) => url,
      fetchPageSpeed: async () => mockPsiResponse(),
    },
  });

  assert.equal(saved[0].status, "COMPLETED");
  assert.equal(log.mock.callCount(), 0);
});
