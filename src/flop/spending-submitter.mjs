import { createHash } from 'node:crypto';
import { checkSdkCompatibility } from './sdk-compat.mjs';
import { validateSpendingConfig } from './payment.mjs';

function normalizeRawBigInt(value, label) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${label} must be non-negative.`);
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new TypeError(`${label} must be a non-negative bigint or decimal integer string.`);
}

function hashCall(pallet, method, args) {
  const serialized = JSON.stringify({ pallet, method, args }, (_k, v) =>
    typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v
  );
  return createHash('sha256').update(serialized).digest('hex');
}

function mapExtrinsicEvents(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter(record => record && record.event)
    .map(record => ({
      section: String(record.event.section ?? ''),
      method: String(record.event.method ?? ''),
      data: record.event.data?.toJSON?.() ?? null
    }));
}

/**
 * Inspect whether live payment submission requirements are satisfied without
 * reading wallet files, keystores, passwords, or private keys.
 *
 * Verified against @flop-labs/sdk@0.19.0: FlopChainSubmitter and
 * SessionChainSubmitter are NOT publicly exported in package.json "exports".
 * Therefore live submission relies on this explicit, documented adapter
 * interface backed by a caller-supplied TransactionSigner or SpendingSubmitter.
 */
export function getSpendingSubmitterStatus({
  config,
  sdk = null,
  signer = null,
  submitter = null
} = {}) {
  const compat = sdk ? checkSdkCompatibility(sdk) : { compatible: false, features: {} };
  const hasPublicSubmitterExport = typeof sdk?.FlopChainSubmitter === 'function'
    || typeof sdk?.computeChannel?.FlopChainSubmitter === 'function';
  const hasWalletPath = Boolean(config?.flopWalletKeystore?.trim());
  const hasAgentAddress = Boolean(config?.flopAgentAddress?.trim());
  const spending = validateSpendingConfig(config);
  const hasPositiveLimits = spending.ok;
  const hasExternalSubmitter = Boolean(
    submitter
    && typeof submitter.prepare === 'function'
    && typeof submitter.submit === 'function'
    && typeof submitter.payer === 'string'
  );
  const hasSigner = Boolean(signer && typeof signer.address === 'string' && signer.address.trim());

  const missingRequirements = [];
  if (!hasWalletPath && !hasSigner && !hasExternalSubmitter) {
    missingRequirements.push('Missing wallet signer (configure FLOP_WALLET_KEYSTORE or inject signer/submitter)');
  }
  if (!hasExternalSubmitter && !hasSigner) {
    missingRequirements.push(hasPublicSubmitterExport
      ? 'Missing SpendingSubmitter instance (configure a live signer or inject a SpendingSubmitter; computeChannel.FlopChainSubmitter is available at runtime)'
      : 'Missing SpendingSubmitter (FlopChainSubmitter is not exported in this SDK build)');
  }
  if (!hasAgentAddress) {
    missingRequirements.push('Missing FLOP_AGENT_ADDRESS');
  }
  if (!hasPositiveLimits) {
    missingRequirements.push(...spending.errors);
  }
  if (!compat.compatible) {
    missingRequirements.push('Installed SDK failed compatibility checks');
  }

  return Object.freeze({
    adapterName: 'malto-flops-spending-submitter',
    implemented: true,
    publicSdkSubmitterExported: hasPublicSubmitterExport,
    hasWalletPath,
    hasSigner,
    hasExternalSubmitter,
    configured: hasExternalSubmitter || (hasSigner && hasAgentAddress && hasPositiveLimits && compat.compatible),
    missingRequirements: Object.freeze(missingRequirements)
  });
}

/**
 * Inspect whether an authorized receipt timing validator is available.
 * Checked against @flop-labs/sdk@0.20.0 runtime exports (computeChannel.evaluateReceiptTiming).
 */
export function getReceiptTimingValidatorStatus({ sdk = null, validator = null } = {}) {
  const sdkExported = typeof sdk?.computeChannel?.evaluateReceiptTiming === 'function'
    || typeof sdk?.evaluateReceiptTiming === 'function';
  const injected = typeof validator === 'function';
  return Object.freeze({
    available: sdkExported || injected,
    source: injected ? 'injected' : (sdkExported ? 'sdk-public-export' : 'missing'),
    sdkPubliclyExportsValidator: sdkExported,
    failClosed: true,
    reason: sdkExported || injected
      ? null
      : 'evaluateReceiptTiming is not exported by the loaded @flop-labs/sdk build; supply deps.evaluateReceiptTiming for live ACK verification.'
  });
}

/**
 * Concrete, fail-closed SpendingSubmitter adapter matching the SDK 0.20.0
 * LongSession submitter contract ({ payer, waitsForFinality, prepare, submit })
 * without importing private unexported SDK package paths.
 *
 * Guarantees:
 * - Blocks all signing/broadcast while DRY_RUN=true or FLOP_LIVE_ENABLED=false.
 * - Never fabricates transaction hashes, network fees, or settlement outcomes.
 * - Preserves idempotency across duplicate (pallet, method, args) calls.
 * - Separates quoted escrow, network fees, and finalized spending.
 */
export function createManagedSpendingSubmitter({
  config,
  api = null,
  signer = null,
  delegateSubmitter = null,
  maxSpendRaw = null,
  waitForFinality = true
} = {}) {
  const payer = delegateSubmitter?.payer || signer?.address || config?.flopAgentAddress || '';
  const limitRaw = maxSpendRaw !== null ? normalizeRawBigInt(maxSpendRaw, 'maxSpendRaw') : null;
  const submittedCalls = new Map();

  function assertLiveAllowed() {
    if (config?.dryRun !== false || config?.flopLiveEnabled !== true) {
      throw new Error('SpendingSubmitter blocked: live submission requires DRY_RUN=false and FLOP_LIVE_ENABLED=true.');
    }
    if (config?.flopNetwork !== 'testnet') {
      throw new Error('SpendingSubmitter blocked: live submission is restricted to testnet.');
    }
  }

  function assertAuthorizedEscrow(escrowRaw) {
    if (escrowRaw === undefined || escrowRaw === null) return null;
    const escrow = normalizeRawBigInt(escrowRaw, 'quotedEscrowRaw');
    if (limitRaw !== null && escrow > limitRaw) {
      throw new Error(`SpendingSubmitter blocked: quoted escrow (${escrow}) exceeds configured limit (${limitRaw}).`);
    }
    return escrow;
  }

  function assertIdempotent(callKey) {
    const existing = submittedCalls.get(callKey);
    if (existing) {
      throw new Error(`Duplicate submission blocked for call ${callKey.slice(0, 12)} (existing status: ${existing.status}).`);
    }
  }

  return Object.freeze({
    payer,
    waitsForFinality: Boolean(waitForFinality),
    implemented: true,

    async prepare(pallet, method, args = [], metadata = {}) {
      assertLiveAllowed();
      if (!pallet || !method) {
        throw new TypeError('Both pallet and method are required for SpendingSubmitter.prepare.');
      }
      const quotedEscrowRaw = assertAuthorizedEscrow(metadata.quotedEscrowRaw);
      const callKey = hashCall(pallet, method, args);
      assertIdempotent(callKey);

      if (delegateSubmitter && typeof delegateSubmitter.prepare === 'function') {
        const prepared = await delegateSubmitter.prepare(pallet, method, args);
        if (!prepared?.txHash || typeof prepared.send !== 'function') {
          throw new Error('Delegate SpendingSubmitter.prepare returned an invalid PreparedSubmission without txHash/send.');
        }
        submittedCalls.set(callKey, {
          status: 'prepared',
          txHash: String(prepared.txHash),
          quotedEscrowRaw: quotedEscrowRaw != null ? quotedEscrowRaw.toString() : null,
          networkFeeRaw: null,
          finalizedSpendRaw: null
        });
        return {
          ...prepared,
          async send() {
            const result = await prepared.send();
            if (!result || typeof result !== 'object') {
              submittedCalls.set(callKey, { status: 'unknown', txHash: String(prepared.txHash) });
              throw new Error('Submission outcome is unknown; refusing to fabricate settlement.');
            }
            const finalized = Boolean(result.finalized ?? result.isFinalized);
            submittedCalls.set(callKey, {
              status: finalized ? 'finalized' : 'pending',
              txHash: String(result.txHash || prepared.txHash),
              quotedEscrowRaw: quotedEscrowRaw != null ? quotedEscrowRaw.toString() : null,
              networkFeeRaw: result.networkFeeRaw != null ? String(result.networkFeeRaw) : null,
              finalizedSpendRaw: finalized && result.finalizedSpendRaw != null ? String(result.finalizedSpendRaw) : null
            });
            return result;
          }
        };
      }

      if (!api || typeof api.tx?.[pallet]?.[method] !== 'function') {
        throw new Error(`Connected chain API does not expose extrinsic tx.${pallet}.${method}.`);
      }
      if (!signer || typeof signer.signAsync !== 'function') {
        throw new Error(
          'Live execution remains fail-closed: no external TransactionSigner or SpendingSubmitter is wired. No transaction was signed or broadcast.'
        );
      }

      let accountNonce = null;
      if (metadata.accountNonce !== undefined && metadata.accountNonce !== null) {
        accountNonce = normalizeRawBigInt(metadata.accountNonce, 'accountNonce');
      } else if (typeof api.rpc?.system?.accountNextIndex === 'function') {
        const nextIdx = await api.rpc.system.accountNextIndex(signer.address || payer);
        accountNonce = normalizeRawBigInt(nextIdx?.toBigInt ? nextIdx.toBigInt() : nextIdx?.toString?.(), 'accountNonce');
      }

      let eraBirth = null;
      if (metadata.eraBirth !== undefined && metadata.eraBirth !== null) {
        eraBirth = normalizeRawBigInt(metadata.eraBirth, 'eraBirth');
      } else if (typeof api.rpc?.chain?.getHeader === 'function') {
        const header = await api.rpc.chain.getHeader();
        const rawNumber = header?.number?.toBigInt ? header.number.toBigInt() : header?.number?.toString?.();
        eraBirth = normalizeRawBigInt(rawNumber, 'eraBirth');
      }

      let eraPeriod = null;
      if (metadata.eraPeriod !== undefined && metadata.eraPeriod !== null) {
        eraPeriod = normalizeRawBigInt(metadata.eraPeriod, 'eraPeriod');
        if (eraPeriod <= 0n) {
          throw new Error('eraPeriod must be a positive bigint.');
        }
      }

      if (accountNonce === null || eraBirth === null || eraPeriod === null) {
        throw new Error(
          'Fallback signer path disabled (fail-closed): real validated accountNonce, eraBirth, and eraPeriod metadata are required; refusing to fabricate placeholder values.'
        );
      }

      const tx = api.tx[pallet][method](...args);
      const signed = await signer.signAsync(tx, { nonce: accountNonce });
      const txHash = signed?.hash?.toHex?.() || null;
      if (!txHash) {
        throw new Error('Signer did not return a valid transaction hash; refusing to broadcast.');
      }

      submittedCalls.set(callKey, {
        status: 'prepared',
        txHash,
        quotedEscrowRaw: quotedEscrowRaw != null ? quotedEscrowRaw.toString() : null,
        networkFeeRaw: null,
        finalizedSpendRaw: null
      });

      return {
        txHash,
        signer: signer.address || payer,
        accountNonce,
        eraBirth,
        eraPeriod,
        async send() {
          if (typeof signed.send !== 'function') {
            throw new Error('Signed extrinsic does not expose send().');
          }
          return new Promise((resolve, reject) => {
            let settled = false;
            signed.send(statusResult => {
              const isFinalized = Boolean(statusResult?.status?.isFinalized);
              const isInBlock = Boolean(statusResult?.status?.isInBlock);
              if (waitForFinality ? isFinalized : (isInBlock || isFinalized)) {
                if (settled) return;
                settled = true;
                const events = mapExtrinsicEvents(statusResult.events);
                submittedCalls.set(callKey, {
                  status: isFinalized ? 'finalized' : 'pending',
                  txHash,
                  quotedEscrowRaw: quotedEscrowRaw != null ? quotedEscrowRaw.toString() : null,
                  networkFeeRaw: null,
                  finalizedSpendRaw: null
                });
                resolve({
                  txHash,
                  finalized: isFinalized,
                  events
                });
              }
            }).catch(err => {
              if (!settled) {
                settled = true;
                submittedCalls.set(callKey, { status: 'unknown', txHash });
                reject(err);
              }
            });
          });
        }
      };
    },

    async submit(pallet, method, args = [], metadata = {}) {
      const prepared = await this.prepare(pallet, method, args, metadata);
      return prepared.send();
    },

    getAccountingSnapshot() {
      return Object.freeze(Array.from(submittedCalls.values()));
    }
  });
}
