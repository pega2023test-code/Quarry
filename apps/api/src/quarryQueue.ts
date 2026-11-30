import { Queue } from "bullmq";
import { getRedis } from "./redis.js";

/** The two queues the Python engine consumes. The payload is the job id and NOTHING else: the engine reads the rest from the database. */
export const UNDERSTAND_QUEUE = "quarry-understand";
export const RUN_QUEUE = "quarry-run";

const queues = new Map<string, Queue>();

function queue(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection: getRedis() });
    queues.set(name, q);
  }
  return q;
}

/** Hands a job to the engine. Throws if Redis is unreachable: the caller must undo what it did and tell the person. */
export async function enqueueQuarry(name: typeof UNDERSTAND_QUEUE | typeof RUN_QUEUE, jobId: string): Promise<void> {
  await queue(name).add(name, { job_id: jobId }, { attempts: 1, removeOnComplete: true, removeOnFail: 200 });
}
