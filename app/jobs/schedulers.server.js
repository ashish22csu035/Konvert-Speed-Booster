/**
 * @file Recurring jobs (T-29, T-30), registered with BullMQ's job
 * schedulers when the worker starts. Schedulers live in Redis (persistent,
 * with its append-only file) and upsertJobScheduler replaces an existing
 * scheduler with the same ID, so restarting the worker — or running two
 * workers — never creates duplicates.
 *
 * Merchant schedules are not BullMQ schedulers: they are rows in MySQL
 * (AuditSchedule) that the "schedule-tick" job checks every few minutes, so
 * they survive Redis being emptied and stay scoped to their shop.
 */
export const RECURRING_JOBS = Object.freeze({
  SCHEDULE_TICK: { name: "schedule-tick", every: 5 * 60 * 1000 },
  RUM_AGGREGATE: { name: "rum-aggregate", every: 60 * 60 * 1000 },
  MONITORING_CLEANUP: { name: "monitoring-cleanup", every: 24 * 60 * 60 * 1000 },
});

/**
 * @param {import("bullmq").Queue} queue
 * @returns {Promise<string[]>} The registered job names.
 */
export async function registerRecurringJobs(queue) {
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
