/**
 * In-memory FIFO task queue with strict task-ID idempotency and in-flight
 * tracking to prevent duplicate or concurrent double-processing of the same task.
 */
export function createTaskQueue({
  seenTaskIds = new Set(),
  maxSize = 1000
} = {}) {
  const seen = new Set(seenTaskIds instanceof Set ? seenTaskIds : (Array.isArray(seenTaskIds) ? seenTaskIds : []));
  const queuedIds = new Set();
  const inFlightIds = new Set();
  const queue = [];
  const rejected = [];
  let acceptedCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;

  function normalizeId(task) {
    if (!task || typeof task !== 'object') return '';
    return typeof task.id === 'string' ? task.id.trim() : '';
  }

  function enqueue(task) {
    const taskId = normalizeId(task);
    if (!taskId) {
      invalidCount += 1;
      const entry = Object.freeze({
        accepted: false,
        taskId: null,
        status: 'failed_permanent',
        reason: 'Task id is missing or invalid.'
      });
      rejected.push(entry);
      return entry;
    }
    if (seen.has(taskId) || queuedIds.has(taskId) || inFlightIds.has(taskId)) {
      duplicateCount += 1;
      const entry = Object.freeze({
        accepted: false,
        taskId,
        status: 'skipped_duplicate',
        reason: `Task ${taskId} was already processed, queued, or is currently in flight.`
      });
      rejected.push(entry);
      return entry;
    }
    if (queue.length >= maxSize) {
      invalidCount += 1;
      const entry = Object.freeze({
        accepted: false,
        taskId,
        status: 'failed_transient',
        reason: `Task queue capacity reached (${maxSize}).`
      });
      rejected.push(entry);
      return entry;
    }
    queuedIds.add(taskId);
    queue.push(task);
    acceptedCount += 1;
    return Object.freeze({
      accepted: true,
      taskId,
      status: 'queued',
      queueSize: queue.length
    });
  }

  function enqueueMany(tasks = []) {
    const accepted = [];
    const rejectedLocal = [];
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const outcome = enqueue(task);
      if (outcome.accepted) accepted.push(outcome);
      else rejectedLocal.push(outcome);
    }
    return Object.freeze({
      accepted,
      rejected: rejectedLocal,
      queueSize: queue.length
    });
  }

  function dequeue() {
    if (queue.length === 0) return null;
    const task = queue.shift();
    const taskId = normalizeId(task);
    queuedIds.delete(taskId);
    inFlightIds.add(taskId);
    return Object.freeze({ task, taskId });
  }

  function complete(taskId, { markProcessed = true } = {}) {
    const cleanId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanId) return false;
    inFlightIds.delete(cleanId);
    if (markProcessed) seen.add(cleanId);
    return true;
  }

  function releaseForRetry(taskId) {
    const cleanId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanId) return false;
    inFlightIds.delete(cleanId);
    return true;
  }

  function snapshot() {
    return Object.freeze({
      queuedCount: queue.length,
      inFlightCount: inFlightIds.size,
      inFlightIds: [...inFlightIds],
      seenCount: seen.size,
      acceptedCount,
      duplicateCount,
      invalidCount,
      rejectedCount: rejected.length
    });
  }

  return Object.freeze({
    enqueue,
    enqueueMany,
    dequeue,
    complete,
    releaseForRetry,
    snapshot,
    get size() {
      return queue.length;
    },
    get inFlightCount() {
      return inFlightIds.size;
    },
    get seenTaskIds() {
      return new Set(seen);
    },
    get rejected() {
      return [...rejected];
    }
  });
}
