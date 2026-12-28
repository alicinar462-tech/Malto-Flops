import { updateOperation } from './payment.mjs';
import { getVoucherStatus, recordVoucherObservation } from './vouchers.mjs';
import { calculatePotentialAgentVoucherEligibility } from './settlement.mjs';
import { recoverOpeningEvidence } from './opening-evidence.mjs';
import { classifyChainOnlyReconciliation, detectChainExplorerConflict, evaluateRefundEconomics } from './refund.mjs';
import { hexToU8a } from '@polkadot/util';

export const FLOPSCAN_CHANNEL_API = 'https://testnet.flopscan.io/api/compute-channels/';
const FINALIZED = 'finalized';

function safeChannelId(value) {
  return typeof value === 'string' && /^0x[\da-fA-F]{64}$/.test(value);
}

async function readExplorerChannel(channelId, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const response = await fetchImpl(`${FLOPSCAN_CHANNEL_API}${encodeURIComponent(channelId)}`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error'
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`FLOP Testnet explorer returned HTTP ${response.status}.`);
  const text = await response.text();
  if (text.length > 256_000) throw new Error('FLOP explorer response exceeded the 256 KiB limit.');
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('FLOP explorer returned invalid JSON.'); }
  if (!body || typeof body !== 'object' || typeof body.channelId !== 'string') throw new Error('FLOP explorer returned an invalid channel record.');
  if (body.channelId.toLowerCase() !== channelId.toLowerCase()) throw new Error('FLOP explorer returned a different channel ID.');
  return body;
}

function classifyExplorer(record, chainState) {
  const status = String(record.status || '').toLowerCase();
  const payment = String(record.paymentStatus || '').toLowerCase();
  const head = String(record.observationHead || '').toLowerCase();
  const closed = chainState === 'Closed';
  if (head === FINALIZED && status === 'settled' && payment === 'paid') {
    if (!/^\d+$/.test(String(record.minerPaid ?? '')) || !/^\d+$/.test(String(record.aggregateGn ?? ''))) return { status: 'unknown', reason: 'Explorer settlement is missing valid paid/compute amounts.' };
    if (!/^\d+$/.test(String(record.burned ?? ''))) return { status: 'unknown', reason: 'Explorer settlement is missing a valid burned amount; cannot calculate exact settled spend.' };
    return { status: 'settled', minerPaidRaw: String(record.minerPaid), burnedRaw: String(record.burned), aggregateGn: String(record.aggregateGn), finality: head, finalizedTxHash: record.settlement?.extrinsicHash || null, chainClosed: closed };
  }
  if (head === FINALIZED && status === 'timedout' && payment === 'refunded') {
    return { status: 'failed', refundedRaw: /^\d+$/.test(String(record.refunded ?? '')) ? String(record.refunded) : null, finality: head, finalizedTxHash: record.settlement?.extrinsicHash || null, chainClosed: closed };
  }
  return { status: 'pending', explorerStatus: record.status || 'unknown', paymentStatus: record.paymentStatus || 'unknown', finality: head || 'unavailable', chainClosed: closed };
}

export async function readFinalizedChannelTariff(api, sdk, channelId) {
  const compute = sdk?.computeChannel;
  if (typeof compute?.readChannelPricePerGn !== 'function') return null;
  const head = await api.rpc.chain.getFinalizedHead();
  const at = await api.at(head);
  const option = await at.query.computeChannel.channels(hexToU8a(channelId));
  if (!option?.isSome) return null;
  const channel = option.unwrap();
  const pricePerGn = await compute.readChannelPricePerGn(at, hexToU8a(channelId));
  return { pricePerGn, miner: channel.miner.toString(), agent: channel.agent?.toString?.() || null, finalizedHash: head.toString() };
}

export async function reconcileLedger({ ledgerPath, api, sdk, fetchImpl = fetch, now = () => new Date() }) {
  if (!ledgerPath) throw new Error('A FLOP ledger path is required for settlement reconciliation.');
  if (!api || typeof sdk?.computeChannel?.createJournalChainReader !== 'function') throw new Error('Installed FLOP SDK must expose computeChannel.createJournalChainReader.');
  const openingRecovery = await recoverOpeningEvidence({ ledgerPath, api, sdk });
  const reader = sdk.computeChannel.createJournalChainReader(api);
  const { readLedger } = await import('./ledger.mjs');
  const ledger = await readLedger(ledgerPath);
  const results = [];
  for (const entry of ledger.entries.filter(item => ['reserved', 'unknown', 'pending-settlement'].includes(item.status))) {
    if (!safeChannelId(entry.channelId)) {
      const observation = { status: 'unknown', ledgerStatus: entry.status, chainState: null, source: 'local Malto Flops ledger; SDK returned no persisted channel identifier', observedAt: now().toISOString(), reason: 'Cannot query a transaction/channel without an identifier. No transaction was resubmitted.' };
      await updateOperation(ledgerPath, entry.id, { status: 'unknown', settlementObservations: [...(entry.settlementObservations || []), observation] });
      results.push({ id: entry.id, status: 'unknown', ledgerStatus: entry.status, chainState: null, outcome: 'unknown', reason: observation.reason });
      continue;
    }
    const observedAt = now().toISOString();
    let observation;
    let chain = null;
    try {
      chain = await reader.channel(entry.channelId);
      if (!chain || !Number.isFinite(Number(chain.block))) throw new Error('SDK returned an invalid finalized channel snapshot.');
      const chainState = chain.channel?.state ?? null;
      let explorer = null;
      let explorerError = null;
      try {
        explorer = await readExplorerChannel(entry.channelId, { fetchImpl });
      } catch (err) {
        explorerError = String(err?.message || 'FLOPScan unreachable').slice(0, 200);
      }

      if (!explorer) {
        const chainOnly = classifyChainOnlyReconciliation(chain);
        const refundEconomics = evaluateRefundEconomics({
          escrowRaw: entry.escrowRaw ?? entry.quotedEscrowRaw ?? null,
          refundFeeRaw: entry.refundFeeRaw ?? entry.quotedRefundFeeRaw ?? null,
          freeBalanceRaw: entry.freeBalanceRaw ?? entry.quotedFreeBalanceRaw ?? null,
          finalized: chainOnly.finality === FINALIZED,
          channelState: chainState
        });
        observation = {
          ...chainOnly,
          ledgerStatus: entry.status,
          explorerStatus: explorerError ? 'unavailable' : 'not_found',
          ...(explorerError ? { explorerError } : {}),
          refundEconomics,
          source: explorerError
            ? 'FLOP SDK finalized channel read (chain-only fallback; FLOPScan unavailable)'
            : 'FLOP SDK finalized channel read + official FLOPScan channel API (404)',
          observedAt
        };
        await updateOperation(ledgerPath, entry.id, {
          status: entry.status === 'reserved' ? 'unknown' : entry.status,
          chainState,
          refundEconomics,
          settlementObservations: [...(entry.settlementObservations || []), observation]
        });
      } else {
        const classified = classifyExplorer(explorer, chainState);
        const conflictCheck = detectChainExplorerConflict(chainState, classified);
        if (conflictCheck.conflict) {
          observation = {
            status: 'unknown',
            conflict: true,
            conflictReason: conflictCheck.reason,
            ledgerStatus: entry.status,
            chainState,
            explorerStatus: conflictCheck.explorerStatus,
            finalizedBlock: String(chain.block),
            source: 'FLOP SDK computeChannel.createJournalChainReader + official FLOPScan Testnet compute-channel API',
            observedAt
          };
          await updateOperation(ledgerPath, entry.id, {
            status: 'unknown',
            chainState,
            reconciliationConflict: conflictCheck,
            settlementObservations: [...(entry.settlementObservations || []), observation]
          });
        } else {
          observation = {
            ...classified,
            ledgerStatus: entry.status,
            chainState,
            conflict: false,
            source: 'FLOP SDK computeChannel.createJournalChainReader + official FLOPScan Testnet compute-channel API',
            observedAt,
            finalizedBlock: String(chain.block)
          };
          if (classified.status === 'settled' && chainState === 'Closed') {
            const channelTerms = await readFinalizedChannelTariff(api, sdk, entry.channelId).catch(() => null);
            const channelPrice = channelTerms?.pricePerGn;
            const settledSpendRaw = (BigInt(classified.minerPaidRaw) + BigInt(classified.burnedRaw)).toString();
            const refundEconomics = evaluateRefundEconomics({
              escrowRaw: entry.escrowRaw ?? entry.quotedEscrowRaw ?? null,
              minerPaidRaw: classified.minerPaidRaw,
              burnedRaw: classified.burnedRaw,
              refundFeeRaw: entry.refundFeeRaw ?? entry.quotedRefundFeeRaw ?? null,
              finalized: true,
              channelState: chainState
            });
            const sameAccount = entry.agent && channelTerms?.miner && typeof sdk.sameSessionAccount === 'function' ? sdk.sameSessionAccount(entry.agent, channelTerms.miner) : null;
            const potentialVoucher = typeof channelPrice === 'bigint' && sameAccount !== null ? calculatePotentialAgentVoucherEligibility({ settledSpendRaw, verifiedGn: classified.aggregateGn, registeredTariffRawPerGn: channelPrice, finalized: true, delivered: BigInt(classified.aggregateGn) > 0n, sameAccount, freeBroker: entry.fundingSource === 'free-broker' }) : { status: 'unavailable', potentialRaw: null, verifiedCreditRaw: null, reason: 'Finalized channel tariff or payer/miner identity was unavailable from chain storage.' };
            await updateOperation(ledgerPath, entry.id, { status: 'settled', chainState, minerPaidRaw: classified.minerPaidRaw, burnedRaw: classified.burnedRaw, settledSpendRaw, aggregateGn: classified.aggregateGn, registeredTariffRawPerGn: typeof channelPrice === 'bigint' ? channelPrice.toString() : null, refundEconomics, potentialVoucher, verifiedVoucherCreditRaw: null, finalizedTxHash: classified.finalizedTxHash, settlementObservations: [...(entry.settlementObservations || []), observation] });
          } else if (classified.status === 'failed' && chainState === 'Closed') {
            const refundEconomics = evaluateRefundEconomics({
              escrowRaw: entry.escrowRaw ?? entry.quotedEscrowRaw ?? null,
              refundFeeRaw: entry.refundFeeRaw ?? entry.quotedRefundFeeRaw ?? null,
              finalized: true,
              channelState: chainState,
              finalizedRefundedRaw: classified.refundedRaw
            });
            await updateOperation(ledgerPath, entry.id, { status: 'failed', chainState, refundedRaw: classified.refundedRaw, refundEconomics, finalizedTxHash: classified.finalizedTxHash, settlementObservations: [...(entry.settlementObservations || []), observation] });
          } else {
            await updateOperation(ledgerPath, entry.id, { status: entry.status === 'reserved' ? 'unknown' : entry.status, chainState, settlementObservations: [...(entry.settlementObservations || []), observation] });
          }
        }
      }
    } catch (error) {
      observation = { status: 'unavailable', ledgerStatus: entry.status, chainState: chain?.channel?.state ?? null, source: 'FLOP SDK finalized channel read + official FLOPScan Testnet channel API', observedAt, error: String(error?.message || 'Read failed').slice(0, 300) };
      await updateOperation(ledgerPath, entry.id, { status: entry.status === 'reserved' ? 'unknown' : entry.status, settlementObservations: [...(entry.settlementObservations || []), observation] });
    }
    results.push({ id: entry.id, previousStatus: entry.status, chainState: observation.chainState ?? null, outcome: observation.status, ...(observation.conflict ? { conflict: true } : {}), observedAt });
  }
  const voucherObservation = getVoucherStatus({ address: ledger.entries.find(item => item.agent)?.agent || '', now: now() });
  await recordVoucherObservation(ledgerPath, voucherObservation);
  return Object.freeze({ reconciled: results.length, results, openingRecovery, voucherStatus: voucherObservation.status, voucherSource: voucherObservation.source, voucherObservedAt: voucherObservation.observedAt });
}
