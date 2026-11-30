# KAF – Kuzen Atılım Fonu

KAF üyelerinin ortak birikim ve yatırımlarını takip ettiği web uygulaması (PWA).
Mimari ve kurallar: "KAF – Mimari ve Tasarım Belgesi (Sürüm 0.1)" ve "KAF Kuralları v1".

> **Durum:** Aşama 1 (giriş, üyelik, yetki). Finansal modüller (defter, NAV, katkı) henüz yok.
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
npm test                          # 80 test: veritabanı korumaları, giriş, üyelik, yetkisiz erişim, denetim kaydı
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
