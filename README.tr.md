# Malto Flops — Türkçe Teknik ve Kullanım Kılavuzu

Malto Flops, GitHub pull request diff verilerini salt-okunur alıp yerel deterministik denetleyici, isteğe bağlı OpenAI sağlayıcısı veya açıkça seçilmiş bir FLOP Testnet miner üzerinden inceleyen **dry-run öncelikli** bir CLI aracıdır. GitHub'a hiçbir yorum gönderilmez.

## Gereksinimler ve kurulum

- Node.js 22 veya üzeri (`engines.node: ">=22"`)
- npm

```powershell
npm install
npm run setup
npm test
npm run check
```

Bu çalışma klasörü (`C:\Projects\Malto-Flops-Gemini`) `@flop-labs/sdk` **0.19.0** sürümünü hedefler. `package-lock.json` (`lockfileVersion: 3`) mevcuttur ve `package.json` ile tutarlıdır. `npm run setup`, `.env` dosyası yoksa `.env.example` dosyasından oluşturur.

## Güvenlik varsayılanları

- `DRY_RUN=true` ve `FLOP_LIVE_ENABLED=false` varsayılan olarak aktiftir.
- `FLOP_MAX_TOKENS` varsayılanı `1024`'tür (`2048` yalnızca `.env` üzerinden açıkça seçilirse kullanılır).
- `runFlopReview` (`--live-once --authorize-live-once`) **fail-closed** kalır: imzalı endpoint reklamları için resmî bir public GET rotası belgelenmediğinden imza veya işlem göndermez.
- Gerçek keystore, şifre, token veya seed phrase dosyalarını depoya veya `.env.example` içine koymayın.

## Aşama 1–5 güvenlik modülleri

1. **SDK 0.19.0 uyumluluğu (`src/flop/sdk-compat.mjs`, `src/flop/discovery.mjs`, `src/flop/miner-ranking.mjs`)**: Finalized offer doğrulamasında 32 baytlık `Uint8Array` `enclaveKey` zorunludur. Miner sıralaması `BigInt` kullanır, `capacityHint` değerini kesin kapasite kabul etmez (`hint_only`) ve doğrulanamayan verileri `null` / `unavailable` / `insufficient_data` bırakır.
2. **Ağ sağlığı ve işlem ekonomisi kapısı (`src/flop/network-health.mjs`, `src/flop/preflight.mjs`)**: `nextFeeMultiplier` (`FLOP_MAX_FEE_MULTIPLIER=50`), best–finalized blok farkı (`FLOP_MAX_FINALITY_LAG_BLOCKS=20`), RPC erişilebilirliği ve gecikme kontrol edilir. Eksik veriler `unavailable` işaretlenir. `quoteDirectSession` üzerinden `fee`, `escrow`, `required`, `free`, `minimumMinerPaid`, `refundFee` ve `refundFeeCovered` ayrıştırılır.
3. **Çok turlu oturum koruması (`src/flop/session-guard.mjs`, `src/workloads/turn-engine.mjs`)**: Kalan oturum süresi `BigInt` hassasiyetiyle ve tamponlarla (`FLOP_CLOSE_SAFETY_BUFFER_BLOCKS=30`, `FLOP_MIN_TURN_BUFFER_BLOCKS=10`) hesaplanır. Receipt zamanlaması `Eligible` / `Ambiguous` / `Invalid` olarak ayrılır. `onVerified` kalıcı kaydı ödeme ACK işleminden önce yapılır. `closeLongSessionSafely` geçici hatalarda aynı imzalı close isteğini yeniden gönderir ve kalıcı hatalarda durur.
4. **Recovery, refund ve zincir mutabakatı (`src/flop/refund.mjs`, `src/flop/reconcile.mjs`)**: `reconcileLedger` belirsiz veya bekleyen kayıtları finalized zincir durumuna göre kontrol eder; çifte inference/ACK/ödeme/refund göndermez. `ledgerStatus` ile `chainState` ayrı tutulur. Refund hesabında `escrow`, `minerPaid`, `burned`, `unusedEscrow`, `refundFee` ve `finalizedRefunded` `BigInt` ile ayrılır; `refundFee > escrow`, `refundFeeCovered === false`, yetersiz bakiye veya finalized olmayan durumlarda otomatik refund engellenir. FLOPScan erişilemezse zincir-yalnız (chain-only) moda düşülür ve çakışmalar `conflict: true` / `status: 'unknown'` olarak raporlanır.

## Sık kullanılan komutlar

```powershell
# PR inceleme (dry-run)
npm start -- --repo owner/repository --pr 123 --provider local
npm start -- --repo owner/repository --pr 123 --provider flop

# Salt-okunur teşhis, tarama ve raporlama
npm start -- --preflight
npm start -- --connectivity
npm start -- --discover
npm start -- --miners --verified
npm start -- --report
npm start -- --reconcile
npm start -- --voucher-status

# Görev kataloğu, planlama ve doğrulama (dry-run)
npm start -- --tasks
npm start -- --workload-plan --category math --session-budget-flop 1 --per-task-budget-flop 0.5
npm start -- --workload-report
npm start -- --validator-coverage
npm start -- --validate-results
```

## Testler

```powershell
npm test
npm run check
```

## Bilinen sınırlamalar

- `runFlopReview` canlı oturum gönderimi için bilerek fail-closed bırakılmıştır.
- Resmî public endpoint advertisement GET rotası yoktur; yerel JSON dosyası veya açıkça yapılandırılmış dizin gerekir.
- Doğrulanmış voucher bakiye/geçmiş sorgusu yetkili zincir binding belgelenene kadar `unavailable` kalır.
- FLOPScan erişilemezken finalized `Closed` kanalların kesin ödeme/burn/refund kırılımı çıkarılamaz ve `pending` olarak tutulur.
- 50 görevlik katalog CLI üzerinden dry-run planlama ve raporlama sağlar; canlı cüzdanla çok turlu çalıştırma henüz CLI'ye bağlanmamıştır.
