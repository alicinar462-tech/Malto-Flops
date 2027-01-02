import { assertFlopLiveMode, reserveInference } from './payment.mjs';
import { recordSessionResult, markOperationUnknown, markOperationFailed } from './settlement.mjs';
import { checkNetworkHealth, evaluateQuoteEconomics, FIXED_U128_SCALE } from './network-health.mjs';
import { checkSdkCompatibility } from './sdk-compat.mjs';
import { resolveEndpointEvidence } from './endpoint-evidence-provider.mjs';
import { closeLongSessionSafely, createDurableTurnStore, evaluateReceiptForAck } from './session-guard.mjs';

function flopToRaw(value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('FLOP spending limits must be positive finite values.');
  }
  const text = String(value);
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > 18) {
    throw new Error('FLOP limits support at most 18 decimal places.');
  }
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + '0'.repeat(18)).slice(0, 18));
}

function classifyFailure(error) {
  if (error?.confirmedFinalizedFailure === true) return 'confirmed_failed';
  return 'unknown';
}

/**
 * Integrated, provider-backed live session lifecycle orchestrator.
 *
 * Execution sequence (strictly fail-closed at every gate):
 * 1. Live mode & explicit single-use authorization checks
 * 2. SDK 0.19.0 capability verification
 * 3. Signed endpoint evidence resolution via EndpointEvidenceProvider
 * 4. Network health check (fee multiplier, finality lag, RPC reachability)
 * 5. Quote economics & spending limit gate
 * 6. Atomic ledger reservation (with quoted escrow/fee separation)
 * 7. Session open -> guarded turn execution (onVerified -> sendAck) -> safe close
 * 8. Settlement recording (settled / pending-settlement / unknown / failed)
 *
 * Never signs transactions, opens channels, or sends POST requests while
 * DRY_RUN=true or FLOP_LIVE_ENABLED=false.
 */
export async function executeManagedSessionLifecycle({
  config,
  request = {},
  deps = {},
  authorizeLiveOnce = false,
  now = () => Date.now()
} = {}) {
  assertFlopLiveMode(config);
  if (!authorizeLiveOnce) {
    throw new Error('Live inference requires the explicit --authorize-live-once acknowledgement.');
  }
  if (config.flopMaxRequests !== 1) {
    throw new Error('Live-once requires FLOP_MAX_REQUESTS=1.');
  }

  const sdk = deps.sdk || await import('@flop-labs/sdk');
  const compat = checkSdkCompatibility(sdk);
  if (!compat.compatible) {
    throw new Error(`Installed @flop-labs/sdk is missing required APIs: ${compat.missingRequired.join(', ')}.`);
  }

  const evidenceProvider = deps.endpointEvidenceProvider ?? null;
  const sessionExecutor = deps.sessionExecutor ?? null;

  if (!evidenceProvider || typeof evidenceProvider.resolve !== 'function') {
    throw new Error(
      'Live execution remains fail-closed: no EndpointEvidenceProvider configured. Supply a provider returning verified signed MinerEndpointAd evidence; no signing was attempted.'
    );
  }

  const evidence = await resolveEndpointEvidence({
    provider: evidenceProvider,
    query: {
      miner: request.miner ?? config.flopMiner ?? null,
      endpoint: request.endpoint ?? config.flopMinerEndpoint ?? null,
      genesisHash: request.genesisHash ?? null,
      enclaveKey: request.enclaveKey ?? null,
      modelIdentity: request.modelIdentity ?? null,
      nowMs: now()
    }
  });

  if (!evidence.ok) {
    const reasons = evidence.reasons?.length ? ` (${evidence.reasons.join('; ')})` : '';
    throw new Error(`Live execution remains fail-closed: signed endpoint evidence verification failed [${evidence.status}]${reasons}; no signing or session creation was attempted.`);
  }

  if (!sessionExecutor || typeof sessionExecutor.openAndRun !== 'function') {
    throw new Error(
      'No live sessionExecutor adapter is wired for this environment. Endpoint evidence was verified, but no channel was opened and no signing was attempted.'
    );
  }

  const maxFlopRaw = flopToRaw(config.flopMaxPerRequest);
  const maxFeeMultiplierRaw = BigInt(config.flopMaxFeeMultiplier ?? 50) * FIXED_U128_SCALE;
  const maxFinalityLagBlocks = BigInt(config.flopMaxFinalityLagBlocks ?? 20);

  const api = deps.api ?? null;
  let networkHealth = deps.networkHealth ?? null;
  if (!networkHealth && api) {
    networkHealth = await checkNetworkHealth(api, { maxFeeMultiplierRaw, maxFinalityLagBlocks });
  }
  if (networkHealth && networkHealth.healthy !== true) {
    throw new Error(`Network health gate failed: ${networkHealth.reasons?.join('; ') || 'network unhealthy'}.`);
  }

  const quote = deps.quote ?? (typeof sessionExecutor.quote === 'function'
    ? await sessionExecutor.quote({ config, request, evidence, maxFlopRaw, maxFeeMultiplierRaw })
    : null);

  if (!quote || typeof quote.required !== 'bigint' || quote.required <= 0n) {
    throw new Error('Missing or invalid session quote; refusing to reserve funds or open a channel.');
  }

  const economics = evaluateQuoteEconomics(quote, {
    maxPerRequestRaw: maxFlopRaw,
    maxFeeMultiplierRaw,
    networkFeeMultiplierRaw: networkHealth?.nextFeeMultiplierRaw ?? null
  });
  if (!economics.allowed) {
    throw new Error(`Quote economics gate failed: ${economics.reasons?.join('; ') || 'quote exceeds policy limits'}.`);
  }

  const ledgerPath = deps.ledgerPath || config.flopLedgerPath;
  const operationId = await reserveInference({
    config,
    quotedRaw: quote.required,
    quote,
    ledgerPath,
    now: now(),
    miner: request.miner ?? config.flopMiner ?? '',
    model: request.model ?? config.flopModel ?? '',
    singleUse: true
  });

  const verifiedTurnStore = deps.verifiedTurnStore ?? createDurableTurnStore({
    storePath: deps.verifiedTurnsPath || `${ledgerPath}.verified-turns.json`
  });
  const ackedTurns = new Set();
  const guardHooks = {
    verifiedTurnStore,
    verifyReceiptForAck({ receipt, ackTiming, bounds }) {
      return evaluateReceiptForAck({
        receipt,
        ackTiming,
        evaluateReceiptTiming: deps.evaluateReceiptTiming ?? sdk?.computeChannel?.evaluateReceiptTiming,
        bounds
      });
    },
    markTurnAcked(turnKey) {
      if (ackedTurns.has(turnKey)) {
        throw new Error(`Duplicate TurnAck blocked for key ${turnKey}.`);
      }
      ackedTurns.add(turnKey);
    },
    hasTurnAcked(turnKey) {
      return ackedTurns.has(turnKey);
    },
    closeSafely(closeArgs) {
      return closeLongSessionSafely(closeArgs);
    }
  };

  try {
    const execution = await sessionExecutor.openAndRun({
      operationId,
      config,
      request,
      evidence,
      quote,
      guardHooks,
      sdk
    });

    const recorded = await recordSessionResult({
      ledgerPath,
      operationId,
      result: execution
    });

    return Object.freeze({
      operationId,
      miner: request.miner ?? config.flopMiner ?? '',
      model: request.model ?? config.flopModel ?? '',
      channelId: recorded.channelId ?? null,
      evidenceSource: evidence.source,
      operation: recorded,
      response: execution.response ?? { findings: [] }
    });
  } catch (error) {
    if (classifyFailure(error) === 'confirmed_failed') {
      await markOperationFailed(ledgerPath, operationId, error.message);
    } else {
      await markOperationUnknown(ledgerPath, operationId, error);
    }
    throw error;
  }
}
