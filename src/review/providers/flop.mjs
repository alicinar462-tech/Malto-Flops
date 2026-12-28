import { previewFlopReview, runFlopReview } from '../../flop/operator.mjs';

export function createFlopProvider(config, options = {}) {
  const provider = {
    name: 'flop',
    operation: null,
    async review({ files }) {
      if (config.dryRun) {
        provider.operation = await previewFlopReview({ files, config, deps: options.deps });
        return { findings: [] };
      }
      const result = await runFlopReview({ files, config, env: options.env, deps: options.deps });
      provider.operation = { mode: 'live-testnet', miner: result.miner, channelId: result.channelId, settlementStatus: result.operation.status, txHash: result.operation.txHash };
      return result.response;
    }
  };
  return provider;
}
