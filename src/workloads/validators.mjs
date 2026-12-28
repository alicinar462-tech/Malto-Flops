import { TASKS } from './catalog.mjs';

const implemented = new Set(['MF-001', 'MF-002', 'MF-004', 'MF-006', 'MF-010', 'MF-011', 'MF-016', 'MF-020', 'MF-021', 'MF-023']);
const complete = new Set(['MF-001', 'MF-002', 'MF-004']);
const close = (a, b, tolerance = 1e-6) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) <= tolerance;

function parseOutput(output) {
  if (output && typeof output === 'object' && !Array.isArray(output)) return output;
  if (typeof output !== 'string') throw new Error('Expected a JSON object result.');
  const value = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object result.');
  return parsed;
}

function schemaKeys(task) {
  return task.expectedOutput.replace(/^JSON:\s*/, '').replace(/\.$/, '').split(',').map(value => value.trim()).filter(Boolean);
}

function wilson(success, n, z = 1.96) {
  const p = success / n;
  const den = 1 + z ** 2 / n;
  const center = (p + z ** 2 / (2 * n)) / den;
  const half = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n) / den;
  return [center - half, center + half];
}

function expectedLoan() {
  const payment = (principal, annual) => { const r = annual / 12; return principal * r / (1 - (1 + r) ** -240); };
  const p = payment(240000, 0.063);
  const balance60 = 240000 * (1 + 0.063 / 12) ** 60 - p * (((1 + 0.063 / 12) ** 60 - 1) / (0.063 / 12));
  const stressed = payment(240000, 0.067);
  return { p, totalInterest: p * 240 - 240000, balance60, stressed, change: stressed - p };
}

function reference(taskId) {
  if (taskId === 'MF-001') return { calibrated_values: [16.95, 38.03, 38.1, 76.38], uncertainty_intervals: [[16.61, 17.29], [37.69, 38.265], [37.86, 38.43], [76.05, 76.71]], boundary_jump: -0.1 };
  if (taskId === 'MF-002') return { initial_mass_A: 6, initial_mass_B: 6, final_solute_kg: 3.6, final_mass_kg: 11.4, final_fraction: 3.6 / 11.4 };
  if (taskId === 'MF-004') return Object.fromEntries(Object.entries(expectedLoan()).map(([key, value]) => [({ p: 'monthly_payment', totalInterest: 'total_interest', balance60: 'balance_month_60', stressed: 'stressed_payment', change: 'payment_change' })[key], value]));
  if (taskId === 'MF-006') return { pooled_rate: 183 / 440, unweighted_mean: (0.6 + 0.3 + 0.2) / 3, difference: 183 / 440 - (0.6 + 0.3 + 0.2) / 3, wilson95: wilson(183, 440) };
  if (taskId === 'MF-010') return { parallel_reliability: 1 - (1 - 0.97) * (1 - 0.94), system_reliability: (1 - 0.03 * 0.06) * 0.985, failure_probability: 1 - (1 - 0.03 * 0.06) * 0.985, sensitivity: ((1 - 0.03 * 0.07) - (1 - 0.03 * 0.06)) * 0.985 };
  if (taskId === 'MF-011') return { pooled_rates: [189 / 310, 116 / 310], simple_averages: [0.6, (0.35 + 0.45 + 0.3) / 3] };
  if (taskId === 'MF-016') return { valid_schedules: [['A', 'B', 'D', 'C']] };
  if (taskId === 'MF-020') return { case_results: ['PASS', 'FAIL', 'PASS', 'UNKNOWN'] };
  if (taskId === 'MF-021') return { value: 17, exhaustive_value: 17 };
  if (taskId === 'MF-023') return { misses: { lru: 8, fifo: 9 } };
  return null;
}

function compareNumbers(actual, expected, path = '') {
  if (typeof expected === 'number') return close(actual, expected, Math.max(1e-6, Math.abs(expected) * 1e-6)) ? [] : [`${path} differs from independent reference`];
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [`${path} has a wrong shape`];
    return expected.flatMap((value, index) => compareNumbers(actual[index], value, `${path}[${index}]`));
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return [`${path} has a wrong shape`];
    return Object.entries(expected).flatMap(([key, value]) => compareNumbers(actual[key], value, path ? `${path}.${key}` : key));
  }
  return [];
}

export function validateTaskOutput(taskId, output) {
  const task = TASKS.find(item => item.id === taskId);
  if (!task) throw new Error(`Unknown task ID: ${taskId}.`);
  let value;
  try { value = parseOutput(output); }
  catch (error) { return { status: 'failed', validator: 'json-schema', reasons: [error.message] }; }
  const missing = schemaKeys(task).filter(key => !Object.hasOwn(value, key));
  if (missing.length) return { status: 'failed', validator: 'output-shape', reasons: [`Missing required output keys: ${missing.join(', ')}`] };
  const expected = reference(taskId);
  if (!expected) return { status: 'not_validated', validator: null, reasons: ['Output shape is present, but no independent task-specific checker is implemented.'] };
  const errors = compareNumbers(value, expected);
  if (taskId === 'MF-002') {
    const meets = /meet|yes|true/i.test(String(value.conclusion ?? ''));
    if (!meets) errors.push('The final blend must be identified as meeting the 30% target.');
  }
  if (taskId === 'MF-001' && !/discontinu|jump|not continuous/i.test(JSON.stringify(value.checks))) errors.push('Continuity check must explicitly identify the boundary discontinuity.');
  if (taskId === 'MF-016') {
    const schedules = value.valid_schedules;
    if (!Array.isArray(schedules) || schedules.length !== 1 || JSON.stringify(schedules[0]) !== '["A","B","D","C"]') errors.push('The exhaustive schedule set must contain only A,B,D,C.');
  }
  if (taskId === 'MF-020' && JSON.stringify(value.case_results).toUpperCase() !== JSON.stringify(expected.case_results)) errors.push('Three-valued case results do not match the independent rule evaluation.');
  return { status: errors.length ? 'failed' : complete.has(taskId) ? 'passed' : 'inconclusive', validator: complete.has(taskId) ? 'independent-reference-v1' : 'partial-independent-reference-v1', reasons: errors.length ? errors : complete.has(taskId) ? [] : ['Independent arithmetic checks passed, but the validator does not cover every requested semantic/output condition.'] };
}

export function validatorCoverage(tasks = TASKS) {
  return {
    total: tasks.length, registered: tasks.length,
    full: tasks.filter(task => complete.has(task.id)).length,
    partial: tasks.filter(task => implemented.has(task.id) && !complete.has(task.id)).length,
    notValidated: tasks.filter(task => !implemented.has(task.id)).length,
    tasks: tasks.map(task => ({
      id: task.id, title: task.title,
      status: complete.has(task.id) ? 'full-independent-check' : implemented.has(task.id) ? 'partial-independent-check' : 'not_validated',
      validatorRegistered: true,
      limitation: complete.has(task.id) ? null : implemented.has(task.id) ? 'Independent arithmetic checks do not cover all semantic/output conditions.' : 'Only output shape and parse errors can be checked; no task-specific independent oracle is available.'
    }))
  };
}

export function validateSavedWorkloadResults(results, { tasks = TASKS, ids = null, category = null } = {}) {
  if (!Array.isArray(results) || !Array.isArray(tasks)) throw new TypeError('Results and tasks must be arrays.');
  const selectedTasks = tasks.filter(task => (!ids || ids.includes(task.id)) && (!category || task.category === category));
  const latest = new Map();
  for (const row of results) if (row && typeof row.taskId === 'string') latest.set(row.taskId, row);
  const rows = selectedTasks.map(task => {
    const saved = latest.get(task.id);
    if (!saved || !Object.hasOwn(saved, 'output')) return { taskId: task.id, title: task.title, status: 'not_validated', validator: null, resultPresent: Boolean(saved), reason: saved ? 'Saved result has no output to revalidate.' : 'No saved inference result exists; no fixture or result was created.' };
    const check = validateTaskOutput(task.id, saved.output);
    return { taskId: task.id, title: task.title, resultPresent: true, savedStatus: saved.status, ...check };
  });
  return {
    selected: selectedTasks.length, savedResults: rows.filter(row => row.resultPresent).length,
    summary: Object.fromEntries(['passed', 'failed', 'inconclusive', 'not_validated'].map(status => [status, rows.filter(row => row.status === status).length])),
    rows
  };
}
