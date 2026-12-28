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

This workspace targets `@flop-labs/sdk` **0.19.0**, and `package-lock.json` (`lockfileVersion: 3`) is aligned with `package.json`. `npm run setup` creates `.env` from `.env.example` only when `.env` does not already exist. Keep keystores, passwords, tokens, and seed phrases out of Git.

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

## Tests

```powershell
npm test
npm run check
```
