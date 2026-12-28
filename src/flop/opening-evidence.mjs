import { hexToU8a, u8aToHex } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';
import { updateOperation } from './payment.mjs';
import { readLedger } from './ledger.mjs';

export function deriveExpectedChannelId({ sdk, genesisHash, payer, miner, nonce }) {
  const derive = sdk?.computeChannel?.channelIdV1;
  if (typeof derive !== 'function') throw new Error('Installed SDK does not expose computeChannel.channelIdV1.');
  return u8aToHex(derive(typeof genesisHash === 'string' ? hexToU8a(genesisHash) : genesisHash, decodeAddress(payer), decodeAddress(miner), BigInt(nonce))).toLowerCase();
}

function hex(value) {
  if (typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value)) return value.toLowerCase();
  if (value?.toHex) return value.toHex().toLowerCase();
  return null;
}
function number(value) { return Number(value?.toNumber ? value.toNumber() : value); }
function namedEventFields(record) {
  const event = record.event;
  const names = event.data?.names || event.meta?.fields?.map(field => field.name?.toString?.());
  const result = {};
  if (Array.isArray(names)) names.forEach((name, i) => { if (name) result[name] = event.data[i]; });
  return result;
}
function pick(fields, ...keys) {
  for (const key of keys) if (fields[key] !== undefined) return fields[key];
  return undefined;
}

/** Find an exact ChannelOpened event only inside blocks proven finalized by the RPC. */
export async function captureFinalizedOpening({ api, sdk, fromBlock, expectedChannelId, payer, miner, genesisHash, nonce, maxBlocks = 512 }) {
  if (!api?.rpc?.chain || typeof sdk?.computeChannel?.channelIdV1 !== 'function') throw new Error('Finalized opening evidence requires the SDK channel ID helper and Polkadot chain RPC.');
  if (!/^0x[\da-f]{64}$/i.test(expectedChannelId || '')) throw new Error('Expected channel ID is invalid.');
  if (!genesisHash || nonce === undefined) throw new Error('Genesis and pinned offer nonce are required to verify the expected channel ID.');
  const derived = deriveExpectedChannelId({ sdk, genesisHash, payer, miner, nonce });
  if (derived !== expectedChannelId.toLowerCase()) throw new Error('Expected channel ID does not bind the configured payer, miner, genesis and offer nonce.');
  const payerHex = u8aToHex(decodeAddress(payer)).toLowerCase();
  const minerHex = u8aToHex(decodeAddress(miner)).toLowerCase();
  const start = BigInt(fromBlock);
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(finalizedHash);
  const finalizedNumber = BigInt(header.number.toString());
  if (start < 0n || start > finalizedNumber || finalizedNumber - start > BigInt(maxBlocks)) throw new Error('Opening evidence scan range is invalid or exceeds the bounded finalized-block window.');
  const hits = [];
  for (let height = start; height <= finalizedNumber; height++) {
    const blockHash = await api.rpc.chain.getBlockHash(height);
    const block = await api.rpc.chain.getBlock(blockHash);
    const records = await api.query.system.events.at(blockHash);
    for (const record of records) {
      if (record.event?.section !== 'computeChannel' || record.event?.method !== 'ChannelOpened') continue;
      const fields = namedEventFields(record);
      const eventChannelId = hex(pick(fields, 'channelId', 'channel_id'));
      if (eventChannelId !== expectedChannelId.toLowerCase()) continue;
      const eventPayer = hex(pick(fields, 'agent', 'payer', 'owner'));
      const eventMiner = hex(pick(fields, 'miner', 'provider'));
      if (eventPayer && eventPayer !== payerHex) throw new Error('Finalized ChannelOpened event has a different payer.');
      if (eventMiner && eventMiner !== minerHex) throw new Error('Finalized ChannelOpened event has a different miner.');
      if (!record.phase?.isApplyExtrinsic) throw new Error('ChannelOpened event is not attached to a finalized extrinsic.');
      const index = number(record.phase.asApplyExtrinsic);
      const extrinsic = block.block.extrinsics[index];
      const txHash = hex(extrinsic?.hash);
      if (!txHash) throw new Error('Could not obtain the opening extrinsic hash from the finalized block.');
      hits.push({ txHash, blockNumber: height.toString(), blockHash: hex(blockHash), extrinsicIndex: index, event: { section: 'computeChannel', method: 'ChannelOpened', fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value?.toString?.() ?? String(value)])) } });
    }
  }
  if (hits.length !== 1) throw new Error(hits.length ? 'Multiple matching finalized ChannelOpened events found; opening evidence is ambiguous.' : 'No matching finalized ChannelOpened event found in the bounded scan.');
  const evidence = hits[0];
  const snapshot = await api.at(evidence.blockHash);
  const stored = await snapshot.query.computeChannel.channels(hexToU8a(expectedChannelId));
  if (!stored?.isSome) throw new Error('ChannelOpened event does not match channel storage at its finalized block.');
  const channel = stored.unwrap();
  const storedMiner = hex(channel.miner);
  if (storedMiner && storedMiner !== minerHex) throw new Error('Finalized channel storage records a different miner.');
  return Object.freeze({ ...evidence, channelId: expectedChannelId.toLowerCase(), payer: payerHex, miner: minerHex, finalized: true, source: 'finalized Polkadot block + computeChannel.ChannelOpened event + channel storage' });
}

export async function recordOpeningExpectation({ ledgerPath, operationId, expectation }) {
  if (!/^0x[\da-f]{64}$/i.test(expectation?.channelId || '') || !/^0x[\da-f]{64}$/i.test(expectation?.genesisHash || '') || !/^\d+$/.test(String(expectation?.fromBlock))) throw new Error('Opening recovery expectation is incomplete.');
  return updateOperation(ledgerPath, operationId, { openingExpected: { ...expectation }, openingEvidenceStatus: 'pending' });
}

export async function recoverOpeningEvidence({ ledgerPath, api, sdk }) {
  const ledger = await readLedger(ledgerPath);
  const results = [];
  for (const entry of ledger.entries.filter(item => item.openingExpected && !item.openingEvidence?.finalized)) {
    try {
      const evidence = await captureFinalizedOpening({ api, sdk, fromBlock: entry.openingExpected.fromBlock, expectedChannelId: entry.openingExpected.channelId, payer: entry.openingExpected.payer, miner: entry.openingExpected.miner, genesisHash: entry.openingExpected.genesisHash, nonce: entry.openingExpected.nonce });
      await updateOperation(ledgerPath, entry.id, { openingEvidence: evidence, openingEvidenceStatus: 'verified-finalized' });
      results.push({ id: entry.id, status: 'verified-finalized' });
    } catch (error) {
      await updateOperation(ledgerPath, entry.id, { openingEvidenceStatus: 'unavailable', openingEvidenceError: String(error.message).slice(0, 300) });
      results.push({ id: entry.id, status: 'unavailable', reason: error.message });
    }
  }
  return { recovered: results.length, results };
}
