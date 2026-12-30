// T-12: progress text and the audit job handler, without a database.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AUDIT_MAX_ATTEMPTS,
  describeProgress,
  isActiveStatus,
  SLOW_QUEUE_MS,
} from "../app/audits/progress.js";
import { createHandlers, JOB_NAMES } from "../app/jobs/handlers.server.js";
import { runJob } from "../app/jobs/run-job.server.js";
import { DEFAULT_JOB_OPTIONS } from "../app/jobs/config.server.js";
import { STATUS_BADGES } from "../app/audits/format.js";

test("only QUEUED and RUNNING count as active", () => {
  assert.equal(isActiveStatus("QUEUED"), true);
  assert.equal(isActiveStatus("RUNNING"), true);
  assert.equal(isActiveStatus("COMPLETED"), false);
  assert.equal(isActiveStatus("FAILED"), false);
  assert.equal(isActiveStatus(undefined), false);
});

test("every status has a badge", () => {
  for (const status of ["QUEUED", "RUNNING", "COMPLETED", "FAILED"]) assert.ok(STATUS_BADGES[status]);
});

test("progress text follows the audit's state", () => {
  const now = Date.parse("2026-12-18T10:00:30Z");
  const created = "2026-12-18T10:00:00Z";
  assert.equal(describeProgress({ status: "COMPLETED" }, now), null);
  assert.match(describeProgress({ status: "QUEUED", attempts: 0, createdAt: created }, now), /^Queued/);
  assert.match(
    describeProgress({ status: "QUEUED", attempts: 0, createdAt: new Date(now - SLOW_QUEUE_MS - 1000) }, now),
    /worker may not be running/,
  );
  assert.match(describeProgress({ status: "QUEUED", attempts: 1, createdAt: created }, now), /tried again/);
  assert.match(describeProgress({ status: "RUNNING", attempts: 1, startedAt: created }, now), /30 s so far/);
  assert.match(
    describeProgress({ status: "RUNNING", attempts: 2, startedAt: created }, now),
    new RegExp(`attempt 2 of ${AUDIT_MAX_ATTEMPTS}`),
  );
  // On the server (now = null) no times are shown, so hydration matches.
  assert.doesNotMatch(describeProgress({ status: "RUNNING", attempts: 1, startedAt: created }, null), /so far/);
});

test("audits use the same number of attempts as the queue default", () => {
  assert.equal(AUDIT_MAX_ATTEMPTS, DEFAULT_JOB_OPTIONS.attempts);
});

test("the audit handler refuses to run without a database client", async () => {
  const job = { id: "audit-x", name: JOB_NAMES.AUDIT_RUN, data: { auditId: "x" }, attemptsMade: 0, opts: { attempts: 3 } };
  await assert.rejects(runJob(job, createHandlers()), { name: "UnrecoverableError" });
});

test("the audit handler passes the attempt number and the worker's API key", async () => {
  const seen = [];
  const db = {
    auditRun: {
      update: async ({ where, data }) => {
        seen.push({ where, data });
        return { id: "a1", requestedUrl: "https://shop.example.com/", device: "DESKTOP" };
      },
    },
  };
  const steps = {
    validatePublicUrl: async (url) => url,
    checkPageIsReachable: async (url) => url,
    fetchPageSpeed: async ({ strategy, apiKey }) => {
      seen.push({ strategy, apiKey });
      throw Object.assign(new Error("boom"), { name: "Error" });
    },
  };
  const handlers = createHandlers({ db, getApiKey: () => "worker-key", steps });
  const job = { id: "audit-a1", name: JOB_NAMES.AUDIT_RUN, data: { auditId: "a1" }, attemptsMade: 1, opts: { attempts: 3 } };
  const original = console.error;
  console.error = () => {};
  try {
    await assert.rejects(runJob(job, handlers), { name: "UnrecoverableError" });
  } finally {
    console.error = original;
  }
  assert.deepEqual(seen.find((entry) => entry.strategy), { strategy: "desktop", apiKey: "worker-key" });
  // Claimed first: RUNNING with the attempt counted.
  assert.equal(seen[0].data.status, "RUNNING");
  assert.deepEqual(seen[0].data.attempts, { increment: 1 });
});
