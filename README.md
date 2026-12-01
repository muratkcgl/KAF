# KAF – Kuzen Atılım Fonu

KAF üyelerinin ortak birikim ve yatırımlarını takip ettiği web uygulaması (PWA).
Mimari ve kurallar: "KAF – Mimari ve Tasarım Belgesi (Sürüm 0.1)" ve "KAF Kuralları v1".

> **Durum:** Aşama 5 (raporlama ve aylık kapanış: üye paneli, edinim bazında getiri, bütün rapor türleri, PDF ve Excel çıktısı,
> aylık rapor, üye onayı/reddi, yeniden sunma, PDF arşivi ve dönem kilidi). Aşama 1, 2, 3 ve 4 tamamlandı.
> Canlı sunucu, yedekten geri yükleme ve bildirim kanalları Aşama 6'da.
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

## Yatırımlar ve yönetim (Aşama 4)

- **Oylama:** her üyenin bir oyu vardır (birim sayısından bağımsız). Oy listesi teklif açılınca belirlenir; sonradan katılan o
  oylamada oy kullanmaz, ayrılığı onaylanan üye listeden çıkar. Kabul için listedeki herkes oy verir ve en az 2/3'ü evet der; süre
  (şimdilik 14 gün, 3 günde bir hatırlatma) dolunca herkes oy vermediyse oylama sonuçsuz kapanır. Oy değiştirilemez; oylama sürerken
  kimin oy verdiği, bitince ne oy verdiği görünür. Kural veritabanında da denetlenir (kural sağlanmadan "kabul" yazılamaz).
- **Ana yönetici değişikliği:** her aktif üye teklif edebilir; 2/3 kabulle otomatik uygulanır. Veritabanı oylamasız atamayı reddeder.
- **Geçici devir (Karar 17):** ana yönetici, en fazla 90 günlüğüne bir yardımcı yöneticiye devreder; bu sürede ana yöneticinin yönetim
  yetkileri askıdadır, süre bitince kendiliğinden geri döner. Devralanın çift onaylı işlem onayları, rol, görev yetkisi ve limit
  değişiklikleri üyelerin salt çoğunluk onayını ister (tek kullanımlık; veritabanı da zorunlu kılar).
- **Tarihsel düzeltme:** kesinleşmiş döneme ait hata, dengeli defter satırları ve gerekirse birim düzeltmesiyle teklif edilir; 2/3 kabulde
  onay gününün kaydı olarak yazılır. Geçmiş NAV'lar ve verilmiş birimler değişmez.
- **Yatırımlar:** her yatırım üye oylamasıyla kabul edilmeden alınamaz (veritabanı da denetler). Alım, değer tespiti ve satış çift
  onaylıdır. Ortak modelde bütün üyeler birimleri oranında ortaktır. Ek katkı modelinde (Karar 14) fon payını koyar, kalan için gönüllü
  ek katkı toplanır; alımda alt havuz birimleri yazılır (1 birim = 1 TL). Üyelerin hakkı ayrı bir yükümlülük hesabında tutulur:
  hak = payı × (defter değeri − fonun yaptığı masraflar), 8. ondalıkta aşağı yuvarlanır. Katkı yapmayan borçlanmaz, KAF birimleri
  sulanmaz, fonun NAV'ına yalnızca fonun payı girer. Yetersiz katkıda süre uzatılır, yatırım küçültülür veya iptal edilir; iptalde
  katkılar çift onaylı iadeyle geri ödenir. Satışta gelir ortak fona döner; ek katkı sahiplerinin payı satış gününün resmi NAV'ıyla
  KAF birimine dönüşür (önerilen seçenek, kullanıcı kararı bekleniyor). Yatırım giderleri Giderler ekranından "maliyete ekle" veya
  "gider yaz" olarak girilir.

## Raporlama ve aylık kapanış (Aşama 5)

- **Üye paneli:** toplam yatırılan ve çekilen para, birim, ortaklık oranı, güncel birim değeri ve değer, toplam kazanç ve yüzdesi,
  yıllık para ağırlıklı getiri (XIRR), aylık katkılar, varlık dağılımı ve her katkının ayrı satırı (o günkü birim değeri, alınan ve
  kalan birim, bugünkü değeri, kazancı). Çekimler en eski edinimden düşülür. Fon performansı zaman ağırlıklıdır (resmi NAV kayıtlarındaki
  birim değeri değişimi): son 3, 6, 12 ay ve kuruluştan beri. Her üye her üyenin panelini görür; sıralama veya karşılaştırma yoktur.
- **Raporlar:** aylık, üç aylık, altı aylık, yıllık, özel aralık, üye, varlık, yatırım, genel performans, katkı ve çekim, kâr/zarar ve
  banka mutabakatı. Rakamlar defterden ve onaylı fiyatlardan üretilir; NAV değişimi katkı, çekim, gelir, gider ve fiyat değişimiyle
  kuruşu kuruşuna açıklanır (tutmazsa raporda uyarı çıkar). Ekran, PDF ve Excel aynı modelden üretilir; testler PDF'teki rakamları
  ekrandakilerle iki yönde karşılaştırır. Fiyat eksikse rapor hazırlanmaz (tahmin yapılmaz).
- **Aylık kapanış:** ana yönetici ay bittikten sonra raporu sunar. Sunmadan önce ay sonu NAV'ı kesinleşir; bekleyen işlem varsa veya bir
  mutabakat denetimi "geçti" değilse (uyarı dahil) rapor sunulmaz. Sunulan ay "kapanışta"dır, o aya kayıt yazılamaz. Rapor, o an aktif
  olan bütün üyelere gider; her üye onaylar veya gerekçesiyle reddeder (cevap değiştirilemez). Bir ret raporu geri gönderir ve ayı yeniden
  açar; yönetici düzeltip yeni sürüm sunar. Eski sürümler ve ret gerekçeleri silinmez. Cevap süresi 14 gündür; süre içinde cevap
  vermeyen üye onaylamış sayılır (Madde 16 kararı). Herkes onaylayınca yönetici dönemi kapatır: denetimler yeniden çalışır, rakamların
  sunulan raporla aynı olduğu doğrulanır, onay listesi ve veri özetiyle (SHA-256) PDF arşivlenir, ay kilitlenir. Kapalı aya ait düzeltme
  tarihsel düzeltme süreciyle yapılır. Bu kuralların hepsi veritabanında da denetlenir (göç 0006).

## Güvenlik ve yayın (Aşama 6)

**Yedekleme** (`npm run worker` içinde saatlik; elle: `npm run backup`)
- Veritabanı tek tutarlı anlık görüntüyle (`pg_dump --snapshot`) alınır ve sunucuda bulunan **açık anahtarla** şifrelenir
  (AES-256-GCM, anahtarı RSA-4096 OAEP ile sarılı). **Gizli anahtar sunucuda bulunmaz**; yedeği yalnızca o açar.
- Yüklenen dosyalar zaten şifreli olduğu için olduğu gibi, tekrarsız bir havuza kopyalanır (her saat yalnızca yeni dosyalar).
- Her yedeğin `manifest.json` dosyası: tablo sayımları, defter özeti, denetim zinciri başı, dosya listesi ve özetleri.
- Saklama: son 48 saatin her yedeği, 30 günün günlük, 12 haftanın haftalık, 5 yılın aylık yedeği. Onaylı aylık raporlar
  veritabanında ve dosya havuzunda kalıcıdır (havuzdan dosya silinmez).
- Her gün 03:30'da `KAF_BACKUP_OFFSITE_CMD` ile uzak kopya (ör. restic ile şifreli). Başarısız yedek ve uzak kopya,
  ana ve yardımcı yöneticilere uygulama içi bildirim, e-posta ve telefon bildirimi olarak gider.
- Anahtar çifti bir kez üretilir: `npm run backup:keygen -- <dizin>` (sunucu dışındaki güvenli bir bilgisayarda).
  `yedek-acik-anahtar.pem` sunucuya konur; `yedek-gizli-anahtar.pem` iki ayrı güvenli yerde (ör. şifreli USB + parola yöneticisi) saklanır.

**Geri yükleme ve aylık geri yükleme testi** (senaryo 20; ayrı test ortamında, gizli anahtarın bulunduğu yerde)
```bash
npm run backup:restore -- --yedek son --hedef kaf_restore_aylik --degistir --kaydet
```
Yedek yalnızca `kaf_restore_*` / `kaf_geri_*` adlı ayrı bir veritabanına açılır, ardından şu denetimler çalışır:
şifreli dosya özeti, şifre çözme, göçlerin depoyla aynı olması, tablo sayımları, defter özeti, birim toplamı, denetim zinciri
(baştan sona yeniden hesaplanır) ve başı, kayıtların dengeli olması, birimlerin üyelere dağılımı, son NAV tutarlılığı,
silme/değiştirme korumalarının çalıştığı, dosyaların özeti ve açılabilmesi. `--kaydet` sonucu canlıdaki `restore_tests`
tablosuna yazar (değiştirilemez). Gerçek felakette: yeni sunucuda boş veritabanı, aynı komutla `--hedef kaf_geri_<tarih>`,
denetimler yeşilse veritabanı adı `kaf` yapılır ve dosyalar `KAF_FILES_DIR`e taşınır.

**Diğerleri**
- Virüs taraması: yüklenen her dosya ClamAV ile taranır; tarayıcıya ulaşılamazsa dosya kabul edilmez. Deneme ve canlıda zorunlu.
- E-posta: kuyruk SMTP ile gönderilir (`KAF_SMTP_URL`); hata olursa 2, 4, 8 … dakika arayla 8 kez denenir.
- Telefon bildirimleri (PWA push): üye Güvenlik sayfasından cihaz başına açar. Kilit ekranında tutar görünmesin diye
  bildirimde yalnızca başlık yazar. Sunucu yalnızca bilinen bildirim servislerine (Google, Mozilla, Apple, Microsoft) istek atar.
- İzleme: `/saglik` (oturumsuz, ayrıntısız) 200 veya 503 döner; veritabanı, 2 saatten eski yedek ve gönderilemeyen
  e-posta sorun sayılır. Uptime Kuma bu adresi dakikada bir yoklar ve haber verir.

**Sunucu kurulumu** (`deploy/`; sağlayıcı ve alan adı seçildikten sonra)
```bash
# Sunucuda (Docker kurulu): depo /opt/kaf altına
cd /opt/kaf/deploy && cp .env.example .env && chmod 600 .env   # değerleri doldurun
cp ~/yedek-acik-anahtar.pem .                                    # yalnızca AÇIK anahtar
docker compose up -d db
docker compose exec -T db psql -U postgres -v owner_pw="'...'" -v app_pw="'...'" -v dbname=kaf -f - < ../db/roles.sql
docker compose run --rm worker node_modules/.bin/tsx scripts/migrate.ts
docker compose run --rm worker node_modules/.bin/tsx scripts/bootstrap-admin.ts --email ... --name "..."
docker compose up -d
curl https://<alan-adı>/saglik        # {"durum":"ok"} (ilk yedekten sonra)
```
Uptime Kuma arayüzü yalnızca SSH tüneliyle açılır: `ssh -L 3001:localhost:3001 sunucu`, sonra `http://localhost:3001`.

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
- `deploy/` – sunucu kurulumu: Docker Compose (uygulama, işçi, veritabanı, ClamAV, Caddy, Uptime Kuma)
- `scripts/` – göç, ilk yönetici, yedek, geri yükleme, anahtar üretimi, arka plan işçisi
