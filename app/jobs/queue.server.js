/**
 * @file The producer side of background jobs (T-11), used by the web app.
 *
 * The web process only adds jobs; it never runs them. Jobs are processed by
 * the separate worker process (app/jobs/worker.js, `npm run worker`). When
 * Redis is unreachable, adding a job fails within a few seconds with
 * QUEUE_UNAVAILABLE instead of hanging the request.
 */
import { Queue } from "bullmq";
import { AuditError, ERROR_CODES } from "../services/audit-error.server.js";
import { DEFAULT_JOB_OPTIONS, QUEUE_NAME, getRedisOptions } from "./config.server.js";
import { JOB_ID_PATTERN } from "./run-job.server.js";

const ENQUEUE_TIMEOUT_MS = 5_000;

/**
 * Creates a Queue for producers. Exported for tests and scripts; the web
 * app uses getQueue.
 *
 * @param {{ redis?: object, prefix?: string }} [options] `redis` overrides
 *   the environment's connection settings; `prefix` namespaces keys (tests).
 * @returns {Queue}
 */
export function createQueue({ redis = getRedisOptions(), prefix } = {}) {
  return new Queue(QUEUE_NAME, {
    connection: {
      ...redis,
      // Fail fast in a web request instead of queueing commands while Redis
      // is down.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 3_000,
    },
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
    ...(prefix && { prefix }),
  });
}

// One Queue per process. Development hot reloading re-runs this module, so
// the instance is cached globally (as db.server.js does for Prisma).
function getQueue() {
  if (!global.konvertQueue) {
    global.konvertQueue = createQueue();
    // Connection errors surface through enqueueJob; this only stops Node from
    // treating an unhandled "error" event as fatal.
    global.konvertQueue.on("error", () => {});
  }
  return global.konvertQueue;
}

/**
 * Adds a job. If a job with the same `jobId` already exists (waiting,
 * active, delayed, or finished and not yet removed), BullMQ keeps the
 * existing job and no duplicate is created.
 *
 * @param {string} name A key of handlers (handlers.server.js).
 * @param {object} data Small and serialisable: IDs, never tokens, passwords
 *   or customer data.
 * @param {{ jobId: string, queue?: Queue, attempts?: number }} options
 *   `jobId` is required (see jobIdFor) so retried requests cannot create
 *   duplicates.
 * @returns {Promise<{ id: string, duplicate: boolean }>} `duplicate` is true
 *   when a job with this ID already existed.
 * @throws {AuditError} QUEUE_UNAVAILABLE (retryable) when Redis cannot be
 *   reached in time.
 */
export async function enqueueJob(name, data, { jobId, queue = getQueue(), attempts } = {}) {
  if (!JOB_ID_PATTERN.test(jobId ?? "")) throw new Error("enqueueJob needs a valid jobId.");

  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ENQUEUE_TIMEOUT_MS);
    });
    const existing = await Promise.race([queue.getJob(jobId), timeout]);
    if (existing) return { id: existing.id, duplicate: true };
    const job = await Promise.race([
      queue.add(name, data, { jobId, ...(attempts && { attempts }) }),
      timeout,
    ]);
    return { id: job.id, duplicate: false };
  } catch (error) {
    if (error instanceof AuditError) throw error;
    // The original error may contain host details; it is not passed on.
    throw new AuditError("The background job service is unavailable. Try again shortly.", {
      code: ERROR_CODES.QUEUE_UNAVAILABLE,
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}
