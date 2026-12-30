// `npm run jobs:check`: proves the queue works end to end. Adds a
// "system-ping" job and waits up to 20 s for a running worker
// (`npm run worker`) to complete it. Prints no secrets.
import { randomUUID } from "node:crypto";
import { QueueEvents } from "bullmq";
import { QUEUE_NAME, describeRedis, getRedisOptions } from "../app/jobs/config.server.js";
import { createQueue, enqueueJob } from "../app/jobs/queue.server.js";
import { JOB_NAMES } from "../app/jobs/handlers.server.js";
import { jobIdFor } from "../app/jobs/run-job.server.js";

try {
  process.loadEnvFile?.();
} catch {
  // No .env: use the environment.
}

const redis = getRedisOptions();
const queue = createQueue({ redis });
const events = new QueueEvents(QUEUE_NAME, { connection: { ...redis, maxRetriesPerRequest: null } });
let exitCode = 1;
try {
  console.log(`Redis: ${describeRedis(redis)}`);
  await events.waitUntilReady();
  const nonce = randomUUID();
  const { id } = await enqueueJob(JOB_NAMES.SYSTEM_PING, { nonce }, { jobId: jobIdFor("ping", nonce), queue, attempts: 1 });
  console.log(`Queued job ${id}; waiting for a worker...`);
  const job = await queue.getJob(id);
  const result = await job.waitUntilFinished(events, 20_000);
  if (result?.nonce !== nonce) throw new Error("unexpected result");
  console.log(`OK: processed by a worker at ${result.processedAt}`);
  const counts = await queue.getJobCounts("waiting", "active", "delayed", "failed");
  console.log(`Queue counts: ${JSON.stringify(counts)}`);
  exitCode = 0;
} catch (error) {
  console.error(`FAILED: ${error?.code ?? error?.message ?? "unknown error"}`);
  console.error("Is Redis running (docker compose ps) and is `npm run worker` running?");
} finally {
  await Promise.allSettled([queue.close(), events.close()]);
  process.exit(exitCode);
}
