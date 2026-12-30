/**
 * @file Redis connection settings and queue defaults for background jobs
 * (T-11). Read from environment variables only; the password is never logged
 * or returned in error messages.
 *
 * Redis holds only the job queue. MySQL (Prisma) stays the application
 * database: jobs carry IDs, and handlers read and write records through
 * Prisma.
 */

/** The queue every job goes through. One queue keeps ordering simple. */
export const QUEUE_NAME = "konvert-jobs";

/**
 * Retry and retention defaults for every job. A job's own options may
 * override them when enqueued.
 *
 * - attempts: tries in total, including the first. Only errors classified as
 *   retryable are tried again (see run-job.server.js).
 * - backoff: 30 s, then 60 s, ... between tries.
 * - removeOnComplete / removeOnFail: finished jobs are kept for a while for
 *   troubleshooting, then removed so Redis does not grow without limit.
 */
export const DEFAULT_JOB_OPTIONS = Object.freeze({
  attempts: 3,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
  removeOnFail: { age: 30 * 24 * 3600, count: 5000 },
});

/** How long the worker waits for running jobs on shutdown (an audit can take 80 s). */
export const SHUTDOWN_TIMEOUT_MS = 90_000;

function readInteger(value, fallback, { min, max, name }) {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return number;
}

/**
 * ioredis options from the environment.
 *
 * @param {Record<string, string | undefined>} [env] Defaults to process.env.
 * @returns {{ host: string, port: number, password?: string, db: number }}
 * @throws {Error} When REDIS_PORT or REDIS_DB is not a valid number. The
 *   message never contains the password.
 */
export function getRedisOptions(env = process.env) {
  const options = {
    host: env.REDIS_HOST?.trim() || "127.0.0.1",
    port: readInteger(env.REDIS_PORT, 6379, { min: 1, max: 65535, name: "REDIS_PORT" }),
    db: readInteger(env.REDIS_DB, 0, { min: 0, max: 15, name: "REDIS_DB" }),
  };
  if (env.REDIS_PASSWORD) options.password = env.REDIS_PASSWORD;
  return options;
}

/**
 * A description of the connection that is safe to log: host, port and
 * database, and whether a password is set, but not the password itself.
 *
 * @param {{ host: string, port: number, db: number, password?: string }} options
 * @returns {string}
 */
export function describeRedis(options) {
  return `redis://${options.host}:${options.port}/${options.db} (password ${options.password ? "set" : "not set"})`;
}
