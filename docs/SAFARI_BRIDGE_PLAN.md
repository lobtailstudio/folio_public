# Folio Safari Bridge — Plan

Amaç: Safari ↔ Folio bulutu ↔ Chrome üçgeninde iki yönlü yer imi senkronu.
Chrome ↔ bulut kenarı zaten var (`extension/cloud-sync.js`). Eksik kenar Safari.

Safari eklentileri `bookmarks` API'sini desteklemediği için Safari kenarı bir
tarayıcı eklentisi olamaz. Çözüm: Mac'te arka planda çalışan küçük bir yardımcı
(launchd **LaunchAgent**) Safari'nin `~/Library/Safari/Bookmarks.plist`
dosyasını okur/yazar ve Folio bulutuna **ikinci bir cihaz** gibi bağlanır.

Durum (2026-10-16, bu Mac): macOS 26.7.1, Node 24, Swift 6.4. iCloud Yer İmleri
açık (`SafariBookmarksSyncAgent` çalışıyor). `Bookmarks.plist` 8.6 MB ve
Terminal'den okunamıyor → Tam Disk Erişimi (FDA) gerekiyor.

---

## Mimari

```
Safari ──Bookmarks.plist──▶ Folio Safari Bridge (Node, LaunchAgent) ──▶ sync.folio.lobtailstudio.com (R2)
   ▲                              │  aynı motor:                                   │
   │ iCloud ─▶ iPhone Safari      │  buildLocalState / mergeStates (3-yönlü)        ▼
   └──────────────────────────────┘                                        Chrome'daki Folio
```

**Temel karar: senkron motorunu yeniden yazmıyoruz, yeniden kullanıyoruz.**

- `extension/crypto.js` saf WebCrypto → Node 24'te değişmeden çalışır.
- `extension/cloud-sync.js` içinde Chrome'a bağımlılık dar: `readBrowserTree()`
  (okuma), `_applyToBrowserInner()` (yazma), `installListeners()` (olaylar) ve
  `chrome.storage.local` (config). Geri kalanı (GUID eşleme, imza ile benimseme,
  3-yönlü merge, çakışma yeniden denemesi, blob v2/profil) tarayıcıdan bağımsız.
- Yapılacak refactor: motoru bir **adapter** arayüzünün arkasına al:

  ```
  adapter.readTree()   -> [{ localId, parentLocalId, title, url, index, isFolder }]
  adapter.apply(ops)   -> create / update / move / remove
  adapter.roots        -> { ROOT_BAR, ROOT_OTHER, ROOT_MOBILE } eşlemesi
  storage.get/set      -> chrome.storage.local yerine JSON dosyası
  ```

  Chrome adapter'ı mevcut davranışı birebir korur (regresyon yok); Safari
  adapter'ı plist'i konuşur. Aynı merge kodu iki tarafta da çalıştığı için
  Chrome ve Safari aynı semantikle birleşir.

**Safari ↔ Folio kök eşlemesi**

| Folio kökü    | Safari                                         |
|---------------|------------------------------------------------|
| `ROOT_BAR`    | `BookmarksBar` (Favoriler)                     |
| `ROOT_OTHER`  | `BookmarksMenu`                                |
| `ROOT_MOBILE` | `BookmarksMenu / "Mobile Bookmarks"` klasörü   |
| —             | `com.apple.ReadingList`, Proxy düğümler, tab group vb. → **yok sayılır** (allowlist) |

Safari'de her düğümün kalıcı `WebBookmarkUUID`'si var → `localId` olarak bunu
kullanırız; `localToGuid` eşlemesi Chrome'daki sayısal id'lerden daha sağlam olur.

**Plist I/O:** `plutil -convert xml1 -o -` ile oku, `plist` paketiyle parse et,
yazarken `plutil -convert binary1`. Bağımlılık neredeyse sıfır, Apple'ın kendi aracı.

---

## Faz 0 — Deney (1–2 saat) · *her şeyi bu belirliyor*

Chrome → Safari yönünün otomatik çalışıp çalışmayacağı belgelenmemiş. Kendi
Mac'inde ölçeceğiz. Her adımdan önce `Bookmarks.plist` zaman damgalı yedeklenir.

Hazırlık (kullanıcı): Sistem Ayarları → Gizlilik ve Güvenlik → Tam Disk Erişimi →
Claude Code'un çalıştığı terminal uygulamasını ekle, terminali yeniden başlat.

1. **Yapıyı dök:** üst düzey listeler, sayılar, bir yaprak örneği (`Sync` anahtarları
   dahil). Tab group / Reading List gibi şeylerin plist'te olup olmadığını gör.
2. **Test A — Safari açıkken yaz:** `BookmarksBar`'a "Folio Bridge Test A" ekle.
   Safari hemen gösteriyor mu? 5 dk sonra hâlâ duruyor mu? iPhone'a gitti mi?
3. **Test B — Safari kapalıyken yaz:** aynı şeyi Safari kapalıyken yap, Safari'yi aç.
4. **Test C — Sil:** test kayıtlarını aynı yolla sil. Silme iPhone'a yansıyor mu?
   (Veri kaybı riski en çok burada; Floccus'un battığı yer.)
5. **Test D — Mevcut kaydı düzenle:** Safari UI'ında oluşturulmuş (iCloud
   `Sync` verisi olan) bir kaydın başlığını değiştir. iPhone'a yansıyor mu?

Olası sonuçlar ve ne yapacağımız:

| Sonuç | Yol |
|---|---|
| A geçti | Tam iki yönlü, anlık. En iyi durum. |
| A kaldı, B geçti | İki yönlü; Chrome→Safari yazımı Safari kapalıyken / boştayken kuyruklanır. |
| B de kaldı (iCloud geri alıyor) | Safari→Chrome otomatik; Chrome→Safari için HTML üret + içe aktar (yarı elle). |

---

## Faz 1 — Motor refactor + Safari okuma (≈1 gün)

- `engine/` altına `cloud-sync.js`'i adapter'lı hale getir; Chrome build'i aynen çalışsın.
- `bridge/` Node CLI: `folio-bridge setup` (accountId + parola/kurtarma anahtarı →
  DEK'i **macOS Keychain**'e `security add-generic-password` ile yaz),
  `folio-bridge sync --dry-run`, `folio-bridge status`.
- Safari adapter'ın **sadece okuma** kısmı. Dry-run çıktısı: "Safari'den buluta
  gidecek N ekleme / M değişiklik / K silme; buluttan Safari'ye …".
- Sonuç: Safari → bulut → Chrome yönü çalışır, Safari'ye hiçbir şey yazılmaz.

## Faz 2 — Safari'ye yazma + güvenlik ağı (1–2 gün, Faz 0 sonucuna bağlı)

- Adapter'ın `apply` kısmı; yazma stratejisi Faz 0'a göre (anında / Safari kapalıyken).
- **Koruma kuralları:**
  - Her yazımdan önce yedek (`~/Library/Application Support/FolioBridge/backups/`, son 30).
  - Silme eşiği: tek senkronda toplamın %X'inden (varsayılan 10) fazlası silinecekse
    **dur ve bildir**, yazma.
  - İlk senkron her zaman dry-run + onay.
  - Bulut tarafında zaten 20 sürümlük geçmiş var (`/sync/history`) → geri alma yolu.
- Yabancı düğümler (Reading List vb.) kesinlikle dokunulmaz; allowlist dışı her şey
  plist'te olduğu gibi geri yazılır.

## Faz 3 — LaunchAgent paketleme (yarım gün)

- `~/Library/LaunchAgents/dev.daiquiri.folio-bridge.plist`: açılışta başla,
  `Bookmarks.plist` için `WatchPaths` (debounce 10 sn) + 5 dk'da bir periyodik çalışma
  (Chrome tarafındaki değişiklikleri çekmek için).
- **FDA pürüzü:** launchd için FDA, ajan plist'indeki çalıştırılabilire verilir.
  fnm altındaki `node` yolu sürümle değişir → Node binary'sini sabit bir yola
  kopyala (`/usr/local/lib/folio-bridge/node`) ya da Node SEA ile tek binary üret;
  FDA'yı ona ver.
- Loglar `~/Library/Logs/FolioBridge/`, hata olursa `osascript` ile bildirim.

## Faz 4 — İsteğe bağlı: menü çubuğu uygulaması

Swift menü çubuğu kabuğu: durum, "şimdi senkronize et", son yedeği geri yükle,
FDA'yı tek tıkla isteme. Ürünleştirmek istenirse (Pro tier, $2/ay kararına uyar)
burası. Kişisel kullanım için gerekmez.

---

## Kararlar / açık sorular

- **Node mu Swift mi?** Motor Node (yeniden kullanım, Chrome ile aynı davranış).
  OS entegrasyonu gerekirse Swift. Her şeyi Swift'te yazmak motoru ikinci kez
  yazmak demek; iki motorun ayrışma riski var.
- **Profil:** Bridge, Chrome'daki aktif profille aynı profili kullanır (setup'ta seçilir).
- **"Agent" sorusu:** macOS'ta bu iş tam olarak bir LaunchAgent işi. Senkron
  deterministik kod olmalı; bir AI ajanının yer imi birleştirmesine gerek yok ve
  istenmez de (öngörülemez silme = veri kaybı).
- **B planı (kod yazmadan):** Apple'ın resmî Chrome köprüsü sadece Windows'ta var
  (iCloud for Windows + "iCloud Bookmarks" Chrome eklentisi). Açık duran bir Windows
  makine varsa Safari ↔ iCloud ↔ Chrome(Win) ↔ Chrome Sync ↔ Chrome(Mac) zinciri
  sıfır kodla iki yönlü çalışır.
- ROADMAP'teki "Safari Web Extension port" maddesi bu haliyle senkron kaynağı
  olamaz; Faz 1 sonrası ROADMAP güncellenmeli.
