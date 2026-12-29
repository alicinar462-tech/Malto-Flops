# Malto Flops — Miner Operator Outreach & Integration Freeze Guide

> **Status:** Integration Freeze (Stage W). New feature development is paused. `DRY_RUN=true` and `FLOP_LIVE_ENABLED=false` remain strictly enforced. No automated messages have been sent, and no live inference has been initiated.

## 1. Project Overview

- **Project:** **Malto Flops** (independent, dry-run-first GitHub pull request code review and FLOP Testnet inference client)
- **Purpose:** Evaluate AI-assisted code review workloads on FLOP Testnet with strict client-side cryptographic verification, idempotency, and auditability
- **SDK:** `@flop-labs/sdk@0.19.0`
- **Network:** FLOP Testnet (`wss://testnet.flop.network/`)
- **Expected Genesis Hash:** `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`

## 2. Verified Official & Community Discovery Channels

Only publicly verifiable channels from `@flop-labs/sdk@0.19.0` and official FLOP Network documentation are listed below. Unverified DMs or unofficial invites are **not** used.

| Channel | URL / Handle | Type | Notes |
|---------|--------------|------|-------|
| FLOP Network GitHub | `https://github.com/flop-labs/network` | Official | Primary intake, support, `OPERATOR-INTAKE.md`, `SUPPORT.md`, and `networks/testnet.md`. |
| FLOP Network Issues | `https://github.com/flop-labs/network/issues/new/choose` | Official | Directly referenced in `@flop-labs/sdk@0.19.0` `package.json` (`bugs.url`). |
| FLOP Documentation | `https://docs.flop.network/docs/sdk-references` | Official | SDK & onboarding reference (`package.json` `homepage`). |
| FLOP Q&A | `https://ask.flop.finance` | Official | Answers setup questions from published docs. |
| FLOP Labs on X | `@flop_labs` | Official | Primary public announcement channel. |
| Mailbox Offer Feed | `https://mailbox.testnet.flop.network/api/session-offers` | Official (Read-Only) | Verified reachable in Stage U (`HTTP 200`, 1 item). |
| Gateway Catalog | `https://gateway.testnet.flop.network/v1/models` | Official (Read-Only) | Verified reachable in Stage U (`HTTP 200`, 11 items). |
| FLOPScan Explorer | `https://testnet.flopscan.io/` | Official (Read-Only) | Verified reachable in Stage U (`HTTP 200`). |
| FLOPMesh Offer Feed | `https://flopmesh.com/api/session-offers` | Community (Untrusted) | Verified reachable in Stage U (`HTTP 200`, 100 items); requires full cryptographic bundle verification before trust. |

> **Important Security Note:** Official documentation warns that there is **no official Discord, Telegram, Reddit, or Medium** channel. Never trust unsolicited DMs or fake claim links. `security@flop.finance` is strictly for private vulnerability disclosures, not general miner outreach.

## 3. Four Required Evidences from the Miner Operator

Refer to `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.md` and `docs/MINER_OPERATOR_EVIDENCE_REQUEST.md` for full schemas and acceptance rules:

1. **`signed_endpoint_ad`** — Exact 7-field `sr25519`-signed `MinerEndpointAd` (`flop-miner-endpoint-v1`, 5-minute freshness window via `issued_at_ms`).
2. **`model_registry`** — Finalized `modelHash`, `measuredRoot`, and `precision` matching `modelIdentity` (`blake2_256("flop-model-identity-v1" || ...)`).
3. **`enclave_offer_match`** — Fresh offer metadata whose `enclaveKey` matches `endpointAd.enclave_key` and `sessionProof.enclaveKey`.
4. **`session_proof`** — Fresh v2 session-info proof (`trusted: true`, `isReady: true`, matching `genesisHash` and `enclaveKey`).

**Delivery Requirements:**
- Deliver **public JSON metadata only** via a trusted channel using `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.template.json` as a structural reference (remove `"isTemplate": true`, set `"isMock": false`, replace all `PLACEHOLDER` values).
- Evidence must be fresh at delivery time (`ENDPOINT_AD_REPUBLISH_MS = 300000` ms).
- **NEVER send** private keys, mnemonics, seed phrases, keystores, API tokens, authorization headers, or wallet passwords.
- Initial phase is strictly **dry-run and offline verification only**. Any future live inference requires separate explicit user approval and spending limits.

## 4. Technical English Outreach Message Template (Not Sent)

> **Usage:** Review and send manually through a verified channel when ready. Do not automate or send without user approval.

```text
Subject: FLOP Testnet Miner Integration — Public Evidence Bundle Request (Malto Flops / SDK 0.19.0)

Hi,

We are preparing Malto Flops, an independent dry-run-first AI code review client built on @flop-labs/sdk@0.19.0 targeting FLOP Testnet (genesis: 0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800).

Before requesting any live session or opening a compute channel, we run offline verification against a secret-free public JSON evidence bundle containing four fresh items:
1. signed_endpoint_ad — 7-field sr25519-signed MinerEndpointAd (flop-miner-endpoint-v1, <= 5 min old)
2. model_registry — finalized modelHash, measuredRoot, and precision matching modelIdentity
3. enclave_offer_match — current offer metadata with matching 32-byte enclaveKey
4. session_proof — fresh v2 session-info proof (trusted: true, isReady: true)

Schema and delivery instructions: docs/MINER_OPERATOR_EVIDENCE_BUNDLE.md
Checklist: docs/MINER_OPERATOR_HANDOFF_CHECKLIST.md

Security note: Please share public metadata only. Do NOT share private keys, mnemonics, seeds, keystores, passwords, or tokens.

This initial step is strictly dry-run verification only. Any live inference will require separate explicit approval, FLOP spending caps, and max inference limits.

Thank you,
Malto Flops
```

## 5. Operator Delivery & Verification Process (No Code Changes)

1. Operator prepares a fresh production bundle (`isMock: false`, no `isTemplate`) following `docs/MINER_OPERATOR_EVIDENCE_BUNDLE.md`.
2. Bundle integrity, JSON structure, secret scan, and schema (`version: 1`) are checked.
3. Signed `MinerEndpointAd` (`sr25519`, canonical HTTPS endpoint, 5-minute window) is verified.
4. `modelRegistry` (`modelHash`, `measuredRoot`, `precision`, freshness) is verified.
5. `enclave_offer_match` (`enclaveKey` consistency and freshness) is verified.
6. `session_proof` (`trusted: true`, `isReady: true`, matching `genesisHash` & `enclaveKey`) is verified against `@flop-labs/sdk@0.19.0`.
7. Bundle is imported via `npm start -- --miner-evidence-bundle-import <path> --json` (idempotent on duplicate import; leaves Evidence Store untouched on any failure).
8. Preflight is executed via `npm start -- --miner-preflight --json`.
9. Miner is **never** treated as eligible unless all checks pass.

## 6. Live Inference Pre-Approval Gate

Even after a real operator bundle passes validation, **no live inference may start automatically**. All 9 conditions below must be satisfied first:

- [ ] Production bundle verified (`isMock: false`, `isTemplate` absent, `integrityOk: true`).
- [ ] Miner preflight passed (`eligible: true`, `failedChecks: []`, `expiredChecks: []`).
- [ ] Genesis hash matched (`0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`).
- [ ] Endpoint advertisement is fresh (within 5-minute window).
- [ ] Session proof is verified (`trusted: true`, `isReady: true`).
- [ ] Explicit user approval granted for live execution.
- [ ] Maximum FLOP spend limit defined.
- [ ] Maximum inference count defined.
- [ ] Settlement and error-recovery procedure verified.
