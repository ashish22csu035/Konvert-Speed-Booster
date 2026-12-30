/**
 * @file Runs one job with its handler and decides whether a failure may be
 * retried (T-11). Pure apart from the handler it calls; used by the worker.
 *
 * Retries follow the `retryable` flag of the existing error classification
 * (services/audit-error.server.js): a retryable failure is thrown again, so
 * BullMQ tries the job later with backoff; anything else is wrapped in
 * BullMQ's UnrecoverableError, which ends the job without further tries.
 */
import { UnrecoverableError } from "bullmq";
import { classifyError } from "../services/audit-error.server.js";

/**
 * Pattern for job IDs chosen by callers. BullMQ refuses ":" in custom IDs
 * and treats a whole number as its own ID format, so IDs must start with a
 * letter.
 */
export const JOB_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

/**
 * Builds a deterministic job ID from parts, e.g. ("audit", auditRunId) →
 * "audit-ckx...". The same parts always give the same ID, which is how
 * duplicate jobs are prevented: BullMQ ignores a job whose ID already exists.
 *
 * @param {...string} parts
 * @returns {string}
 * @throws {Error} When the result is not a valid job ID.
 */
export function jobIdFor(...parts) {
  const id = parts.map(String).join("-");
  if (!JOB_ID_PATTERN.test(id)) throw new Error("Invalid job ID.");
  return id;
}

/**
 * Runs a BullMQ job with the handler registered for its name.
 *
 * @param {{ id?: string, name: string, data: unknown, attemptsMade: number }} job
 * @param {Record<string, (data: unknown, job: object) => Promise<unknown>>} handlers
 * @returns {Promise<unknown>} The handler's result (stored by BullMQ; keep it small).
 * @throws {UnrecoverableError} For unknown job names and non-retryable failures.
 * @throws {Error} The classified, retryable error, so BullMQ retries.
 */
export async function runJob(job, handlers) {
  const handler = Object.hasOwn(handlers, job.name) ? handlers[job.name] : null;
  if (!handler) {
    throw new UnrecoverableError(`No handler for job type "${String(job.name).slice(0, 60)}".`);
  }

  try {
    return await handler(job.data, job);
  } catch (error) {
    if (error instanceof UnrecoverableError) throw error;
    const classified = classifyError(error);
    if (!classified.retryable) {
      const permanent = new UnrecoverableError(classified.message);
      permanent.code = classified.code;
      throw permanent;
    }
    throw classified;
  }
}
