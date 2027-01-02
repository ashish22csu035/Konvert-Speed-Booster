/* eslint-env node */
/**
 * @file The background worker process (T-11): `npm run worker`.
 *
 * Runs separately from the Shopify web app. It takes jobs from the Redis
 * queue, runs them through runJob (retry rules) and the handler registry,
 * and shuts down gracefully:
 *
 * - SIGINT / SIGTERM: stop taking new jobs, wait up to SHUTDOWN_TIMEOUT_MS
 *   for running jobs, close Redis, exit 0.
 * - A second signal, or the timeout: exit 1 immediately. A job interrupted
 *   this way is not lost: BullMQ notices its lock has expired ("stalled")
 *   and gives it to the next worker.
 *
 * Logs contain job IDs, names, attempts and error codes only — never job
 * data, tokens or the Redis password.
 */
import { pathToFileURL } from "node:url";
import { Worker } from "bullmq";
import {
  QUEUE_NAME,
  SHUTDOWN_TIMEOUT_MS,
  describeRedis,
  getRedisOptions,
} from "./config.server.js";
import { createHandlers } from "./handlers.server.js";
import { runJob } from "./run-job.server.js";
import { createQueue } from "./queue.server.js";
import { registerRecurringJobs } from "./schedulers.server.js";
import { startHeartbeat } from "./heartbeat.server.js";

/**
 * Creates a worker. Exported for tests; the process entry below uses it.
 *
 * @param {{ redis?: object, prefix?: string, handlers?: object,
 *   concurrency?: number, log?: (line: string) => void }} [options]
 * @returns {Worker}
 */
export function createWorker({
  redis = getRedisOptions(),
  prefix,
  handlers = createHandlers(),
  concurrency = 2,
  log = (line) => console.log(line),
} = {}) {
  const worker = new Worker(QUEUE_NAME, (job) => runJob(job, handlers), {
    // BullMQ requires unlimited retries per command on worker connections,
    // so a short Redis outage pauses the worker instead of crashing it.
    connection: { ...redis, maxRetriesPerRequest: null },
    concurrency,
    // A job whose worker died is retried once as "stalled", then failed.
    maxStalledCount: 1,
    ...(prefix && { prefix }),
  });

  worker.on("completed", (job) => log(`[worker] job ${job.id} (${job.name}) completed`));
  worker.on("failed", (job, error) => {
    if (!job) return;
    const final = error?.name === "UnrecoverableError" || job.attemptsMade >= (job.opts.attempts ?? 1);
    log(
      `[worker] job ${job.id} (${job.name}) failed on attempt ${job.attemptsMade}` +
        ` code=${error?.code ?? "UNKNOWN"} ${final ? "final" : "will retry"}`,
    );
  });
  worker.on("error", (error) => log(`[worker] connection error: ${error?.code ?? error?.name ?? "unknown"}`));
  return worker;
}

/**
 * Closes the worker, waiting for running jobs up to `timeoutMs`.
 *
 * @param {Worker} worker
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} True when it closed in time.
 */
export async function closeWorker(worker, timeoutMs = SHUTDOWN_TIMEOUT_MS) {
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([worker.close().then(() => true), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  // Local development reads .env; in production the platform sets variables.
  try {
    process.loadEnvFile?.();
  } catch {
    // No .env file: rely on the environment.
  }

  // Imported after .env is loaded, so Prisma sees DATABASE_URL.
  const { default: db } = await import("../db.server.js");
  const redis = getRedisOptions();
  const worker = createWorker({ redis, handlers: createHandlers({ db }) });
  await worker.waitUntilReady();
  console.log(`[worker] started, queue "${QUEUE_NAME}" on ${describeRedis(redis)}`);

  // Recurring jobs (field data cleanup). Idempotent.
  const queue = createQueue({ redis });
  // ioredis reconnects by itself; the worker logs connection errors.
  queue.on("error", () => {});
  try {
    await queue.waitUntilReady();
    const names = await registerRecurringJobs(queue);
    console.log(`[worker] recurring jobs: ${names.join(", ")}`);
  } catch (error) {
    console.error(`[worker] recurring jobs not registered: ${error?.code ?? error?.name ?? "unknown"}`);
  }

  // For the container's health check (healthcheck.js); off unless the file is
  // named in the environment.
  const stopHeartbeat = startHeartbeat({
    file: process.env.WORKER_HEARTBEAT_FILE,
    check: async () => {
      if (!worker.isRunning()) throw new Error("The worker is not running.");
      await Promise.all([queue.getJobCounts("active"), db.$queryRaw`SELECT 1`]);
    },
  });

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) {
      console.log(`[worker] ${signal} again, exiting now`);
      process.exit(1);
    }
    stopping = true;
    console.log(`[worker] ${signal} received, finishing running jobs (up to ${SHUTDOWN_TIMEOUT_MS / 1000} s)`);
    stopHeartbeat();
    const closed = await closeWorker(worker);
    await queue.close().catch(() => {});
    await db.$disconnect().catch(() => {});
    console.log(closed ? "[worker] stopped" : "[worker] timed out waiting for jobs, exiting");
    process.exit(closed ? 0 : 1);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

// Run only when started directly (`node app/jobs/worker.js`), not when
// imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[worker] could not start: ${error?.code ?? error?.message ?? "unknown error"}`);
    process.exit(1);
  });
}
