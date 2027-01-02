/**
 * @file Recurring jobs, registered with BullMQ's job schedulers when the
 * worker starts. Schedulers live in Redis (persistent, with its append-only
 * file) and upsertJobScheduler replaces an existing scheduler with the same
 * ID, so restarting the worker — or running two workers — never creates
 * duplicates.
 */
export const RECURRING_JOBS = Object.freeze({
  FIELD_DATA_CLEANUP: { name: "field-data-cleanup", every: 24 * 60 * 60 * 1000 },
});

/**
 * Schedulers registered by earlier versions (real-user monitoring and
 * scheduled audits, both removed). They survive in Redis, so a worker
 * deletes them at start-up; otherwise they would keep adding jobs that no
 * handler runs.
 */
export const RETIRED_JOB_SCHEDULERS = Object.freeze(["schedule-tick", "rum-aggregate", "monitoring-cleanup"]);

/**
 * @param {import("bullmq").Queue} queue
 * @returns {Promise<string[]>} The registered job names.
 */
export async function registerRecurringJobs(queue) {
  for (const id of RETIRED_JOB_SCHEDULERS) await queue.removeJobScheduler(id);
  const names = [];
  for (const job of Object.values(RECURRING_JOBS)) {
    await queue.upsertJobScheduler(
      job.name,
      { every: job.every },
      // One attempt each: the next run comes soon anyway.
      { name: job.name, data: {}, opts: { attempts: 1, removeOnComplete: { count: 50 }, removeOnFail: { count: 200 } } },
    );
    names.push(job.name);
  }
  return names;
}
