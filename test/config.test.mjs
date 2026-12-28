import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { assertDryRun } from '../src/safety/dry-run.mjs';

test('defaults to dry run and testnet', () => {
  const config = loadConfig({});
  assert.equal(config.dryRun, true);
  assert.equal(config.flopNetwork, 'testnet');
  assert.equal(config.githubApiUrl, 'https://api.github.com');
  assert.equal(config.maxDiffChars, 14000);
  assert.equal(config.openaiApiKey, '');
  assert.equal(config.openaiModel, '');
  assert.equal(config.flopDiscoveryConcurrency, 3);
  assert.equal(assertDryRun(config), true);
});

test('parses explicit safe configuration', () => {
  const config = loadConfig({ DRY_RUN: 'yes', FLOP_NETWORK: 'mainnet', MAX_REVIEW_SPEND_FLOP: '12.5' });
  assert.equal(config.dryRun, true);
  assert.equal(config.maxReviewSpendFlop, 12.5);
  assert.equal(loadConfig({ MAX_DIFF_CHARS: '900' }).maxDiffChars, 900);
  assert.equal(loadConfig({ OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'model-x' }).openaiModel, 'model-x');
});

test('rejects invalid configuration values', () => {
  assert.throws(() => loadConfig({ DRY_RUN: 'perhaps' }), /DRY_RUN/);
  assert.throws(() => loadConfig({ FLOP_NETWORK: 'local' }), /FLOP_NETWORK/);
  assert.throws(() => loadConfig({ MAX_DAILY_SPEND_FLOP: '-1' }), /MAX_DAILY_SPEND_FLOP/);
  assert.throws(() => loadConfig({ MAX_DIFF_CHARS: '0' }), /MAX_DIFF_CHARS/);
});

test('discovery concurrency is bounded to four workers', () => {
  assert.equal(loadConfig({ FLOP_DISCOVERY_CONCURRENCY: '4' }).flopDiscoveryConcurrency, 4);
  assert.throws(() => loadConfig({ FLOP_DISCOVERY_CONCURRENCY: '5' }), /between 1 and 4/);
});

test('live mode fails closed', () => {
  assert.throws(() => assertDryRun(loadConfig({ DRY_RUN: 'false' })), /unavailable/);
});
