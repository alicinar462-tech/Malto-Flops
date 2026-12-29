import {
  MINER_LIFECYCLE_STATES,
  WORKER_STATES,
  ALLOWED_WORKER_TRANSITIONS,
  TASK_STAGES,
  TASK_STATUSES,
  DEFAULT_WORKER_STATE_PATH,
  canTransitionMinerState,
  transitionMinerState,
  isValidWorkerState,
  canTransitionWorkerState,
  transitionWorkerState,
  recoverUncleanWorkerState
} from './miner-state.mjs';
import {
  createDryRunInferenceAdapter,
  createExternalModelAdapterContract
} from './inference-adapter.mjs';
import { createDryRunProofAdapter } from './proof-adapter.mjs';
import { discoverDryRunTasks, validateMinerTask } from './task-discovery.mjs';
import { processMinerTask } from './task-processor.mjs';
import { createTaskQueue } from './task-queue.mjs';
import { buildWorkerReport, formatWorkerReportText } from './worker-report.mjs';
import { createWorkerRuntime } from './worker-runtime.mjs';

export {
  MINER_LIFECYCLE_STATES,
  WORKER_STATES,
  ALLOWED_WORKER_TRANSITIONS,
  TASK_STAGES,
  TASK_STATUSES,
  DEFAULT_WORKER_STATE_PATH,
  canTransitionMinerState,
  transitionMinerState,
  isValidWorkerState,
  canTransitionWorkerState,
  transitionWorkerState,
  recoverUncleanWorkerState,
  createDryRunInferenceAdapter,
  createExternalModelAdapterContract,
  createDryRunProofAdapter,
  discoverDryRunTasks,
  validateMinerTask,
  processMinerTask,
  createTaskQueue,
  buildWorkerReport,
  formatWorkerReportText,
  createWorkerRuntime
};

/**
 * Convenience factory for the standalone Malto Flops Agent Miner worker.
 * Strictly dry-run (DRY_RUN=true, FLOP_LIVE_ENABLED=false); never mutates chain state or spends FLOP.
 */
export function createAgentMinerWorker(options = {}) {
  return createWorkerRuntime({
    ...options,
    dryRun: options.dryRun ?? true,
    liveEnabled: options.liveEnabled ?? false
  });
}
