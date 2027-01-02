# Malto Flops

Malto Flops retrieves GitHub pull request diffs and reviews them with a local deterministic provider, the optional OpenAI provider, or an explicitly selected FLOP Testnet miner. GitHub reads remain read-only; comments are never published.

## Requirements and install

- Node.js 22 or later (`engines.node: ">=22"`)
- npm

```powershell
npm install
npm run setup
npm test
npm run check
```

This workspace targets `@flop-labs/sdk` **0.20.0** (verified with Testnet runtime spec `1014062`), and `package-lock.json` (`lockfileVersion: 3`) is aligned with `package.json`. Wallet loading supports both **`sr25519`** and **`ed25519`** Polkadot JSON keystores (including Technocore DID Studio `pkcs8/ed25519` v3 keystores) selected strictly from `encoding.content`. `npm run setup` creates `.env` from `.env.example` only when `.env` does not already exist. Keep keystores, passwords, tokens, and seed phrases out of Git.

## Safety defaults

- `DRY_RUN=true` and `FLOP_LIVE_ENABLED=false` are the defaults in `src/config.mjs` and `.env.example`.
- `FLOP_MAX_TOKENS` defaults to `1024` (set `2048` explicitly in `.env` only when needed).
- `runFlopReview` (`--live-once --authorize-live-once`) remains **fail-closed**: it validates live-mode opt-ins and single-request limits, then stops without signing or sending transactions because official public GET retrieval for signed endpoint advertisements is not documented.

## GitHub review providers

```powershell
# Local deterministic checks; no AI key or inference service
npm start -- --repo owner/repository --pr 123 --provider local

# JSON output
npm start -- --repo owner/repository --pr 123 --provider local --json

# OpenAI Responses API (requires OPENAI_API_KEY and OPENAI_MODEL; requires DRY_RUN=true)
npm start -- --repo owner/repository --pr 123 --provider openai

# FLOP Testnet read-only quote preview (requires DRY_RUN=true)
npm start -- --repo owner/repository --pr 123 --provider flop
```

Providers receive only prepared changed-file patches (`MAX_DIFF_CHARS`, default `14000`). Findings are validated against changed paths, line numbers, and evidence, then deduplicated. PR code is never executed.

## CLI command reference

- **Review**: `--repo owner/repository --pr N --provider local|openai|flop [--json]`
- **Live-once (fail-closed)**: `--repo owner/repository --pr N --live-once --authorize-live-once [--json]`
- **Preflight & health**: `--preflight [--json]`
- **Connectivity diagnostics**: `--connectivity [--json]`
- **Miner discovery & registry**: `--discover [--model ID] [--full] [--diagnostics] [--json]`, `--models [--json]`, `--miners [--verified] [--json]`, `--miner-info SS58 [--json]`, `--import-miner-ad FILE [--json]`, `--verify-miner SS58 [--json]`
- **Ledger, reconciliation & vouchers**: `--report [--json]`, `--reconcile [--json]`, `--voucher-status [--json]`
- **Workload catalog & planning (dry-run)**: `--tasks [--json]`, `--workload-plan (--task ID | --category C | --difficulty D | --random N | --all) --session-budget-flop N --per-task-budget-flop N [--parallel P] [--max-task-turns T] [--max-task-tokens K] [--task-timeout-ms MS] [--json]`, `--workload-report [--json]`
- **Saved workload validators**: `--validator-coverage [--json]`, `--validate-results [--json]`, `--validate-task ID [--json]`, `--validate-category C [--json]`, `--validate-all [--json]`

## Architecture and safety modules (Stages 1–5)

### SDK 0.19.0 compatibility (`src/flop/sdk-compat.mjs`, `src/flop/discovery.mjs`)
- Enforces mandatory 32-byte `Uint8Array` `enclaveKey` during finalized offer validation and pinned-offer guards (missing, null, wrong-type, or wrong-length keys are rejected).
- Centralizes SDK 0.19.0 `MinerHttpError` / retryable close-error classification and BigInt-safe helpers.
- `src/flop/miner-ranking.mjs` uses `BigInt` comparisons, treats `capacityHint` as `hint_only`, and leaves unverified metrics as `null` / `unavailable` / `insufficient_data`.

### Network health & quote economics gate (`src/flop/network-health.mjs`, `src/flop/preflight.mjs`)
- Evaluates `nextFeeMultiplier` (default cap `FLOP_MAX_FEE_MULTIPLIER=50`), best-to-finalized block lag (`FLOP_MAX_FINALITY_LAG_BLOCKS=20`), RPC reachability, latency, and finalized-head freshness.
- Missing network telemetry is marked `unavailable` rather than zero or healthy.
- Uses SDK `quoteDirectSession` and separates `fee`, `escrow`, `required`, `free`, `minimumMinerPaid`, `refundFee`, and `refundFeeCovered`. Blocks preflight if balance is insufficient, refund fee is uncovered, or the fee multiplier exceeds the safe cap.

### Multi-turn session guard (`src/flop/session-guard.mjs`, `src/workloads/turn-engine.mjs`)
- `evaluateChannelRemainingTime` computes remaining blocks with `BigInt` precision using `openedAt`, `maxDuration`, finalized head, RPC lag, and safety buffers (`FLOP_CLOSE_SAFETY_BUFFER_BLOCKS=30`, `FLOP_MIN_TURN_BUFFER_BLOCKS=10`). Unknown durations are rejected fail-closed.
- `evaluateReceiptForAck` separates `Eligible`, `Ambiguous`, and `Invalid` receipt timing states; only verified `Eligible` receipts may proceed to ACK.
- `persistVerifiedBeforeAck` persists verified output/evidence in `onVerified` **before** payment ACK is sent; persistence failure blocks ACK.
- `closeLongSessionSafely` retries the **same** signed close payload on transient close errors, stops immediately on permanent errors, prevents overlapping close calls, and reports finalized close only after on-chain confirmation.

### Recovery, refund economics & reconciliation (`src/flop/refund.mjs`, `src/flop/reconcile.mjs`)
- `reconcileLedger` checks `reserved`, `unknown`, and `pending-settlement` ledger entries against finalized chain state (`reader.channel(channelId)`) without resubmitting inference, ACK, payment, or refund transactions.
- `ledgerStatus` and `chainState` are stored and reported separately.
- `evaluateRefundEconomics` tracks `escrowRaw`, `minerPaidRaw`, `burnedRaw`, `unusedEscrowRaw`, `refundFeeRaw`, `estimatedRefundRaw`, and `finalizedRefundedRaw` with `BigInt` precision. Missing data is `unavailable`, unfinalized state is `pending`, and automatic refund is blocked when `refundFee > escrow`, `refundFee > unusedEscrow`, `refundFeeCovered === false`, balance is insufficient, or finality is absent.
- When FLOPScan is unreachable or returns `404`, `classifyChainOnlyReconciliation` performs chain-only reconciliation without fabricating `settled` payout breakdowns.
- `detectChainExplorerConflict` flags disagreements between finalized chain state and FLOPScan as `conflict: true` / `status: 'unknown'` without silently overwriting either source.

## Configuration reference

Defaults below match `src/config.mjs` and `.env.example`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DRY_RUN` | `true` | Keeps reviews/quotes read-only |
| `FLOP_LIVE_ENABLED` | `false` | Second explicit opt-in required alongside `DRY_RUN=false` |
| `LOG_LEVEL` | `info` | Logging verbosity |
| `GITHUB_TOKEN` | *(empty)* | Read-only GitHub token for private repositories |
| `GITHUB_API_URL` | `https://api.github.com` | GitHub REST API base URL |
| `MAX_DIFF_CHARS` | `14000` | Maximum prepared PR diff size |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | *(empty)* | Required only for `--provider openai` |
| `FLOP_NETWORK` | `testnet` | `testnet` or `mainnet` |
| `FLOP_GATEWAY_URL` | `https://gateway.testnet.flop.network` | Official Gateway model catalog |
| `FLOP_INDEXER_URL` | `https://mailbox.testnet.flop.network` | Official Testnet offer mailbox feed |
| `FLOP_FLOPMESH_URL` | `https://flopmesh.com` | Optional mesh URL |
| `FLOP_COMMUNITY_DIRECTORIES` | *(empty)* | Semicolon-separated HTTPS JSON directory URLs |
| `FLOP_MINER_REGISTRY_PATH` | `.malto-flops-miners.json` | Local miner discovery registry |
| `FLOP_DISCOVERY_MAX_MINERS` | `100` | Discovery scan candidate cap |
| `FLOP_DISCOVERY_CONCURRENCY` | `3` | Concurrent discovery probes (1–4) |
| `FLOP_AGENT_ADDRESS` | *(empty)* | Expected Agent SS58 address |
| `FLOP_MINER`, `FLOP_MINER_ENDPOINT` | *(empty)* | Explicit miner SS58 and HTTPS endpoint |
| `FLOP_ENDPOINT_AD_FILE`, `FLOP_ENDPOINT_AD_FILES` | *(empty)* | Signed miner endpoint-advertisement JSON file(s) |
| `FLOP_MODEL`, `FLOP_MODEL_HASH`, `FLOP_MODEL_PRECISION` | *(empty)* / `1` | Model identity and precision (0–5) |
| `MAX_REVIEW_SPEND_FLOP`, `MAX_DAILY_SPEND_FLOP` | `0` | Review/daily spending caps |
| `FLOP_MAX_PER_REQUEST`, `FLOP_REQUEST_ESCROW`, `FLOP_DAILY_BUDGET` | `0` | FLOP request/escrow/daily limits |
| `FLOP_MAX_REQUESTS` | `1` | Request count limit |
| `FLOP_MAX_TOKENS` | `1024` | Per-turn completion token limit |
| `FLOP_MAX_FEE_MULTIPLIER` | `50` | Maximum allowed `nextFeeMultiplier` ratio |
| `FLOP_MAX_FINALITY_LAG_BLOCKS` | `20` | Maximum allowed best-to-finalized block lag |
| `FLOP_CLOSE_SAFETY_BUFFER_BLOCKS` | `30` | Safety buffer before session max duration close |
| `FLOP_MIN_TURN_BUFFER_BLOCKS` | `10` | Minimum remaining buffer required to start a turn |
| `FLOP_WALLET_KEYSTORE` | *(empty)* | Path to encrypted Polkadot JSON keystore (keep outside Git) |
| `FLOP_KEY_PASSWORD_ENV` | `FLOP_KEY_PASSWORD` | Env var name containing keystore password |
| `FLOP_LEDGER_PATH` | `.malto-flops-ledger.json` | Local durable JSON operation ledger |

## Known limitations

- No live end-to-end signed session execution is enabled through `runFlopReview` (`fail-closed`).
- Signed miner endpoint advertisements have no documented official public GET route and must be supplied locally or via an explicitly configured directory.
- Verified voucher balance/history queries remain `unavailable` until an authoritative on-chain asset binding is documented.
- When FLOPScan is unreachable, finalized `Closed` channels stay `pending` because payout breakdowns (`minerPaid`, `burned`, `refunded`) require explorer data or event decoding.
- The 50-task workload catalog supports planning, reporting, and saved-output validation; live multi-turn workload submission from the CLI is not yet wired to a live wallet.

## SDK 0.19.0 Integration & Agent Miner Commands

New read-only and dry-run commands verified against `@flop-labs/sdk@0.19.0`:

```powershell
npm start -- --miner-status [--json]
npm start -- --voucher-status [--json]
npm start -- --miner-worker-status [--json]
npm start -- --miner-worker-start [--json]
npm start -- --miner-worker-stop [--json]
```

Key SDK 0.19.0 integration guards:

- **Signed session proofs (`src/flop/session-proof.mjs`)**: Wraps `fetchProvenSessionInfo`, `verifyProvenSessionInfo`, and `verifySessionInfoEvidence`. `selfReportedZeroDataRetention` is explicitly isolated as an unverified claim and never used for routing or eligibility.
- **Persistent stores & DA guard (`src/flop/sdk-stores.mjs`)**: Wraps `FileSessionStore`, `FileSpendJournal`, `AgentSessionClient`, and `HttpSessionTransport` (HTTPS-only, blocked when `DRY_RUN=true`). `RetentionClass.Ephemeral` and `HttpValidatorDa` refs are never accepted as permanent DA proof.
- **Independent voucher tracking (`src/flop/vouchers.mjs`)**: Tracks `Agent`, `MinerInferenceFee`, and `MinerBlockReward` independently with `verified`, `pending`, `unavailable`, and `unknown` states.
- **Dry-run Agent Miner worker (`src/miner/`)**: Standalone lifecycle state machine and 8-stage task pipeline locked to `DRY_RUN=true` and `FLOP_LIVE_ENABLED=false`.

## Native Testnet Faucet Request & Retry Scheduler (Stage AA)

Independent FLOP Testnet faucet workflow using the official endpoint (`https://faucet.flop.network`) and `@flop-labs/sdk@0.19.0` protocol rules. Inference and payment defaults (`DRY_RUN=true`, `FLOP_LIVE_ENABLED=false`) remain unchanged.

```powershell
# Read-only diagnostics (never open wallet secrets to output, sign, mutate state, or send POST)
npm start -- --wallet-status [--json]
npm start -- --faucet-status [--json]
npm start -- --faucet-report [--json]
npm start -- --faucet-lock-status [--json]

# Confirmed stale/corrupt lock recovery (refuses active PIDs; never sends POST or opens wallet)
npm start -- --faucet-lock-recover --confirm [--json]

# Claim commands (explicit authorization; open wallet keystore only when signing is required)
npm start -- --faucet-request [--retry-minutes 720] [--json]
npm start -- --faucet-watch [--retry-minutes 720] [--json]
```

Configuration:
- `FLOP_FAUCET_RETRY_MINUTES=720` (default 12 hours; must be a positive integer)
- `FLOP_FAUCET_STATE_PATH=.malto-flops-faucet-state.json` (gitignored, atomic writes, file-locked)
- `FLOP_FAUCET_RECEIPT_KEY` (recommended: 64-char hex raw 32-byte key or a >=32-character passphrase with no whitespace; provision via process environment or secret manager — never commit it to Git or `.env.example`)

Retry & safety behavior:
- Checks `GET /chain` (exact Testnet genesis hash), `GET /limits` (open status, `funded`, `indexerReady`, and `/v1/testnet/agent-claims`), and diagnostic `GET /health` before signing.
- Validates receipt key policy **before** signing or persisting a new nonce (`FAUCET_KEY_INVALID` / `FAUCET_KEY_MISSING` / `FAUCET_ACL_FAILED`).
- Signs `flop-faucet-agent/v1|<genesisHash>|<ss58Address>|<nonce>` with the local keystore (`FLOP_WALLET_KEYSTORE`) only during explicit `--faucet-request` or `--faucet-watch`.
- Writes the `nonce` and `requestOutcome: "unknown"` checkpoint atomically **before** sending `POST /v1/testnet/agent-claims`. If writing fails, no claim is sent.
- Encrypts async `202` bearer receipts with AES-256-GCM (unique 12-byte IV, verified 16-byte auth tag). Restarts resume polling without re-signing or exposing tokens.
- **Windows ACL policy (fail-closed)**: POSIX `0600` alone is not sufficient on Windows NTFS. A local `.key` file may only be used when read-only `icacls` inspection confirms owner full control `(F)`, no broad principals (`Everyone`, `BUILTIN\Users`, `Authenticated Users`), and **no inherited `(I)` ACEs**. If inherited ACEs remain (common in some sandboxed/shared folders), key creation and use fail closed with `FAUCET_ACL_FAILED`. Use `FLOP_FAUCET_RECEIPT_KEY` via your OS secret store or process environment instead of relying on a local `.key` file.
- **Missing or changed encryption key**: Never generate a new key automatically or delete/overwrite an existing encrypted receipt. Restore the original `FLOP_FAUCET_RECEIPT_KEY` (or `.key` file) and resume polling with the preserved `currentNonce`.
- **Unknown / pending claims**: Never replace a `pending` or `unknown` claim with a new nonce. Already-finalized claims are never resubmitted.
- **Lock controls**: `--faucet-lock-status` is strictly read-only. `--faucet-lock-recover --confirm` refuses active PIDs (`FAUCET_LOCK_ACTIVE`), revalidates the lock immediately before deletion (`FAUCET_LOCK_CHANGED` if modified), provides no force override, never sends a `POST`, and keeps unresolved `requestOutcome: "unknown"` and `currentNonce` intact.

## Dynamic Miner Discovery, Offer Polling & Granular Eligibility (Stages AH–AJ)

Read-only dynamic discovery for active FLOP Testnet miners (excluding offline `m16`) using configurable discovery endpoints (`/pick`, `/live`, `/api/session-offers`, `/api/miners`):

```powershell
# Dynamic miner selection, live check, bounded signed-offer polling, escrow check, and 8-stage eligibility report (read-only)
npm start -- --miner-discovery --model qwen/qwen3-14b --flop 3 --offer-poll-attempts 3 --offer-poll-interval-ms 250 [--operator-bundle path/to/bundle.json] --json

# Offline operator evidence bundle import (fails closed on mock/template/secrets/invalid signatures)
npm start -- --miner-evidence-bundle-import path/to/bundle.json --json

# Live miner list sorted least loaded first (read-only)
npm start -- --miner-live-list --json
```

Safety guarantees & polling behavior:
- Reuses HTTPS-only, SSRF, and `redirect: 'error'` protections from `src/flop/directory-providers/index.mjs`. Only read-only `GET` requests are issued; invalid/SSRF URLs fail fast without retrying.
- `pollDynamicSessionOffers` polls `/api/session-offers` with configurable `--offer-poll-attempts` (1–10, default `3`), `--offer-poll-interval-ms` (0–30000, default `250`), and strict request timeouts, stopping early as soon as sufficient offer evidence is returned and handling transient empty feeds, HTTP errors, timeouts, and malformed JSON safely.
- Strips executable `command` / `docker_command` / `shell` / `exec` / `cli` fields from API responses and never executes them.
- Excludes offline miner `m16` from active selection and candidate eligibility reports.
- Compares requested escrow against `/pick` `min_escrow_flop` and signed offer minimums without silently increasing spending.
- Verifies signed offers using `@flop-labs/sdk@0.19.0` (`computeChannel.sessionOfferMessage`, `computeChannel.verify`, `computeChannel.sameSessionAccount`) and rejects invalid signatures, expired or future-dated offers, identity/endpoint/model/`modelHash` mismatches (including missing `modelHash` when expected), and insufficient escrow.
- Reports 8 granular eligibility stages per candidate: (1) Miner discovered, (2) Miner advertised, (3) Signed session offer found, (4) Signed session offer verified, (5) Signed endpoint advertisement found, (6) Signed endpoint advertisement verified, (7) Session proof verified, and (8) Final eligibility. Unsigned metadata never results in `eligible: true`.
- **Offline operator evidence intake (Stage AK)**: `--operator-bundle FILE` validates an operator-supplied v1 JSON bundle against the discovered candidate (`genesisHash`, `miner`, `endpoint`, `enclaveKey`, 7-field `MinerEndpointAd` `sr25519` signature and 5-minute freshness, `modelRegistry`, `offer`, and `sessionProof`). Template (`isTemplate: true`), mock (`isMock: true`), secret-bearing, stale, future-dated, or mismatched bundles are rejected fail-closed and never produce `eligible: true`.
- **MinerEndpointAd acquisition & session proof status (Stages AJ–AK)**: Inspecting installed `@flop-labs/sdk@0.19.0` (`dist/miner-admission.js`, `dist/miner-admission.d.ts`) confirms `POST /miner-endpoint` (mailbox publish) and `POST <endpoint>/session/info-proof` (32-byte random challenge signed with the session/enclave key over `flop-session-info-v1` / `v2`), with **no public GET listing route** for signed `MinerEndpointAd` records. Direct remote fetching of `https://github.com/Tayadesu/flop-testnet-miners` was blocked by environment policy; public FLOP issues and the `joachimber/flop-testnet-miners` fork confirm `/live`, `/pick`, `/api/miners`, and `/api/session-offers` without a public GET endpoint-ad route.
- Persists sanitized discovery evidence separately to `.malto-flops-discovery.json` (gitignored).

## Integrated Architecture & Production Readiness

Malto Flops integrates 17 core operational areas with zero single-operator dependency and remains fail-closed by default (`DRY_RUN=true`, `FLOP_LIVE_ENABLED=false`).

- **Endpoint evidence provider (`src/flop/endpoint-evidence-provider.mjs`)**: Isolates signed `MinerEndpointAd` / `modelIdentity` / `sessionProof` retrieval behind `createOperatorBundleEvidenceProvider`, `createEvidenceStoreProvider`, and `createCompositeEndpointEvidenceProvider`.
- **Managed session lifecycle (`src/flop/session-lifecycle.mjs`)**: Unites live authorization gates, SDK `0.19.0` compatibility checks, signed evidence resolution, network health, quote economics, ledger reservation, guarded `onVerified -> sendAck` hooks, safe closure, and settlement recording. `src/flop/operator.mjs` (`runFlopReview`) delegates directly to this pipeline.
- **System readiness diagnostics (`src/flop/readiness.mjs`)**: Secret-free, read-only operational report covering all 17 components and live activation gates.
- **Deployment guide (`docs/PRODUCTION_DEPLOYMENT.md`)**: Environment, safety defaults, provider wiring, and step-by-step live activation checklist.

```powershell
# Unified read-only system readiness report
npm start -- --system-readiness [--json]
```

## Tests

```powershell
npm test
npm run check
```
