import { one, type Db } from "../db";

/**
 * Masaüstü (tek kullanıcı) biçimi açık mı? Bilgi veritabanındaki kurulum_ayari tablosundan okunur; böylece
 * uygulama ve veritabanı korumaları aynı kaynağa bakar. Ayarı yalnızca kurulum (tablo sahibi rolü) yazabilir.
 */
export async function tekKullanici(db: Db): Promise<boolean> {
  const r = await one<{ v: boolean }>(db, "select kaf_tek_kullanici() as v");
  return r.v;
}
