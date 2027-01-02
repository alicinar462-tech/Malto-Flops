import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertSessionKeyBytes, checkSdkCompatibility } from './sdk-compat.mjs';
import { createSdkSpendJournal } from './sdk-stores.mjs';
import { createManagedSpendingSubmitter } from './spending-submitter.mjs';
import { validateSpendingConfig } from './payment.mjs';
import { createDurableTurnStore, persistVerifiedBeforeAck } from './session-guard.mjs';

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

function hexToBytes32(value, label = 'enclaveKey') {
  if (value instanceof Uint8Array) {
    return assertSessionKeyBytes(value, label);
  }
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase().replace(/^0x/, '');
    if (/^[0-9a-f]{64}$/.test(clean)) {
      return new Uint8Array(Buffer.from(clean, 'hex'));
    }
  }
  throw new TypeError(`${label} must be a 32-byte Uint8Array or 64-character hex string.`);
}

function isAllowedEndpointUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function defaultWorstCaseTurnGn(envelope) {
  const text = JSON.stringify(envelope ?? {});
  const estTokens = Math.max(256, Math.ceil(text.length / 3));
  return BigInt(estTokens) * 1_000n;
}

function buildRequestId(operationId, promptText) {
  const digest = createHash('sha256')
    .update(`${operationId}|${promptText}`)
    .digest('hex')
    .slice(0, 24);
  return `mf-${digest}`;
}

/**
 * Inspect whether the concrete SDK 0.19.0 session adapter has both required
 * SDK exports and runtime configuration (never reads wallet files or secrets).
 */
export function getSdkAdapterStatus({ config, sdk = null } = {}) {
  const compat = sdk ? checkSdkCompatibility(sdk) : { compatible: false, features: {}, missingRequired: ['sdk_unloaded'] };
  const hasLongSession = Boolean(compat.features?.LongSession);
  const hasSpendJournal = Boolean(compat.features?.FileSpendJournal);
  const hasQuote = Boolean(compat.features?.quoteDirectSession);
  const implemented = hasLongSession && hasSpendJournal && hasQuote;

  const missingRequirements = [];
  if (!implemented) {
    if (!hasLongSession) missingRequirements.push('SDK computeChannel.LongSession unavailable');
    if (!hasSpendJournal) missingRequirements.push('SDK computeChannel.FileSpendJournal unavailable');
    if (!hasQuote) missingRequirements.push('SDK quoteDirectSession unavailable');
  }
  if (!config?.flopWalletKeystore?.trim()) missingRequirements.push('FLOP_WALLET_KEYSTORE not configured');
  if (!config?.flopAgentAddress?.trim()) missingRequirements.push('FLOP_AGENT_ADDRESS not configured');
  if (!config?.flopMiner?.trim()) missingRequirements.push('FLOP_MINER not configured');
  if (!isAllowedEndpointUrl(config?.flopMinerEndpoint)) missingRequirements.push('Valid HTTPS FLOP_MINER_ENDPOINT not configured');
  if (!config?.flopModel?.trim() || !config?.flopModelHash?.trim()) missingRequirements.push('FLOP_MODEL / FLOP_MODEL_HASH not configured');
  const spending = validateSpendingConfig(config);
  if (!spending.ok) {
    missingRequirements.push(...spending.errors);
  }

  return Object.freeze({
    name: 'sdk-0.20-long-session-executor',
    implemented,
    configured: missingRequirements.length === 0,
    capabilities: Object.freeze({
      longSession: hasLongSession,
      fileSpendJournal: hasSpendJournal,
      quoteDirectSession: hasQuote,
      agentSessionClient: Boolean(compat.features?.AgentSessionClient),
      httpSessionTransport: Boolean(compat.features?.HttpSessionTransport),
      evaluateReceiptTimingExported: typeof sdk?.computeChannel?.evaluateReceiptTiming === 'function'
    }),
    missingRequirements: Object.freeze(missingRequirements)
  });
}

/**
 * Concrete @flop-labs/sdk@0.19.0 sessionExecutor adapter using the real
 * FileSpendJournal, quoteDirectSession, and LongSession APIs.
 *
 * Strictly fail-closed:
 * - Refuses live execution while DRY_RUN=true or FLOP_LIVE_ENABLED=false.
 * - Never fabricates settlement hashes or mocks successful live execution.
 * - Separates quoted escrow/fees from finalized spending.
 * - Enforces duplicate-ACK protection via guardHooks and LongSession requestId idempotency.
 */
export function createSdkSessionExecutor({
  config,
  sdk = null,
  deps = {},
  now = () => Date.now()
} = {}) {
  const status = getSdkAdapterStatus({ config, sdk });

  return Object.freeze({
    name: 'sdk-0.20-long-session-executor',
    kind: 'sdk-0.20',
    implemented: status.implemented,
    configured: status.configured,

    async quote({ config: cfg = config, request = {}, maxFlopRaw, maxFeeMultiplierRaw }) {
      const activeSdk = sdk || deps.sdk || await import('@flop-labs/sdk');
      if (typeof activeSdk.quoteDirectSession !== 'function') {
        throw new Error('SDK quoteDirectSession API is unavailable.');
      }
      if (!deps.api) {
        throw new Error('Connected read-only FLOP API client is required for live session quoting.');
      }
      const promptText = typeof request.prompt === 'string'
        ? request.prompt
        : `${request.prompt?.instructions ?? ''}\n\n${request.prompt?.input ?? ''}`.trim();
      return activeSdk.quoteDirectSession({
        api: deps.api,
        signer: { address: cfg.flopAgentAddress },
        miner: request.miner ?? cfg.flopMiner,
        model: request.model ?? cfg.flopModel,
        endpoint: request.endpoint ?? cfg.flopMinerEndpoint,
        indexerUrl: cfg.flopIndexerUrl,
        via: 'offer',
        maxFlop: maxFlopRaw,
        maxTokens: cfg.flopMaxTokens,
        maxFeeMultiplierRaw,
        prompt: promptText
      });
    },

    async openAndRun({
      operationId = randomUUID(),
      config: cfg = config,
      request = {},
      evidence = {},
      quote = null,
      guardHooks = null,
      sdk: passedSdk = null
    }) {
      if (cfg.dryRun !== false || cfg.flopLiveEnabled !== true) {
        throw new Error('Live SDK session execution is blocked while DRY_RUN=true or FLOP_LIVE_ENABLED=false.');
      }
      const activeSdk = passedSdk || sdk || deps.sdk || await import('@flop-labs/sdk');
      const LongSession = activeSdk?.computeChannel?.LongSession;
      if (typeof LongSession?.open !== 'function') {
        throw new Error('SDK 0.19.0 computeChannel.LongSession.open is unavailable.');
      }

      const endpoint = request.endpoint ?? cfg.flopMinerEndpoint;
      if (!isAllowedEndpointUrl(endpoint)) {
        throw new Error('Live session execution requires a valid HTTPS miner endpoint.');
      }

      const enclaveKey = hexToBytes32(evidence?.enclaveKey ?? request.enclaveKey, 'enclaveKey');
      const modelIdentity = evidence?.modelIdentity ?? request.modelIdentity;
      if (!modelIdentity || typeof modelIdentity !== 'object') {
        throw new Error('Verified modelIdentity metadata is required before opening a LongSession.');
      }

      if (!deps.submitter && !deps.signer) {
        throw new Error(
          'Live execution remains fail-closed: no SDK SpendingSubmitter (wallet signer) is wired in this environment. No channel was opened and no signing was attempted.'
        );
      }

      const maxChannelPlanckForSubmitter = flopToRaw(cfg.flopMaxPerRequest);
      const managedSubmitter = createManagedSpendingSubmitter({
        config: cfg,
        api: deps.api ?? null,
        signer: deps.signer ?? null,
        delegateSubmitter: deps.submitter ?? null,
        maxSpendRaw: maxChannelPlanckForSubmitter,
        waitForFinality: true
      });

      const genesisHash = request.genesisHash ?? deps.genesisHash ?? deps.api?.genesisHash?.toHex?.();
      if (!genesisHash) {
        throw new Error('Verified chain genesisHash is required to initialize FileSpendJournal.');
      }

      const journalDir = resolve(deps.journalDir || '.malto-flops-spend-journal');
      const journal = deps.journal || createSdkSpendJournal({
        dir: journalDir,
        genesis: genesisHash,
        owner: cfg.flopAgentAddress,
        sdk: activeSdk
      });

      const maxChannelPlanck = flopToRaw(cfg.flopMaxPerRequest);
      const budgetPlanck = flopToRaw(cfg.flopDailyBudget);
      const turnTimeoutSeconds = Math.max(15, Math.ceil((deps.turnTimeoutMs ?? 60_000) / 1000));
      const windowSeconds = Math.max(turnTimeoutSeconds + 30, deps.windowSeconds ?? 300);
      const maxLockSeconds = Math.max(windowSeconds, deps.maxLockSeconds ?? 600);

      const session = await LongSession.open({
        api: deps.api,
        submitter: managedSubmitter,
        journal,
        miner: request.miner ?? cfg.flopMiner,
        endpoint,
        modelIdentity,
        enclaveKey,
        expectedOfferEnclaveKey: enclaveKey,
        indexerUrl: cfg.flopIndexerUrl,
        windowSeconds,
        maxLockSeconds,
        maxChannelPlanck,
        topUpPlanck: 'required',
        budgetPlanck,
        maxTurns: cfg.flopMaxRequests || 1,
        worstCaseTurnGn: deps.worstCaseTurnGn ?? defaultWorstCaseTurnGn,
        turnTimeoutSeconds,
        turnSignal: deps.turnSignal,
        ...(deps.runtime ? { runtime: deps.runtime } : {})
      });

      const promptText = typeof request.prompt === 'string'
        ? request.prompt
        : `${request.prompt?.instructions ?? ''}\n\n${request.prompt?.input ?? ''}`.trim();
      const requestId = request.requestId || buildRequestId(operationId, promptText);
      const envelope = request.envelope ?? {
        messages: [
          ...(request.prompt?.instructions ? [{ role: 'system', content: request.prompt.instructions }] : []),
          { role: 'user', content: request.prompt?.input ?? promptText }
        ],
        max_tokens: cfg.flopMaxTokens ?? 1024
      };

      const turnStore = deps.verifiedTurnStore
        ?? (guardHooks?.verifiedTurnStore ?? createDurableTurnStore({
          storePath: deps.verifiedTurnsPath || `${cfg.flopLedgerPath || '.malto-flops-ledger.json'}.verified-turns.json`
        }));
      const turnKey = `${operationId}:${requestId}`;

      let turnResult = null;
      let report = null;
      let primaryError = null;

      const agentSendMs = now();
      if (typeof agentSendMs !== 'number' || !Number.isFinite(agentSendMs) || agentSendMs < 0) {
        throw new Error('Invalid agentSendMs timestamp captured before LongSession turn; refusing to execute turn.');
      }

      try {
        turnResult = await session.turn(envelope, {
          requestId,
          onText: deps.onText,
          acceptReceipt: async (receipt) => {
            const agentRecvMs = now();
            if (typeof agentRecvMs !== 'number' || !Number.isFinite(agentRecvMs) || agentRecvMs < agentSendMs) {
              throw new Error('Invalid receipt reception timestamp (agentRecvMs); refusing payment ACK (fail-closed).');
            }
            const ackTiming = { agentSendMs, agentRecvMs };
            const timingCheck = guardHooks?.verifyReceiptForAck
              ? guardHooks.verifyReceiptForAck({ receipt, ackTiming })
              : { timingStatus: 'Invalid', ackAllowed: false, reason: 'Receipt timing validator hook is missing; refusing payment ACK (fail-closed).' };
            if (!timingCheck?.ackAllowed || timingCheck.timingStatus !== 'Eligible') {
              throw new Error(`Receipt timing check refused ACK [${timingCheck?.timingStatus || 'Invalid'}]: ${timingCheck?.reason || 'unverified timing'}`);
            }
            const claim = {
              operationId,
              requestId,
              turnKey,
              channelId: receipt?.channelId ?? null,
              agentSendMs,
              agentRecvMs,
              timingStatus: timingCheck.timingStatus,
              verifiedAt: new Date(agentRecvMs).toISOString()
            };
            const existingRecord = typeof turnStore.getRecord === 'function'
              ? await turnStore.getRecord(turnKey)
              : null;
            if (existingRecord?.acked) {
              throw new Error(`Duplicate TurnAck blocked for durably ACKed key ${turnKey}.`);
            }
            await persistVerifiedBeforeAck({
              receipt,
              claim,
              timingCheck,
              onVerified: async (verifiedReceipt, verifiedClaim) => {
                if (typeof deps.onVerified === 'function') {
                  await deps.onVerified(verifiedReceipt, verifiedClaim);
                }
                await turnStore.persistVerified(turnKey, verifiedReceipt, verifiedClaim);
              },
              sendAck: async () => {
                await turnStore.markAcked(turnKey, new Date(now()).toISOString());
                if (guardHooks?.markTurnAcked) {
                  guardHooks.markTurnAcked(turnKey);
                }
              }
            });
          }
        });
      } catch (err) {
        primaryError = err;
      } finally {
        try {
          report = await session.close();
        } catch (closeErr) {
          if (!primaryError) primaryError = closeErr;
        }
      }

      if (primaryError) {
        if (turnResult?.channelId && !primaryError.channelId) {
          primaryError.channelId = turnResult.channelId;
        }
        throw primaryError;
      }

      const unresolvedCount = Array.isArray(report?.unresolved) ? report.unresolved.length : 0;
      const settlement = report?.evidenceConflict || unresolvedCount > 0
        ? null
        : report?.settlement ?? null;

      if (!settlement || !settlement.txHash) {
        const err = new Error(
          report?.evidenceConflict
            ? 'SDK LongSession close reported an evidence conflict; operation kept unresolved for reconciliation.'
            : `SDK LongSession closed without finalized settlement txHash (${unresolvedCount} unresolved tx(s)); refusing to claim settled.`
        );
        err.channelId = turnResult?.channelId ?? null;
        err.longSessionReport = report;
        throw err;
      }

      return Object.freeze({
        channelId: turnResult?.channelId ?? null,
        requestId,
        replayed: Boolean(turnResult?.replayed),
        receipt: turnResult?.receipt ?? null,
        quotedRequiredRaw: quote?.required != null ? quote.required.toString() : null,
        settlement,
        longSessionReport: report,
        response: {
          findings: [],
          rawOutput: turnResult?.receipt?.output ?? ''
        }
      });
    }
  });
}
