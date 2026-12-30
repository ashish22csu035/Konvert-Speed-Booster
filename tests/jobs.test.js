// T-11: queue configuration, retry decisions and fail-fast behaviour,
// without a Redis server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { UnrecoverableError } from "bullmq";

import { describeRedis, getRedisOptions } from "../app/jobs/config.server.js";
import { jobIdFor, runJob } from "../app/jobs/run-job.server.js";
import { createQueue, enqueueJob } from "../app/jobs/queue.server.js";
import { createHandlers, JOB_NAMES } from "../app/jobs/handlers.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";

test("reads Redis settings from the environment with safe defaults", () => {
  assert.deepEqual(getRedisOptions({}), { host: "127.0.0.1", port: 6379, db: 0 });
  assert.deepEqual(
    getRedisOptions({ REDIS_HOST: "redis", REDIS_PORT: "6380", REDIS_PASSWORD: "s3cret", REDIS_DB: "2" }),
    { host: "redis", port: 6380, db: 2, password: "s3cret" },
  );
  assert.throws(() => getRedisOptions({ REDIS_PORT: "abc" }), /REDIS_PORT/);
  assert.throws(() => getRedisOptions({ REDIS_DB: "16" }), /REDIS_DB/);
});

test("the loggable description never contains the password", () => {
  const text = describeRedis(getRedisOptions({ REDIS_PASSWORD: "s3cret" }));
  assert.equal(text.includes("s3cret"), false);
  assert.match(text, /password set/);
});

test("job IDs are deterministic and BullMQ-safe", () => {
  assert.equal(jobIdFor("audit", "ckabc123"), "audit-ckabc123");
  assert.equal(jobIdFor("audit", "ckabc123"), jobIdFor("audit", "ckabc123"));
  assert.throws(() => jobIdFor("audit:1"));
  assert.throws(() => jobIdFor("123"));
});

const handlers = createHandlers();
const job = (name, data = {}) => ({ id: "j1", name, data, attemptsMade: 0 });

test("a successful handler's result is returned", async () => {
  const result = await runJob(job(JOB_NAMES.SYSTEM_PING, { nonce: "n" }), handlers);
  assert.equal(result.ok, true);
  assert.equal(result.nonce, "n");
});

test("unknown job names fail permanently", async () => {
  await assert.rejects(runJob(job("nope"), handlers), UnrecoverableError);
  await assert.rejects(runJob(job("toString"), handlers), UnrecoverableError);
});

test("retryable errors are rethrown so BullMQ retries", async () => {
  const failing = {
    work: async () => {
      throw new AuditError("busy", { code: ERROR_CODES.RATE_LIMITED, retryable: true });
    },
  };
  await assert.rejects(runJob(job("work"), failing), (error) => {
    assert.equal(error instanceof UnrecoverableError, false);
    assert.equal(error.code, ERROR_CODES.RATE_LIMITED);
    return true;
  });
});

test("non-retryable and unknown errors stop retries", async () => {
  const permanent = {
    work: async () => {
      throw new AuditError("bad url", { code: ERROR_CODES.INVALID_URL });
    },
  };
  await assert.rejects(runJob(job("work"), permanent), (error) => {
    assert.ok(error instanceof UnrecoverableError);
    assert.equal(error.code, ERROR_CODES.INVALID_URL);
    return true;
  });
  const crash = {
    work: async () => {
      throw new Error("SELECT * FROM secret_table at 10.0.0.5");
    },
  };
  await assert.rejects(runJob(job("work"), crash), (error) => {
    assert.ok(error instanceof UnrecoverableError);
    // The original message (which may hold internal details) is dropped.
    assert.equal(error.message.includes("secret_table"), false);
    return true;
  });
});

test("enqueueJob requires a job ID", async () => {
  await assert.rejects(enqueueJob(JOB_NAMES.SYSTEM_PING, {}, { jobId: "bad:id", queue: {} }), /valid jobId/);
});

test("enqueueJob fails fast with QUEUE_UNAVAILABLE when Redis is unreachable", async () => {
  // Port 1 on localhost: nothing listens there.
  const queue = createQueue({ redis: { host: "127.0.0.1", port: 1, db: 0 } });
  queue.on("error", () => {});
  const started = Date.now();
  try {
    await assert.rejects(
      enqueueJob(JOB_NAMES.SYSTEM_PING, {}, { jobId: "ping-unreachable", queue }),
      (error) => {
        assert.equal(error.code, ERROR_CODES.QUEUE_UNAVAILABLE);
        assert.equal(error.retryable, true);
        return true;
      },
    );
    assert.ok(Date.now() - started < 8_000, "fails within the timeout");
  } finally {
    await queue.close().catch(() => {});
  }
});
