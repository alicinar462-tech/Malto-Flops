export function assertDryRun(config) {
  if (!config || typeof config.dryRun !== 'boolean') throw new TypeError('A validated configuration is required.');
  if (!config.dryRun) throw new Error('Live mode is unavailable in this milestone. Set DRY_RUN=true.');
  return true;
}
