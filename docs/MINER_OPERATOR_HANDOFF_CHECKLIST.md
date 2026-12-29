# Malto Flops — Operatör Teslim Kontrol Listesi (SDK 0.19.0)

Bu kontrol listesi, gerçek FLOP Testnet miner operatöründen alınan kanıt paketinin **Malto Flops** tarafından güvenli şekilde kabul edilip edilmediğini doğrulamak için kullanılır.

> **Güvenlik kuralı:** Operatörden **hiçbir koşulda** private key, mnemonic, seed phrase, keystore dosyası, cüzdan parolası, authorization header veya API token talep edilmez.

## 1. Operatör kimliği ve iletişim bilgisi
- [ ] Operatör adı / ekip bilgisi ve güvenilir iletişim kanalı doğrulandı.
- [ ] Teslim edilen dosyanın gerçek operatörden geldiği teyit edildi.
- [ ] Şablon (`MINER_OPERATOR_EVIDENCE_BUNDLE.template.json`) değil, doldurulmuş production bundle teslim edildi (`isTemplate` alanı yok/false, `isMock: false`).

## 2. Miner account doğrulaması
- [ ] `minerAccount` geçerli bir SS58 miner hesabı olarak sağlandı.
- [ ] `minerAccount` decode edildiğinde `endpointAd.account_id` (64 karakter küçük harf hex, `0x` öneksiz) ile birebir eşleşiyor.
- [ ] Hedeflenen miner adresi ile uyuşmazlık yok.

## 3. Güncel signed endpoint ad (`signed_endpoint_ad`)
- [ ] `endpointAd` tam olarak SDK 0.19.0 `MinerEndpointAd` 7 alanını içeriyor (`account_id`, `genesis_hash`, `enclave_key`, `endpoint`, `model_identity_hash`, `issued_at_ms`, `signature`).
- [ ] `endpoint` kanonik HTTPS origin (`https://...`, path/query/fragment/trailing slash yok) ve üst düzey `endpoint` alanıyla aynı.
- [ ] `sr25519` imza `flop-miner-endpoint-v1` mesajı üzerinde doğrulandı.
- [ ] `issued_at_ms` 5 dakikalık güncellik penceresi (`ENDPOINT_AD_REPUBLISH_MS = 300000 ms`) içinde ve ileri tarihli değil.

## 4. Model registry kanıtı (`model_registry`)
- [ ] `modelIdentity` alanları eksiksiz (`requestedSlug`, `registryModel`, `registryVersion`, `modelHash`, `precision`, `decodePolicyHash`, `measuredRoot`, `backendModelName`).
- [ ] `modelIdentityHash` (`blake2_256("flop-model-identity-v1" || ...)`) `endpointAd.model_identity_hash` ile birebir eşleşiyor.
- [ ] `modelRegistry.modelHash`, `modelRegistry.measuredRoot` (64 karakter hex) ve `modelRegistry.precision` değerleri `modelIdentity` ile birebir eşleşiyor.
- [ ] `modelRegistry.source` ve `finalizedBlock` bilgisi mevcut; kayıt süresi dolmamış.

## 5. Enclave offer eşleşmesi (`enclave_offer_match`)
- [ ] `enclaveKey` 32 bayt hex formatında ve `endpointAd.enclave_key` ile eşleşiyor.
- [ ] `offer.enclaveKey` değeri `enclaveKey` ile birebir eşleşiyor.
- [ ] `offer.source`, `offer.offerNonce` ve `offer.expiryBlock` bilgileri mevcut; teklif süresi dolmamış.

## 6. Session proof (`session_proof`)
- [ ] `sessionProof.source` belirtilmiş (`computeChannel.fetchSessionInfoEvidence` / v2 session-info).
- [ ] `sessionProof.trusted === true` ve `sessionProof.isReady === true`.
- [ ] `sessionProof.genesisHash` ve `sessionProof.enclaveKey` üst düzey değerlerle birebir eşleşiyor.
- [ ] Kayıt güncellik penceresi içinde (`expiresAt > now`).

## 7. Genesis hash uyumu
- [ ] `genesisHash` beklenen FLOP Testnet genesis hash ile birebir eşleşiyor:
  `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`
- [ ] `endpointAd.genesis_hash` ve `sessionProof.genesisHash` aynı genesis değerine işaret ediyor.

## 8. Evidence timestamp ve expiry
- [ ] `timestamps.observedAt` ve `timestamps.expiresAt` geçerli ISO-8601 UTC formatında.
- [ ] `modelRegistry`, `offer`, `sessionProof` ve `timestamps` pencerelerinin tamamında `expiresAt > observedAt` ve `expiresAt > now`.
- [ ] İleri tarihli (`future_dated`) veya süresi dolmuş (`expired`) kayıt yok.

## 9. Bundle bütünlüğü
- [ ] Bundle geçerli JSON ve `version: 1`.
- [ ] Gizli alan taramasından geçti (`private_key`, `mnemonic`, `seed`, `keystore`, `secret`, `password`, `authorization`, `token` yok).
- [ ] `bundleHash` alanı mevcutsa `computeBundleHash` SHA-256 özeti ile birebir eşleşiyor.
- [ ] Aynı bundle'ın tekrar import edilmesi idempotent (`evidenceHash` tekilleştirme).

## 10. Import sonucu
- [ ] `npm start -- --miner-evidence-bundle-import <dosya.json> --json` çalıştırıldı.
- [ ] Çıktıda `ok: true`, `saved: true`, `status: "imported"`, `isMock: false` doğrulandı.
- [ ] Hata durumunda Evidence Store'un değişmediği teyit edildi.

## 11. Preflight sonucu
- [ ] `npm start -- --miner-operator-status --json` çalıştırıldı; `integrityOk: true`, `missingEvidence: []`, `bundleVerified: true` kontrol edildi.
- [ ] `npm start -- --miner-preflight --json` çalıştırıldı; `failedChecks: []`, `expiredChecks: []` ve `eligible` durumu incelendi.
- [ ] Canlı inference öncesinde `DRY_RUN` ve kullanıcı onayı politikalarının korunduğu teyit edildi.
