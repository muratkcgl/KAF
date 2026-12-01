# KAF – Kuzen Atılım Fonu

KAF üyelerinin ortak birikim ve yatırımlarını takip ettiği web uygulaması (PWA).
Mimari ve kurallar: "KAF – Mimari ve Tasarım Belgesi (Sürüm 0.1)" ve "KAF Kuralları v1".

> **Durum:** Aşama 3 (finansal yönetim: para çekme ve ayrılma, üyeye ödeme, varlık satış planı, gider/gelir, fiziki altın ve sayım,
> banka ekstresi içe aktarma ve eşleştirme, işlem limitleri). Aşama 1 ve 2 tamamlandı.
> Banka ekstresi, para çekme, fiziki altın, kapanış ve oylama sonraki aşamalarda.
> Gerçek para ve gerçek veri işlenmez; hesap yapısı hukuki ve mali açıdan değerlendirilmeden canlıya çıkılmaz.

## Teknoloji

- Next.js 16 (App Router) + TypeScript, Node.js 22
- PostgreSQL 17 (yerelde 16 ile de test edildi); göçler `db/migrations/*.sql` altında elle yazılmış SQL
- Argon2id (şifre), otplib (TOTP), AES-256-GCM (TOTP anahtarlarının şifrelenmesi)
- Vitest (gerçek PostgreSQL ile), Playwright (uçtan uca, masaüstü + telefon)

## Güvenlik ilkeleri (Aşama 1'de uygulananlar)

- **Üç katman:** arayüz yalnızca gösterir; her sunucu işlemi rol/yetkiyi veritabanından taze okuyarak denetler;
  kritik kurallar veritabanında kısıt/tetikleyici olarak da vardır.
- **Uygulama rolü `kaf_app`:** hiçbir tabloda DELETE/TRUNCATE yetkisi yok, tablo veya tetikleyici değiştiremez.
  Tablolar `kaf_owner` rolüne aittir ve yalnızca göçlerde kullanılır.
- **Yalnızca eklenen kayıtlar:** denetim kaydı, giriş olayları, kilitler ve üye durum geçmişi değiştirilemez/silinemez;
  kullanıcı, üye, davet, oturum gibi kayıtlar silinemez. Rol ve yetki kayıtlarında yalnızca "kapatma" alanları bir kez doldurulabilir.
- **Zincirli denetim kaydı:** her kayıt bir öncekinin SHA-256 özetini taşır; `kaf_audit_verify()` sonradan oynamayı yakalar.
- **Zorunlu TOTP:** TOTP doğrulanmadan hesap oluşmaz ve giriş yapılamaz; aynı kod iki kez kullanılamaz.
- **Kilitleme:** hesap başına 5, IP başına 20 hatalı denemede 15 dakika; 24 saat içinde her yeni kilitte süre iki katı.
- **Adım-yukarı doğrulama:** davet, başvuru onayı, rol/yetki değişikliği, erişimi askıya alma, şifre değiştirme ve
  kurtarma kodu yenileme için TOTP 5 dakika içinde yeniden girilmiş olmalı.
- **Kendi kendine yetki yok:** kimse kendine rol veya yetki veremez (veritabanı tetikleyicisi). Aynı anda tek ana yönetici
  olabilir (benzersiz indeks). Ana yönetici değişikliği oylama gerektirir (Aşama 4), arayüzden yapılamaz.
- Oturum çerezleri HttpOnly + SameSite=Lax (+ HTTPS'te Secure ve `__Host-` öneki); 30 dk hareketsizlik, en fazla 12 saat.
  Katı CSP (nonce), `X-Frame-Options: DENY`, `no-store`.

## Finansal çekirdek (Aşama 2)

- **Çift taraflı defter:** her kayıt dengede olmalı (veritabanı işlem sonunda denetler); defter satırları ve birim
  hareketleri değiştirilemez, silinemez. Düzeltme yalnızca ters kayıtla yapılır (Aşama 4).
- **NAV/birim modeli:** ilk birim fiyatı 1.000 TL. Katkı, paranın hesaba geçtiği günün sonunda kesinleşen resmi NAV
  (o günün katkıları hariç) ile birime döner: `birim = tutar × toplam birim ÷ NAV`, 18. ondalıkta aşağı yuvarlanır;
  birime dönüşmeyen çok küçük kalan fonda kalır ve kayda geçer. Üye değeri `NAV × birim ÷ toplam birim`;
  kuruş gösteriminde "en büyük kalan" yöntemiyle üye değerlerinin toplamı NAV'a tam eşittir.
- **Fiyatlar:** değerlemede bankanın alış fiyatı. Bir yetkili kaynağı ve ekran görüntüsüyle girer, başka bir yetkili onaylar.
  Fiyat yoksa tahmin yapılmaz; o günün NAV'ı kesinleşmez, katkı birime dönüşmeyi bekler. Hafta sonu/tatilde son işlem günü.
- **Kesinleşmiş NAV korunur:** NAV'ı kesinleşmiş bir güne veya öncesine yeni alım-satım yazılamaz; onay bekleyen işlem
  veya fiyat varken, ya da mutabakat (defter dengesi, birim toplamı, değer toplamı, fiyatlar) tutmazken NAV kesinleşmez.
- **Çift onay:** altın/döviz alım-satımını ana yönetici girer (dekont zorunlu); "işlem doğrulama" yetkili başka biri onaylayınca
  deftere yazılır. Hesap hiçbir gün eksiye düşemez. Veritabanı onay kaydı olmadan "uygulandı" durumunu reddeder.
- **Katkı alt sınırı:** her katkı en az 5.000 TL (kurucu karar); ana yönetici gerekçeyle değiştirebilir, geçmiş korunur ve
  yeni sınır yalnızca sonraki bildirimlere uygulanır.
- **Para yatırma:** üye bildirim yapar, referans kodu alır, dekont ekler; "ödeme kontrolü" yetkili başka biri bankaya geçen
  tutar ve valörle onaylar. Kimse kendi bildirimini onaylayamaz (veritabanı da reddeder).
- **Dosyalar:** içeriğe göre tür denetimi (PDF/JPG/PNG, en fazla 10 MB), AES-256-GCM ile şifreli, web kökü dışında; yalnızca
  `/dosya/<id>` üzerinden yetki denetimiyle açılır. Dekont ve sahiplik belgesini yükleyen kişi ve yöneticiler, fiyat ve işlem
  belgesini bütün aktif üyeler görür. Virüs taraması canlı sunucu kurulumunda (Aşama 6) eklenecek.
- **Şeffaflık:** bütün aktif üyeler NAV'ı, üye paylarını, katkıları, işlemleri ve fiyat geçmişini görür.

## Finansal yönetim (Aşama 3)

- **Para çekme:** üye TL tutarı veya "tümü" ister. Talep, onaylandığı günün gün sonu NAV'ı ile (o günün katkı ve çekimleri hariç)
  itfa edilir. Kısmi çekimde üye tam istediği tutarı alır, birim fon lehine 18. ondalıkta yukarı yuvarlanır; "tümü"de bütün
  birimler itfa edilir, tutar kuruşta aşağı yuvarlanır. Tutar o an sabitlenir ve "üyelere ödenecek" borcuna geçer. Kimse kendi
  çekimini onaylayamaz (veritabanı da reddeder). Gün sonu değeri istenen tutara yetmezse itfa yapılmaz; talep gerekçeyle reddedilir.
- **Ödeme:** bir yetkili dekontla girer, "işlem doğrulama" yetkili başka biri onaylayınca deftere yazılır. Bir çekim birden çok
  ödemeyle kapanabilir; ödemeler toplamı itfa tutarını aşamaz (veritabanı denetimi). Tam çekimde ödeme bitince üye "ayrıldı" olur.
- **Gider ve gelir:** çift onaylı; giderler NAV'ı düşürür, gelirler artırır. NAV'ı kesinleşmiş güne yazılamaz.
- **Fiziki altın:** yönetici türleri (adet/gram, birimdeki saf altın) ve kesinti oranlarını girer; oranı başka bir yetkili onaylar.
  Değer = saf altın × has altın gram alış fiyatı × (1 − kesinti). Aylık sayım iki kişiyle yapılır; fark açıklamayla ve onayla
  "sayım farkı" olarak deftere yazılır. 35 gündür onaylı sayımı olmayan hesap NAV kaydında uyarı olarak görünür.
- **İşlem limitleri:** üyeye ödeme, gider ve alım-satımda işlem başına üst limit. Aşan işlem reddedilir. Değişiklik gerekçe ister
  ve en erken 24 saat sonra yürürlüğe girer (veritabanı da denetler).
- **Banka ekstresi:** CSV veya Excel (.xlsx) yüklenir; Türk bankalarının yaygın başlıkları, Türkçe sayı/tarih biçimleri ve
  Windows-1254 kodlaması tanınır. Okunamayan satır varsa dosyanın tamamı reddedilir. Aynı dosya ve çakışan dönemdeki aynı hareket
  iki kez işlenmez. Satırlar referans kodu ve tutar/tarihle (±3 gün) katkı, ödeme, gider, gelir ve alım-satımla eşleşir; aday
  birden fazlaysa karar inceleme yetkilisinindir. Eşleşmeyen gelen para "Tanımlanmamış gelen para" (2001) hesabına yazılır
  (NAV değişmez) ve katkı onayında veya gelir kaydında o satır seçilince kapanır; para iki kez sayılmaz. NAV kaydında banka
  bakiyesi, sayım ve inceleme kuyruğu denetimleri uyarı verir (aylık kapanış reddedecek, Aşama 5). PDF otomatik okunmaz
  (kullanıcı kararı, 2026-12-01): üye PDF dekontu yükler, yetkili dekontu açıp kontrol ederek onaylar. Ekstre yükleme isteğe bağlı
  bir mutabakat aracıdır.
- **Kuruluş limitleri** (kullanıcı kararı, 2026-12-01): üyeye ödeme 5.000 TL, gider 1.000 TL, alım-satım 10.000 TL (işlem başına).

## Geliştirme ortamı

```bash
npm ci
# PostgreSQL süper kullanıcısıyla rolleri ve veritabanını bir kez oluşturun:
psql -U postgres -v owner_pw="'...'" -v app_pw="'...'" -v dbname=kaf -f db/roles.sql
cp .env.example .env      # değerleri doldurun (KAF_ENCRYPTION_KEY: openssl rand -base64 32)
npm run db:migrate        # DATABASE_OWNER_URL ile
npm run db:bootstrap-admin -- --email ad@ornek.com --name "Ad Soyad"   # ilk ana yönetici (bir kez)
npm run dev
```

## Testler

```bash
npm test                          # veritabanı korumaları, giriş, üyelik, yetki, denetim kaydı, finans senaryoları,
                                  # rastgele "haklar = NAV" testleri (KAF_TEST_SEED ile tohum değiştirilebilir)
npm run build && npx playwright test --trace off   # tarayıcıda uçtan uca
```

Testler `kaf_test` ve `kaf_e2e` veritabanlarını her çalıştırmada sıfırdan kurar (yalnızca bu adlara izin verilir).
Bağlantılar `TEST_SUPERUSER_URL`, `TEST_OWNER_DATABASE_URL`, `TEST_APP_DATABASE_URL` ile değiştirilebilir.

## Klasörler

- `db/migrations/` – veritabanı göçleri (uygulanmış bir göç değiştirilemez; çalıştırıcı sağlama özetiyle denetler)
- `src/lib/server/` – iş kuralları ve veritabanı erişimi (arayüzden bağımsız, testler doğrudan bunları çağırır)
- `src/app/` – sayfalar ve sunucu eylemleri
- `tests/` – Vitest; `e2e/` – Playwright
- `deploy/` – deneme ortamı için Docker Compose + Caddy örneği (sunucu henüz seçilmedi)
