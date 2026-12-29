# Malto Flops — Miner Operator Evidence Request (SDK 0.19.0)

## 1. Purpose

**Malto Flops** is an independent, dry-run-first GitHub pull request code review and FLOP Testnet inference client. Before enabling any live inference or escrow channel with a miner, Malto Flops enforces strict client-side cryptographic verification against `@flop-labs/sdk@0.19.0`.

No live inference, wallet signing, or FLOP spend has been initiated. We are requesting **public, freshly signed attestation metadata only**.

## 2. Network & SDK Reference

- **Network:** FLOP Testnet
- **RPC Endpoint:** `wss://testnet.flop.network/`
- **Expected Genesis Hash:** `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`
- **SDK Version:** `@flop-labs/sdk@0.19.0` (`dist/miner-admission.js`, `computeChannel.fetchSessionInfoEvidence`)
- **Signing Domain:** `flop-miner-endpoint-v1`
- **Freshness Cadence:** `ENDPOINT_AD_REPUBLISH_MS = 300000` (5 minutes; `MinerEndpointAd` has no `expiry` field — freshness is enforced via `issued_at_ms`)

## 3. Security Warning (Forbidden Sensitive Fields)

**DO NOT share private keys, mnemonics, seeds, keystore files, passwords, authorization headers, secrets, or API tokens.**

Any submitted file containing forbidden key names matching `/private.?key|mnemonic|seed|keystore|secret|password|authorization|token/i` is rejected automatically (`status: "secret_field_rejected"`) without modifying the Evidence Store.

## 4. The Four Required Core Evidences

### 4.1 `signed_endpoint_ad` (`endpointAd`)

- **Expected data structure:** Exact 7-field JSON object (`account_id`, `genesis_hash`, `enclave_key`, `endpoint`, `model_identity_hash`, `issued_at_ms`, `signature`). Hex fields must be lowercase **without** `0x` prefix (`account_id`/`genesis_hash`/`enclave_key`/`model_identity_hash`: 64 hex chars; `signature`: 128 hex chars).
- **Producing party:** Miner operator, signed with the miner account's `sr25519` key.
- **Signature / verification method:** `sr25519Verify` over canonical `flop-miner-endpoint-v1` bytes:
  ```text
  "flop-miner-endpoint-v1"
    || genesis(32)
    || account(32)
    || enclave_key(32)
    || u32le(byte_length(endpoint)) || endpoint (canonical HTTPS origin)
    || model_identity_hash(32)
    || u64le(issued_at_ms)
  ```
- **Validity window:** `issued_at_ms` within `ENDPOINT_AD_REPUBLISH_MS = 300000` ms (5 minutes) and not future-dated beyond skew tolerance.
- **Required identity & matching fields:** `account_id` (decoded `minerAccount`), `genesis_hash` (Testnet genesis), `enclave_key` (matches `enclaveKey` & offer), `endpoint` (canonical HTTPS origin with no path/query/fragment/trailing slash), `model_identity_hash` (matches `blake2_256("flop-model-identity-v1" || ...)`).
- **Acceptance / rejection conditions:** Accepted only when schema has exactly the 7 fields, signature verifies, freshness holds, and all 5 bindings match. Rejected on extra/missing fields, `0x` prefixes, invalid signature, stale/future `issued_at_ms`, non-canonical HTTP/HTTPS endpoint, or any mismatch.
- **Sensitive fields NOT to share:** Miner private key, mnemonic, seed, keystore JSON, or signing password.

### 4.2 `model_registry` (`modelRegistry` + `modelIdentity`)

- **Expected data structure:**
  - `modelIdentity`: `requestedSlug`, `registryModel`, `registryVersion`, `modelHash` (32-byte hex), `precision` (`u8` integer 0–255), `decodePolicyHash` (32-byte hex), `measuredRoot` (32-byte hex), `backendModelName`.
  - `modelRegistry`: `modelHash`, `measuredRoot`, `precision`, `finalizedBlock`, `observedAt`, `expiresAt`, `source`.
- **Producing party:** Read-only finalized chain / model registry observation (never mock in production).
- **Signature / verification method:** Byte-for-byte `modelIdentityHash` verification via `blake2_256("flop-model-identity-v1" || lp(requestedSlug) || lp(registryModel) || lp(registryVersion) || modelHash(32) || precision(u8) || decodePolicyHash(32) || measuredRoot(32) || lp(backendModelName))`, plus exact match of `modelRegistry.modelHash`, `modelRegistry.measuredRoot`, and `modelRegistry.precision`.
- **Validity window:** Valid ISO-8601 UTC `observedAt` and `expiresAt` with `expiresAt > observedAt` and `expiresAt > now` (not future-dated).
- **Required identity & matching fields:** 64-hex `modelHash`, 64-hex `measuredRoot`, integer `precision`, non-empty `source`.
- **Acceptance / rejection conditions:** Accepted when non-empty 32-byte hashes and precision match `modelIdentity`, `source` is present, and timestamps are fresh. Rejected on empty/mismatched `modelHash`/`measuredRoot`, precision mismatch, missing `source`, invalid TTL, future-dated or expired window.
- **Sensitive fields NOT to share:** Internal registry credentials, API tokens, or private model weights.

### 4.3 `enclave_offer_match` (`offer` + `enclaveKey`)

- **Expected data structure:** `offer` object containing `offerNonce`, `enclaveKey` (32-byte hex), `expiryBlock`, `finalizedBlock` (optional in schema), `observedAt`, `expiresAt`, `source`; paired with top-level `enclaveKey`.
- **Producing party:** Finalized signed offer observation from the FLOP Testnet offer feed / chain.
- **Signature / verification method:** Exact normalized 32-byte hex equality between `offer.enclaveKey`, top-level `enclaveKey`, `endpointAd.enclave_key`, and `sessionProof.enclaveKey`.
- **Validity window:** Valid ISO-8601 UTC `observedAt` and `expiresAt` with `expiresAt > observedAt` and `expiresAt > now` (not future-dated); offer block must not be expired.
- **Required identity & matching fields:** Non-empty 64-hex `enclaveKey`, non-empty `source`, `offerNonce`, `expiryBlock`.
- **Acceptance / rejection conditions:** Accepted when `enclaveKey` is valid 32-byte hex matching target and offer is fresh with `source`. Rejected on missing/empty/mismatched `enclaveKey`, missing `source`, expired or future-dated timestamps.
- **Sensitive fields NOT to share:** Enclave private key, attestation signing secret, or wallet credentials.

### 4.4 `session_proof` (`sessionProof`)

- **Expected data structure:** `sessionProof` object containing `trusted` (`boolean`), `isReady` (`boolean`), `enclaveKey` (32-byte hex), `genesisHash` (32-byte hex), `observedAt`, `expiresAt`, `source`.
- **Producing party:** Live miner v2 session-info endpoint queried via `@flop-labs/sdk@0.19.0` `computeChannel.fetchSessionInfoEvidence`.
- **Signature / verification method:** Client verification via `computeChannel.fetchSessionInfoEvidence` returning challenge/proof; bundle validation requires `trusted === true`, `isReady === true`, and exact matching `genesisHash` and `enclaveKey`.
- **Validity window:** Valid ISO-8601 UTC `observedAt` and `expiresAt` (SDK helper sets 5-minute TTL = `300_000` ms) with `expiresAt > observedAt` and `expiresAt > now`.
- **Required identity & matching fields:** Non-empty 64-hex `genesisHash`, non-empty 64-hex `enclaveKey`, non-empty `source`, `trusted: true`, `isReady: true`.
- **Acceptance / rejection conditions:** Accepted only when `trusted === true`, `isReady === true`, `source` present, `genesisHash` and `enclaveKey` match targets, and window is fresh. Rejected if `trusted !== true`, `isReady !== true`, missing/mismatched `genesisHash` or `enclaveKey`, missing `source`, or expired/future-dated window.
- **Sensitive fields NOT to share:** Session bearer tokens, authorization headers, private keys, or internal endpoint secrets.

## 5. How to Deliver Safely

1. Start from `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.template.json` (PLACEHOLDER only — do **not** submit the template itself).
2. Populate all real public fields, remove `"isTemplate": true`, set `"isMock": false`, and optionally compute `bundleHash`.
3. Deliver **only** the public JSON bundle via a trusted channel. Do **not** include secrets.
4. Client verification commands (read-only / offline verification):

```powershell
npm start -- --miner-evidence-bundle-import <path-to-production-bundle.json> --json
npm start -- --miner-operator-status --json
npm start -- --miner-preflight --json
```

For single-ad verification:

```powershell
npm start -- --miner-evidence-import <path-to-signed-ad.json> --json
```
