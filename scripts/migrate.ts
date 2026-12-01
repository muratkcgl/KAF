/**
 * Göç çalıştırıcı. db/migrations altındaki .sql dosyalarını ad sırasıyla, her birini tek işlem
 * içinde uygular. Uygulanmış bir dosyanın içeriği sonradan değiştirilmişse durur (sağlama özeti).
 * Tablo sahibi rolüyle çalışır: DATABASE_OWNER_URL.
 */
import { runMigrations } from "../src/lib/server/migrations";

const url = process.env.DATABASE_OWNER_URL;
if (!url) {
  console.error("DATABASE_OWNER_URL tanımlı değil.");
  process.exit(1);
}
runMigrations(url)
  .then((applied) => {
    console.log(applied.length ? `Uygulanan göçler: ${applied.join(", ")}` : "Yeni göç yok.");
  })
  .catch((err) => {
    console.error("Göç başarısız:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
