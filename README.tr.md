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

Bu çalışma klasörü (`C:\Projects\Malto-Flops-Gemini`) `@flop-labs/sdk` **0.20.0** sürümünü hedefler (Testnet runtime spec `1014062` ile doğrulandı). `package-lock.json` (`lockfileVersion: 3`) mevcuttur ve `package.json` ile tutarlıdır. Cüzdan yükleme, `encoding.content` alanına göre hem **`sr25519`** hem de **`ed25519`** (ör. Technocore DID Studio `pkcs8/ed25519` v3) Polkadot JSON keystore dosyalarını destekler. `npm run setup`, `.env` dosyası yoksa `.env.example` dosyasından oluşturur.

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

## SDK 0.19.0 Entegrasyonu ve Yeni Komutlar

- `--miner-status [--json]`: `getMinerInfo` ve `getMinerSponsorPositionsByMiner` tabanlı salt-okunur miner profil/durum sorgusu.
- `--voucher-status [--json]`: `Agent`, `MinerInferenceFee` ve `MinerBlockReward` türlerini bağımsız izleyen salt-okunur tanı.
- `--miner-worker-status / --miner-worker-start / --miner-worker-stop [--json]`: `DRY_RUN=true` ve `FLOP_LIVE_ENABLED=false` kilitli bağımsız Agent Miner worker simülasyonu.
- `src/flop/session-proof.mjs`: İmzalı session proof doğrulaması (`fetchProvenSessionInfo`, `verifyProvenSessionInfo`, `verifySessionInfoEvidence`); `selfReportedZeroDataRetention` doğrulanmış güvenlik özelliği sayılmaz.
- `src/flop/sdk-stores.mjs`: `FileSessionStore`, `FileSpendJournal`, `AgentSessionClient`, `HttpSessionTransport` sarmalayıcıları ve `Ephemeral` / `HttpValidatorDa` verilerini kalıcı DA kanıtı saymayan güvenlik katmanı.

## Yerel Testnet Faucet İsteği ve 720 Dakikalık Retry Zamanlayıcısı (Stage AA)

Resmî FLOP Testnet faucet ucu (`https://faucet.flop.network`) ve `@flop-labs/sdk@0.19.0` protokol kuralları ile çalışan bağımsız faucet modülü. Varsayılan inference/ödeme güvenliği (`DRY_RUN=true`, `FLOP_LIVE_ENABLED=false`) korunur.

```powershell
# Salt-okunur tanı komutları (imza atmaz, state değiştirmez, POST göndermez, sır yazdırmaz)
npm start -- --wallet-status [--json]
npm start -- --faucet-status [--json]
npm start -- --faucet-report [--json]
npm start -- --faucet-lock-status [--json]

# Onaylı bayat/bozuk kilit kurtarma (aktif PID'i reddeder; POST göndermez, cüzdan açmaz)
npm start -- --faucet-lock-recover --confirm [--json]

# Talep komutları (açık yetki gerektirir; yerel keystore yalnızca imzalama gerektiğinde açılır)
npm start -- --faucet-request [--retry-minutes 720] [--json]
npm start -- --faucet-watch [--retry-minutes 720] [--json]
```

Yapılandırma:
- `FLOP_FAUCET_RETRY_MINUTES=720` (varsayılan 12 saat; pozitif tam sayı)
- `FLOP_FAUCET_STATE_PATH=.malto-flops-faucet-state.json` (`.gitignore` içinde, atomik yazım ve dosya kilidi korumalı)
- `FLOP_FAUCET_RECEIPT_KEY` (önerilen: 64 karakter hex 32 bayt anahtar veya boşluksuz en az 32 karakter parola; ortam değişkeni veya secret manager üzerinden verin, asla Git'e eklemeyin)

Retry ve güvenlik davranışları:
- İmzalama öncesinde `GET /chain` (kesin Testnet genesis hash), `GET /limits` (açık durum, `funded`, `indexerReady`, `/v1/testnet/agent-claims`) ve tanısal `GET /health` kontrolleri çalıştırılır.
- Yeni talep imzalamadan ve yeni nonce üretmeden **önce** receipt şifreleme anahtarı politikası doğrulanır (`FAUCET_KEY_INVALID` / `FAUCET_KEY_MISSING` / `FAUCET_ACL_FAILED`).
- `flop-faucet-agent/v1|<genesisHash>|<ss58Address>|<nonce>` mesajı yalnızca açık `--faucet-request` veya `--faucet-watch` sırasında yerel keystore (`FLOP_WALLET_KEYSTORE`) ile imzalanır.
- `POST /v1/testnet/agent-claims` gönderilmeden **önce** `nonce` ve `requestOutcome: "unknown"` checkpoint'i atomik olarak yazılır. Yazım başarısız olursa talep gönderilmez.
- Async `202` bearer receipt değerleri AES-256-GCM (benzersiz 12 bayt IV, doğrulanmış 16 bayt auth tag) ile şifrelenir; yeniden başlatmalarda tekrar imza atmadan kaldığı yerden polling yapılır.
- **Windows ACL politikası (fail-closed)**: POSIX `0600` izni Windows NTFS'de tek başına yeterli değildir. Yerel `.key` dosyası yalnızca salt-okunur `icacls` doğrulaması sahip tam yetkisini `(F)`, geniş grup olmadığını ve **kalıtılmış `(I)` ACE bulunmadığını** teyit ederse kullanılabilir. Kalıtım kalmışsa (ör. sandbox klasörlerinde) `FAUCET_ACL_FAILED` ile fail-closed durulur. Yerel `.key` yerine `FLOP_FAUCET_RECEIPT_KEY` kullanın.
- **Eksik veya değişmiş anahtar**: Mevcut şifreli receipt çözülemezse otomatik yeni anahtar üretilmez ve receipt silinmez/üzerine yazılmaz. Orijinal `FLOP_FAUCET_RECEIPT_KEY` (veya `.key`) geri yüklenmelidir.
- **Bekleyen / belirsiz talepler**: `pending` veya `unknown` durumundaki bir talep **asla** yeni nonce ile değiştirilmemelidir. `finalized` olmuş talepler tekrar gönderilmez.
- **Kilit kontrolleri**: `--faucet-lock-status` salt-okunurdur. `--faucet-lock-recover --confirm` aktif PID'i reddeder (`FAUCET_LOCK_ACTIVE`), silmeden hemen önce kilidi yeniden doğrular (`FAUCET_LOCK_CHANGED`), force override içermez, `POST` göndermez ve `requestOutcome: "unknown"` ile `currentNonce` değerini korur.

## Dinamik Miner Keşfi, Bounded Offer Polling ve 8 Aşamalı Uygunluk Raporu (Stages AH–AJ)

Çevrimdışı `m16` hariç aktif FLOP Testnet miner'larını dinamik olarak (`/pick`, `/live`, `/api/session-offers`, `/api/miners`) sorgulayan salt-okunur keşif komutları:

```powershell
# Dinamik miner seçimi, canlı liste, sınırlı imzalı offer polling, escrow kontrolü ve 8 aşamalı uygunluk raporu (salt-okunur)
npm start -- --miner-discovery --model qwen/qwen3-14b --flop 3 --offer-poll-attempts 3 --offer-poll-interval-ms 250 [--operator-bundle path/to/bundle.json] --json

# Çevrimdışı operatör kanıt paketi içe aktarma (mock/template/sır/geçersiz imzada fail-closed)
npm start -- --miner-evidence-bundle-import path/to/bundle.json --json

# Canlı miner listesi (salt-okunur)
npm start -- --miner-live-list --json
```

Güvenlik garantileri ve polling davranışı:
- `src/flop/directory-providers/index.mjs` içindeki yalnızca HTTPS, SSRF ve `redirect: 'error'` korumalarını yeniden kullanır. Yalnızca salt-okunur `GET` istekleri gönderilir; geçersiz/SSRF URL'ler retry yapmadan reddedilir.
- `pollDynamicSessionOffers`, `/api/session-offers` ucunu yapılandırılabilir `--offer-poll-attempts` (1–10, varsayılan `3`), `--offer-poll-interval-ms` (0–30000, varsayılan `250`) ve katı zaman aşımıyla sorgular; yeterli offer kanıtı geldiğinde erken durur ve geçici boş beslemeleri, HTTP hatalarını, timeout'ları ve bozuk JSON yanıtlarını güvenle yönetir.
- Yanıtlardan dönen `command` / `docker_command` / `shell` / `exec` / `cli` alanlarını temizler ve **asla çalıştırmaz**.
- Çevrimdışı `m16` miner'ını aktif aday listesinden ve uygunluk raporlarından hariç tutar.
- İstenen escrow tutarını `/pick` `min_escrow_flop` ve imzalı offer minimumu ile karşılaştırır; harcamayı sessizce yükseltmez.
- `@flop-labs/sdk@0.19.0` (`computeChannel.sessionOfferMessage`, `computeChannel.verify`, `computeChannel.sameSessionAccount`) ile imza doğrular; geçersiz imza, süresi dolmuş veya ileri tarihli offer, kimlik/endpoint/model/`modelHash` uyuşmazlığı (eksik `modelHash` dahil) ve yetersiz escrow durumlarını reddeder.
- Her aday için 8 aşamalı uygunluk raporu üretir: (1) Miner discovered, (2) Miner advertised, (3) Signed session offer found, (4) Signed session offer verified, (5) Signed endpoint advertisement found, (6) Signed endpoint advertisement verified, (7) Session proof verified, (8) Final eligibility. İmzasız metadata **asla** `eligible: true` üretmez.
- **Çevrimdışı operatör kanıt alımı (Stage AK)**: `--operator-bundle FILE`, operatörün sağladığı v1 JSON paketini seçilen adaya karşı doğrular (`genesisHash`, `miner`, `endpoint`, `enclaveKey`, 7 alanlı `MinerEndpointAd` `sr25519` imzası ve 5 dakikalık tazelik penceresi, `modelRegistry`, `offer`, `sessionProof`). Şablon (`isTemplate: true`), mock (`isMock: true`), sır alanı içeren, bayat, ileri tarihli veya uyuşmayan paketler reddedilir ve **asla** `eligible: true` üretmez.
- **MinerEndpointAd edinimi ve session proof durumu (Stages AJ–AK)**: Kurulu `@flop-labs/sdk@0.19.0` (`dist/miner-admission.js`, `dist/miner-admission.d.ts`) incelemesi `POST /miner-endpoint` (mailbox yayını) ve `POST <endpoint>/session/info-proof` (oturum/enclave anahtarıyla `flop-session-info-v1`/`v2` imzalı 32 baytlık challenge) rotalarını belgeler; imzalı `MinerEndpointAd` kayıtları için **public GET listeleme rotası yoktur**. `https://github.com/Tayadesu/flop-testnet-miners` deposuna doğrudan uzaktan erişim ortam politikası nedeniyle engellenmiştir; resmî FLOP issue kayıtları ve `joachimber/flop-testnet-miners` fork'u `/live`, `/pick`, `/api/miners` ve `/api/session-offers` uçlarını public GET endpoint-ad rotası olmaksızın doğrular.
- Temizlenmiş keşif kanıtlarını `.malto-flops-discovery.json` dosyasına (`.gitignore` içinde, faucet state'ten ayrı) atomik olarak kaydeder.

## Bütünleşik Mimari ve Üretim Hazırlığı

Malto Flops, tek operatör bağımlılığı olmadan 17 temel operasyonel bileşeni bütünleştirir ve varsayılan olarak fail-closed (`DRY_RUN=true`, `FLOP_LIVE_ENABLED=false`) çalışır:

- **Endpoint kanıt sağlayıcı (`src/flop/endpoint-evidence-provider.mjs`)**: İmzalı `MinerEndpointAd` / `modelIdentity` / `sessionProof` edinimini `createOperatorBundleEvidenceProvider`, `createEvidenceStoreProvider` ve `createCompositeEndpointEvidenceProvider` arkasına izole eder.
- **Yönetilen oturum yaşam döngüsü (`src/flop/session-lifecycle.mjs`)**: Canlı yetki kapıları, SDK `0.19.0` uyumluluğu, imzalı kanıt doğrulaması, ağ sağlığı, quote ekonomisi, ledger rezervasyonu, korumalı `onVerified -> sendAck` kancaları, güvenli kapanış ve settlement kaydını tek akışta birleştirir. `src/flop/operator.mjs` (`runFlopReview`) doğrudan bu akışı kullanır.
- **Sistem hazırlık tanılaması (`src/flop/readiness.mjs`)**: Sır içermeyen, salt-okunur 17 bileşenlik hazırlık ve canlı aktivasyon raporu üretir.
- **Dağıtım kılavuzu (`docs/PRODUCTION_DEPLOYMENT.md`)**: Güvenlik varsayılanları, sağlayıcı bağlantısı ve canlı aktivasyon kontrol listesi.

```powershell
# Birleşik salt-okunur sistem hazırlık raporu
npm start -- --system-readiness [--json]
```
