import pino from "pino";
import { Worker } from "bullmq";
import { initSentry, reportIfExhausted } from "./sentry.js";
import { getRedisConnection } from "./redis.js";
import { getSchedulerQueue, SCHEDULER_QUEUE } from "./queues.js";
import { runConnectionHealthTick } from "./connectionHealth.js";
import { runConnectionAlertTick } from "./connectionAlerts.js";
import { runAiCatalogSyncTick } from "./aiCatalogSync.js";
import { runBillingAlertTick } from "./pushBilling.js";
import { runQuarryScheduleTick } from "./quarrySchedules.js";
import { runQuarryAlertTick } from "./quarryAlerts.js";
import { runQuarryRetentionTick } from "./quarryRetention.js";
import { runQuarryStaleTick } from "./quarryStale.js";
import { recordTick, startHealthServer } from "./healthServer.js";

const log = pino({
  name: "worker",
  level: process.env.LOG_LEVEL ?? "info",
  transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
});

const FIVE_MINUTES_MS = 5 * 60 * 1000;

/**
 * Background work. One repeating "tick" job runs every five minutes and calls each check below; one check failing
 * never stops the others. Add your own periodic work as another line in the tick, and your own queues in queues.ts.
 */
async function main() {
  initSentry();
  const healthServer = startHealthServer();
  const schedulerQueue = getSchedulerQueue();
  // Re-adding an identical repeatable job on every restart is a no-op in BullMQ, so this is safe to run at start-up.
  // removeOnComplete/removeOnFail bound its history so it does not pile up in a small Redis.
  await schedulerQueue.add("tick", {}, { repeat: { every: FIVE_MINUTES_MS }, jobId: "scheduler-tick", removeOnComplete: 50, removeOnFail: 50 });

  const schedulerWorker = new Worker(
    SCHEDULER_QUEUE,
    async () => {
      // Health first, so a connection it finds broken is emailed in this same tick.
      await runConnectionHealthTick(log).catch((err) => log.error({ err }, "connection health tick failed"));
      await runConnectionAlertTick(log).catch((err) => log.error({ err }, "connection alert tick failed"));
      await runAiCatalogSyncTick(log).catch((err) => log.error({ err }, "ai catalog sync tick failed"));
      await runBillingAlertTick(log).catch((err) => log.error({ err }, "billing alert tick failed"));
      // Start due scheduled searches first, then tell people about searches that have just finished.
      await runQuarryScheduleTick(log).catch((err) => log.error({ err }, "quarry schedule tick failed"));
      await runQuarryStaleTick(log).catch((err) => log.error({ err }, "quarry stalled-search tick failed"));
      await runQuarryAlertTick(log).catch((err) => log.error({ err }, "quarry alert tick failed"));
      await runQuarryRetentionTick(log).catch((err) => log.error({ err }, "quarry retention tick failed"));
      recordTick();
    },
    { connection: getRedisConnection() }
  );
  schedulerWorker.on("failed", (job, err) => {
    log.error({ jobId: job?.id, err }, "scheduler tick failed");
    reportIfExhausted(job, err);
  });

  log.info("Worker started: tick every 5 min (connection health, connection alerts, AI model catalog, billing alerts, scheduled searches, search alerts)");

  const shutdown = async () => {
    log.info("Shutting down...");
    await Promise.all([schedulerWorker.close(), schedulerQueue.close()]);
    healthServer.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  log.error(err, "worker failed to start");
  process.exit(1);
});
