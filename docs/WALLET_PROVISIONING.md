# Malto Flops — Secure Wallet Provisioning Guide (Windows PowerShell)

This guide configures your **existing** FLOP Testnet wallet for read-only verification and a future explicitly authorized faucet request. Never paste passwords, mnemonics, private keys, or receipt keys into chat, source files, README files, `.env.example`, or plain terminal commands saved in shell history.

## Prerequisites
- Store your existing Polkadot JSON keystore file (**`sr25519`** or **`ed25519`**, e.g. Technocore DID Studio `encoding.content = ["pkcs8", "ed25519"]`, `encoding.type = ["scrypt", "xsalsa20-poly1305"]`, `encoding.version = "3"`) **outside** the repository (for example, under a restricted folder in `%USERPROFILE%`).
- Do **not** convert, overwrite, or modify an existing keystore, and do **not** generate a new wallet automatically.
- Malto Flops reads `encoding.content` to select the matching `@polkadot/keyring` algorithm (`sr25519` or `ed25519`) and rejects any mismatch between the derived SS58 address, the keystore's declared `address`, and `FLOP_AGENT_ADDRESS`.
- Keep `DRY_RUN=true` and `FLOP_LIVE_ENABLED=false` as defaults.
- `.gitignore` already excludes `.env`, `.env.*`, `*.key`, `*.keystore`, `*.keystore.json`, `*.wallet.json`, `wallet.json`, `keystore.json`, and `.malto-flops-faucet-state.json*`.

## 1. Set Environment Variables Interactively (Current PowerShell Session Only)

Run these commands inside `C:\Projects\Malto-Flops-Gemini` so secrets stay in memory for the current session only and are not written to PowerShell history or project files:

```powershell
# Path to your existing Polkadot sr25519 or ed25519 JSON keystore (outside the repo)
$env:FLOP_WALLET_KEYSTORE = Read-Host "Path to existing FLOP Testnet keystore JSON"

# Keystore password (masked input; never printed)
$pw = Read-Host "Keystore password" -AsSecureString
$env:FLOP_KEY_PASSWORD = [System.Net.NetworkCredential]::new("", $pw).Password
Remove-Variable pw

# Receipt encryption key: 64-character hex string OR >=32-character passphrase without whitespace
# Option A: Generate a fresh random 32-byte (64-hex) key in memory (save a backup in your password manager!)
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$env:FLOP_FAUCET_RECEIPT_KEY = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
Remove-Variable bytes

# Optional: Set your expected public SS58 address to cross-check identity
# $env:FLOP_AGENT_ADDRESS = "5..."
```

> **Important**: Store a backup of your `FLOP_FAUCET_RECEIPT_KEY` in an OS secret manager or password manager before submitting any future async faucet claim. If the key is lost or changed while a receipt is pending, the encrypted receipt cannot be decrypted and **must not** be deleted or replaced with a new nonce.

## 2. Verify Wallet Identity & Faucet Readiness (Strictly Read-Only)

```powershell
npm start -- --wallet-status --json
npm start -- --faucet-status --json
npm start -- --faucet-report --json
npm start -- --faucet-lock-status --json
```

Confirm:
- `mode` is `"read-only"`
- `ok: true` and `status: "ready"` in `--wallet-status --json`
- `address` matches your expected FLOP Testnet SS58 address
- `receiptKeyConfigured: true` and `receiptKeyValid: true` (booleans only; values are never printed)
- `signed: false` and `faucetPostSent: false`
- `locked: false` in `--faucet-lock-status --json`

## 3. Clear Session Secrets When Done

```powershell
Remove-Item Env:FLOP_KEY_PASSWORD -ErrorAction SilentlyContinue
Remove-Item Env:FLOP_FAUCET_RECEIPT_KEY -ErrorAction SilentlyContinue
```
