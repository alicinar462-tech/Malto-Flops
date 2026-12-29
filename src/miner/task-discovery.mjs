const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TOKENS = 1024;

export function buildSampleDryRunTasks({ modelId = 'dry-run-stub-v1' } = {}) {
  return [
    Object.freeze({
      id: 'DRY-TASK-001',
      prompt: 'Verify deterministic dry-run miner worker pipeline execution.',
      model: modelId,
      maxTokens: 256,
      timeoutMs: 5_000,
      source: 'dry-run-local',
      realChainOffer: false
    })
  ];
}

/**
 * Discover tasks for the Agent Miner worker.
 * In Stage D only dry-run local tasks are supported; real on-chain offer
 * acceptance is disabled.
 */
export async function discoverDryRunTasks({
  tasks = null,
  modelId = 'dry-run-stub-v1',
  limit = 10
} = {}) {
  const sourceTasks = Array.isArray(tasks)
    ? tasks
    : buildSampleDryRunTasks({ modelId });
  const capped = sourceTasks.slice(0, Math.max(0, Number.isSafeInteger(limit) ? limit : 10));
  return Object.freeze({
    source: 'dry-run-local',
    realChainOffers: false,
    discoveredAt: new Date().toISOString(),
    tasks: capped.map(task => ({
      ...task,
      source: task?.source || 'dry-run-local',
      realChainOffer: false
    }))
  });
}

/**
 * Validate a candidate miner task before acceptance.
 * Rejects malformed, duplicate, or out-of-policy tasks and distinguishes
 * duplicate vs permanent vs transient failures.
 */
export function validateMinerTask(task, {
  seenTaskIds = new Set(),
  requiredModelId = null,
  maxAllowedTokens = 32_000,
  maxAllowedTimeoutMs = 120_000
} = {}) {
  if (!task || typeof task !== 'object') {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: 'Task payload must be an object.' });
  }
  const id = typeof task.id === 'string' ? task.id.trim() : '';
  if (!id) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: 'Task id is missing or invalid.' });
  }
  if (seenTaskIds instanceof Set && seenTaskIds.has(id)) {
    return Object.freeze({ valid: false, status: 'skipped_duplicate', reason: `Task ${id} was already processed or accepted.` });
  }
  if (task.realChainOffer === true) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: 'Live on-chain task offers are disabled in Stage D dry-run mode.' });
  }
  const prompt = typeof task.prompt === 'string' ? task.prompt : (typeof task.input === 'string' ? task.input : '');
  if (!prompt.trim()) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: 'Task prompt/input is empty.' });
  }
  const model = typeof task.model === 'string' ? task.model.trim() : '';
  if (!model) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: 'Task model identifier is missing.' });
  }
  if (requiredModelId && model !== requiredModelId) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: `Task model (${model}) does not match configured worker model (${requiredModelId}).` });
  }
  const maxTokens = task.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxAllowedTokens) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: `Task maxTokens must be an integer between 1 and ${maxAllowedTokens}.` });
  }
  const timeoutMs = task.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxAllowedTimeoutMs) {
    return Object.freeze({ valid: false, status: 'failed_permanent', reason: `Task timeoutMs must be an integer between 1 and ${maxAllowedTimeoutMs}.` });
  }
  return Object.freeze({
    valid: true,
    status: 'accepted',
    task: Object.freeze({
      id,
      prompt,
      model,
      maxTokens,
      timeoutMs,
      source: task.source || 'dry-run-local',
      realChainOffer: false
    }),
    reason: null
  });
}
