import test from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from '@flop-labs/sdk';
import { fetchAndVerifyMinerSessionProof } from '../src/flop/session-proof.mjs';

const FAKE_HASH_HEX = '0x' + 'aa'.repeat(32);
const FAKE_HASH_BYTES = new Uint8Array(32).fill(0xaa);
const FAKE_ENCLAVE_KEY = new Uint8Array(32).fill(0xbb);
const FAKE_ACCOUNT = new Uint8Array(32).fill(0xcc);
const FAKE_MODEL_IDENTITY = {
  requestedSlug: 'smoke-model',
  registryModel: 'smoke-model',
  registryVersion: '1',
  modelHash: FAKE_HASH_BYTES,
  precision: 1,
  decodePolicyHash: FAKE_HASH_BYTES,
  measuredRoot: FAKE_HASH_BYTES,
  backendModelName: 'smoke-model'
};

const EXPECTED = {
  genesisHash: FAKE_HASH_HEX,
  account: FAKE_ACCOUNT,
  minerAddress: '5FakeMinerSmoke',
  enclaveKey: FAKE_ENCLAVE_KEY,
  modelIdentity: FAKE_MODEL_IDENTITY
};

function makeFakeSdkThrowing(error) {
  return {
    computeChannel: {
      AuthenticatedMinerUnreadyError: sdk.computeChannel.AuthenticatedMinerUnreadyError,
      async fetchProvenSessionInfo() {
        throw error;
      }
    }
  };
}

test('Stage E smoke: Testnet network profile exposes expected genesis hash without signing', () => {
  const profile = sdk.getFlopNetworkProfile('testnet');
  assert.equal(profile.rpc, 'wss://testnet.flop.network');
  assert.match(profile.expectedGenesisHash, /^0x[0-9a-f]{64}$/i);
});

test('Stage E smoke: distinct statuses for network_error, timeout, proof_failed, and unready_signed', async () => {
  const netErr = new TypeError('fetch failed: ECONNREFUSED');
  const netRes = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: EXPECTED,
    sdk: makeFakeSdkThrowing(netErr)
  });
  assert.equal(netRes.trusted, false);
  assert.equal(netRes.status, 'network_error');

  const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'AbortError' });
  const timeoutRes = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: EXPECTED,
    sdk: makeFakeSdkThrowing(timeoutErr)
  });
  assert.equal(timeoutRes.trusted, false);
  assert.equal(timeoutRes.status, 'timeout');

  const badProofRes = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: EXPECTED,
    sdk: makeFakeSdkThrowing(new Error('signature mismatch on modelIdentity'))
  });
  assert.equal(badProofRes.trusted, false);
  assert.equal(badProofRes.status, 'proof_failed');

  const unreadyRes = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: EXPECTED,
    sdk: makeFakeSdkThrowing(new sdk.computeChannel.AuthenticatedMinerUnreadyError())
  });
  assert.equal(unreadyRes.trusted, false);
  assert.equal(unreadyRes.status, 'unready_signed');
});

test('Stage E smoke: verified session proof enforces ready vs unready and strips selfReportedZeroDataRetention', async () => {
  const fakeSdk = {
    computeChannel: {
      AuthenticatedMinerUnreadyError: sdk.computeChannel.AuthenticatedMinerUnreadyError,
      async fetchProvenSessionInfo() {
        return {
          minerAddress: '5FakeMinerSmoke',
          isReady: true,
          selfReportedZeroDataRetention: true,
          enclaveKey: FAKE_ENCLAVE_KEY
        };
      }
    }
  };
  const ok = await fetchAndVerifyMinerSessionProof({
    endpoint: 'https://miner.example.invalid',
    expected: EXPECTED,
    sdk: fakeSdk
  });
  assert.equal(ok.trusted, true);
  assert.equal(ok.status, 'verified_ready');
  assert.equal('selfReportedZeroDataRetention' in ok.info, false);
  assert.equal(ok.unverifiedClaims.eligibleForRoutingDecision, false);
});
