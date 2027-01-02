# Malto Flops — Production Deployment & Live Activation Guide

Malto Flops is an independent, fail-closed FLOP-powered inference client and Agent Miner worker runtime targeting `@flop-labs/sdk@0.20.0` (verified with Testnet runtime spec `1014062`) on Node.js `>=22`.

## 1. Architecture Summary

The system integrates 17 core operational areas with zero single-operator dependency:

- **Discovery & Eligibility:** `src/flop/dynamic-discovery.mjs`, `src/flop/miner-discovery.mjs`, `src/flop/miner-ranking.mjs`, `src/flop/discovery.mjs`, `src/flop/directory-providers/`
- **Provider-Isolated Evidence Intake:** `src/flop/endpoint-evidence-provider.mjs` (`EndpointEvidenceProvider` abstraction decoupling signed `MinerEndpointAd` / `modelIdentity` / `sessionProof` retrieval from core logic), `src/flop/endpoint-proof.mjs`, `src/flop/miner-evidence-bundle.mjs`, `src/flop/miner-evidence-store.mjs`, `src/flop/evidence-reconciliation.mjs`
- **Session Lifecycle & Safety:** `src/flop/session-lifecycle.mjs`, `src/flop/operator.mjs`, `src/flop/session-guard.mjs`, `src/workloads/turn-engine.mjs`, `src/flop/network-health.mjs`
- **Accounting, Recovery & State:** `src/flop/payment.mjs`, `src/flop/settlement.mjs`, `src/flop/refund.mjs`, `src/flop/reconcile.mjs`, `src/flop/ledger.mjs`, `src/flop/sdk-stores.mjs`, `src/flop/vouchers.mjs`
- **Worker Runtime & Diagnostics:** `src/miner/worker-runtime.mjs`, `src/miner/task-queue.mjs`, `src/miner/task-processor.mjs`, `src/miner/miner-state.mjs`, `src/miner/http-cancel-transport.mjs`, `src/miner/lock-diagnostics.mjs`, `src/flop/readiness.mjs`

## 2. Default Safe Mode

Out of the box, Malto Flops stays strictly fail-closed:

- `DRY_RUN=true`
- `FLOP_LIVE_ENABLED=false`
- `FLOP_NETWORK=testnet`
- `FLOP_MAX_TOKENS=1024`
- `FLOP_MAX_FEE_MULTIPLIER=50`
- `FLOP_MAX_FINALITY_LAG_BLOCKS=20`
- `FLOP_CLOSE_SAFETY_BUFFER_BLOCKS=30`
- `FLOP_MIN_TURN_BUFFER_BLOCKS=10`

No wallet, keystore, signing, channel opening, payment, or external `POST` request executes under these defaults.

## 3. Readiness Verification Command

Run the unified, read-only operational readiness check:

```powershell
npm start -- --system-readiness --json
```

This reports SDK `0.20.0` compatibility, safety flags, unresolved ledger entries, evidence store counts (real vs. mock), worker state, component coverage (`17/17`), and exact remaining live activation gates without accessing secrets or opening wallets.

## 4. Provider Abstraction for External Miner Evidence

Because signed `MinerEndpointAd` retrieval is not standardized as a public `GET` route across all operators in `@flop-labs/sdk@0.20.0`, Malto Flops isolates it behind `EndpointEvidenceProvider` (`src/flop/endpoint-evidence-provider.mjs`):

- `createOperatorBundleEvidenceProvider({ bundlePath })` — strictly validates local v1 signed JSON bundles (`allowMock: false`).
- `createEvidenceStoreProvider({ storePath })` — reads reconciled, non-mock records from the local evidence store.
- `createCompositeEndpointEvidenceProvider(providers)` — checks multiple independent sources in order and fails closed if none returns verified cryptographic evidence.

No single miner operator is required. Unsigned discovery metadata never promotes a miner to eligible status.

## 5. Production Activation Checklist

Before executing any live single-use Testnet session (`--live-once --authorize-live-once`):

1. Confirm `npm test` and `npm run check` exit with status `0`.
2. Run `npm start -- --reconcile` and resolve any `reserved`, `unknown`, or `pending-settlement` ledger entries.
3. Supply a verified `EndpointEvidenceProvider` returning a fresh, signed `MinerEndpointAd`, matching `modelIdentity`, and valid signatures.
4. The concrete `LongSession` adapter (`src/flop/sdk-session-executor.mjs`), managed `SpendingSubmitter` (`src/flop/spending-submitter.mjs`), durable pre-ACK receipt store (`createDurableTurnStore` in `src/flop/session-guard.mjs`), and canonical spending validator (`validateSpendingConfig` in `src/flop/payment.mjs`) are already implemented. At live launch time, supply real Testnet `api` and `signer`/`submitter` dependencies (or enable `autoWireLiveDependencies: true` with a configured encrypted keystore and password) so no placeholder or mock is used.
5. Configure explicit environment variables via your secret manager or `.env` (never commit secrets):
   - `FLOP_NETWORK=testnet`
   - `FLOP_AGENT_ADDRESS`, `FLOP_MINER`, `FLOP_MINER_ENDPOINT`, `FLOP_MODEL`, `FLOP_MODEL_HASH`
   - `FLOP_WALLET_KEYSTORE` and password via `FLOP_KEY_PASSWORD_ENV`
   - Positive, consistent `FLOP_REQUEST_ESCROW <= FLOP_MAX_PER_REQUEST <= FLOP_DAILY_BUDGET`
   - `FLOP_MAX_REQUESTS=1`
6. Explicitly set `DRY_RUN=false` and `FLOP_LIVE_ENABLED=true` only at execution time, and pass `--authorize-live-once`.
7. After execution, verify finalized settlement via `npm start -- --report` and `npm start -- --reconcile`.
