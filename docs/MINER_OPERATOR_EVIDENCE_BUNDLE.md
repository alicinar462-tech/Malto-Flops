# Malto Flops — Miner Operator Evidence Bundle (SDK 0.19.0)

This specification defines the single, secret-free JSON bundle requested from a FLOP Testnet miner operator to verify live integration readiness under **Malto Flops** (`@flop-labs/sdk@0.19.0`).

> **Security rule:** NEVER include or request private keys, mnemonics, seed phrases, keystores, API tokens, authorization headers, or passwords in this bundle. Any bundle containing secret-like fields is rejected automatically (`secret_field_rejected`) without modifying the Evidence Store.

## Template vs. Production Bundle Separation

- **Template file:** `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.template.json`
  - Contains `PLACEHOLDER` values only, plus `"isTemplate": true` and `"isMock": true`.
  - **Blocked from import:** `validateEvidenceBundle` strictly rejects any bundle with `isTemplate: true` (`status: "template_bundle_rejected"`), even when `allowMock: true`.
- **Production bundle:** Submitted by the real miner operator.
  - Must omit `isTemplate` (or set it to `false`).
  - Must set `"isMock": false`.
  - Must contain real, fresh, public cryptographic evidence matching the four required evidence types in `docs/MINER_OPERATOR_EVIDENCE_REQUEST.md`.

## Required Top-Level Fields

| # | Field | Type | Description |
|---|-------|------|-------------|
| 1 | `version` | `1` | Bundle schema version. |
| 2 | `isMock` | `boolean` | Must be `false` for real operator evidence. Mock bundles are never accepted as live evidence. |
| 3 | `endpointAd` | `object` | Exact `sr25519`-signed `MinerEndpointAd` (`flop-miner-endpoint-v1`, 5-minute `ENDPOINT_AD_REPUBLISH_MS = 300_000` window). |
| 4 | `minerAccount` | `string` | Miner SS58 address matching `endpointAd.account_id`. |
| 5 | `endpoint` | `string` | Canonical HTTPS origin matching `endpointAd.endpoint`. |
| 6 | `modelIdentity` | `object` | `requestedSlug`, `registryModel`, `registryVersion`, `modelHash`, `precision`, `decodePolicyHash`, `measuredRoot`, `backendModelName`. |
| 7 | `modelRegistry` | `object` | Finalized registry proof (`modelHash`, `measuredRoot`, `precision`, `finalizedBlock`, `observedAt`, `expiresAt`, `source`). |
| 8 | `enclaveKey` | `string` | 32-byte hex enclave key (`0x...`) matching `endpointAd.enclave_key`, `offer.enclaveKey`, and `sessionProof.enclaveKey`. |
| 9 | `offer` | `object` | Fresh signed offer metadata (`offerNonce`, `enclaveKey`, `expiryBlock`, `finalizedBlock`, `observedAt`, `expiresAt`, `source`). |
| 10 | `sessionProof` | `object` | Fresh verified session proof metadata (`trusted`, `isReady`, `enclaveKey`, `genesisHash`, `observedAt`, `expiresAt`, `source`). |
| 11 | `genesisHash` | `string` | Expected FLOP Testnet genesis hash (`0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`). |
| 12 | `timestamps` | `object` | `{ observedAt, expiresAt }` ISO-8601 UTC timestamps covering the bundle window. |
| 13 | `bundleHash` | `string` (optional) | Lowercase SHA-256 hex digest of the canonical bundle payload (`computeBundleHash`); verified if present. |

## Import Acceptance Rules (Fail-Closed)

A bundle is accepted into the Evidence Store only if **all** of the following hold:
1. Valid JSON object with `version === 1` and all required fields present.
2. No forbidden secret keys anywhere in the payload.
3. Not a template (`isTemplate !== true`) and not mock (`isMock !== true` in production).
4. `bundleHash` matches canonical SHA-256 digest when provided.
5. `genesisHash` matches expected FLOP Testnet genesis (64 hex chars).
6. `minerAccount`, `endpoint`, and `enclaveKey` match expected bindings.
7. `endpointAd` passes strict 7-field schema validation, `sr25519` signature check, and 5-minute freshness window.
8. `modelRegistry` has non-empty 32-byte `modelHash` and `measuredRoot` plus matching integer `precision`, `source`, and fresh window.
9. `offer` has non-empty 32-byte `enclaveKey` matching target, `source`, and fresh window.
10. `sessionProof` has `trusted: true`, `isReady: true`, non-empty matching `genesisHash` and `enclaveKey`, `source`, and fresh window.
11. Re-importing the exact same bundle is **idempotent** (`appendEvidenceRecordsToStore` deduplicates by `evidenceHash`).
12. Any failure leaves the existing Evidence Store untouched and keeps `eligible: false`.

## Short Delivery Instructions

1. Copy `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.template.json` to a new file outside version control.
2. Replace every `PLACEHOLDER` value with fresh, real, public evidence produced by your miner/chain observation.
3. Remove `"isTemplate": true` and set `"isMock": false`.
4. Confirm zero secrets are present, then share the JSON file via a trusted channel.
5. Validate locally using `docs/MINER_OPERATOR_HANDOFF_CHECKLIST.md`:

```powershell
npm start -- --miner-evidence-bundle-import <path-to-bundle.json> --json
npm start -- --miner-discovery --model qwen/qwen3-14b --flop 3 --operator-bundle <path-to-bundle.json> --json
npm start -- --miner-operator-status --json
npm start -- --miner-preflight --json
```

> **Session proof note:** Live session proof retrieval (`POST <endpoint>/session/info-proof` in `@flop-labs/sdk@0.19.0`) requires a `POST` exchange with a fresh 32-byte random challenge and is therefore **disabled** during read-only discovery (`GET` only). Operators must supply verified `sessionProof` metadata in the bundle (never secrets or private keys).
