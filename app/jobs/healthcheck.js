/* eslint-env node */
// Docker health check of the worker container: exits 0 while the running
// worker keeps its heartbeat file fresh (see heartbeat.server.js).
import { isHeartbeatFresh } from "./heartbeat.server.js";

const file = process.env.WORKER_HEARTBEAT_FILE;
process.exit(file && isHeartbeatFresh(file) ? 0 : 1);
