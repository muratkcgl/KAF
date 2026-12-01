const dt = new Intl.DateTimeFormat("tr-TR", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Istanbul" });
const d = new Intl.DateTimeFormat("tr-TR", { dateStyle: "medium", timeZone: "Europe/Istanbul" });

export function formatDateTime(v: Date | string | null | undefined): string {
  return v ? dt.format(new Date(v)) : "–";
}

export function formatDate(v: Date | string | null | undefined): string {
  return v ? d.format(new Date(v)) : "–";
}

export const MEMBER_STATUS_NAMES: Record<string, string> = {
  aday: "Aday",
  aktif: "Aktif",
  ayriliyor: "Ayrılıyor",
  ayrildi: "Ayrıldı",
  vefat_surecinde: "Vefat sürecinde",
};

export const USER_STATUS_NAMES: Record<string, string> = { aktif: "Açık", askida: "Askıda", kapali: "Kapalı" };

export const LOGIN_EVENT_NAMES: Record<string, string> = {
  sifre_hatali: "Hatalı şifre",
  sifre_dogru: "Şifre doğru (kod bekleniyor)",
  totp_hatali: "Hatalı doğrulama kodu",
  totp_dogru: "Giriş yapıldı",
  kurtarma_kodu_hatali: "Hatalı kurtarma kodu",
  kurtarma_kodu_kullanildi: "Kurtarma koduyla giriş",
  hesap_kilitlendi: "Hesap geçici olarak kilitlendi",
  ip_kilitlendi: "IP geçici olarak kilitlendi",
  kilitli_deneme: "Kilitliyken deneme",
  erisim_engelli: "Erişim kapalıyken deneme",
  yeni_cihaz: "Yeni cihaz",
  cikis: "Çıkış",
  oturum_sonlandirildi: "Oturum kapatıldı",
  adim_dogrulama: "Kod yeniden doğrulandı",
  adim_dogrulama_hatali: "Yeniden doğrulamada hatalı kod",
  kurtarma_kodlari_yenilendi: "Kurtarma kodları yenilendi",
};

export const AUDIT_ACTION_NAMES: Record<string, string> = {
  sistem_kurulumu: "Sistem kurulumu (ilk ana yönetici)",
  davet_olusturuldu: "Davet oluşturuldu",
  davet_iptal_edildi: "Davet iptal edildi",
  davet_kabul_edildi: "Davet kabul edildi, üyelik açıldı",
  basvuru_baglantisi_olusturuldu: "Başvuru bağlantısı oluşturuldu",
  basvuru_baglantisi_iptal_edildi: "Başvuru bağlantısı iptal edildi",
  basvuru_alindi: "Başvuru alındı",
  basvuru_onaylandi: "Başvuru onaylandı",
  basvuru_reddedildi: "Başvuru reddedildi",
  rol_degistirildi: "Rol değiştirildi",
  yetki_verildi: "Görev yetkisi verildi",
  yetki_geri_alindi: "Görev yetkisi geri alındı",
  erisim_askiya_alindi: "Giriş erişimi askıya alındı",
  erisim_acildi: "Giriş erişimi açıldı",
  kurtarma_kodlari_yenilendi: "Kurtarma kodları yenilendi",
  sifre_degistirildi: "Şifre değiştirildi",
  kurum_eklendi: "Banka/kurum eklendi",
  hesap_acildi: "Fon hesabı açıldı",
  hesap_sahibi_eklendi: "Hesap sahibi eklendi",
  hesap_sahibi_sonlandirildi: "Hesap sahipliği sona erdi",
  saklama_duzeni_belirlendi: "Saklama düzeni belirlendi",
  fiyat_girildi: "Fiyat girildi",
  fiyat_onaylandi: "Fiyat onaylandı",
  fiyat_reddedildi: "Fiyat reddedildi",
  tatil_eklendi: "Piyasa tatili eklendi",
  para_yatirma_bildirildi: "Para yatırma bildirildi",
  dekont_yuklendi: "Dekont yüklendi",
  para_yatirma_iptal: "Para yatırma bildirimi iptal edildi",
  para_yatirma_onaylandi: "Para yatırma onaylandı",
  para_yatirma_reddedildi: "Para yatırma reddedildi",
  birim_ihrac_edildi: "Katkı birime dönüştü",
  alim_satim_girildi: "Alım-satım girildi",
  alim_satim_onaylandi: "Alım-satım onaylandı (deftere yazıldı)",
  alim_satim_reddedildi: "Alım-satım reddedildi",
  alim_satim_iptal: "Alım-satım iptal edildi",
  nav_kesinlesti: "NAV elle kesinleştirildi",
  katki_alt_siniri_degisti: "Katkı alt sınırı değişti",
};

export const ASSET_NAMES: Record<string, string> = {
  TRY: "TL",
  USD: "ABD doları",
  EUR: "Euro",
  XAU_BANKA: "Banka altını (gr)",
  XAU_YATIRIM: "Yatırım hesabı altını (gr)",
  XAU_FIZIKI: "Fiziki altın (türlere göre)",
  XAU_HAS: "Has altın alış fiyatı (gr, fiziki altın değerlemesi için)",
};

export const DEPOSIT_STATUS_NAMES: Record<string, string> = {
  bildirildi: "Kontrol bekliyor",
  onaylandi: "Onaylandı, birime dönüşüm bekliyor",
  birime_donustu: "Birime dönüştü",
  reddedildi: "Reddedildi",
  iptal: "İptal edildi",
};

export const TRADE_STATUS_NAMES: Record<string, string> = {
  onay_bekliyor: "İkinci onay bekliyor",
  uygulandi: "Onaylandı, deftere yazıldı",
  reddedildi: "Reddedildi",
  iptal: "İptal edildi",
};

export const PRICE_STATUS_NAMES: Record<string, string> = {
  onay_bekliyor: "Onay bekliyor",
  onaylandi: "Onaylı",
  reddedildi: "Reddedildi",
};

export const HOLDER_ROLE_NAMES: Record<string, string> = {
  asil_sahip: "Asıl sahip",
  ortak_sahip: "Ortak sahip",
  yetkili_vekil: "Yetkili / vekil",
};

/** Miktar gösterimi: gereksiz sıfırlar olmadan, Türkçe ondalık virgülle. */
export function formatQty(v: string | { toFixed(): string }, maxDp = 6): string {
  const s = typeof v === "string" ? v : v.toFixed();
  const [i, f = ""] = s.split(".");
  const frac = f.slice(0, maxDp).replace(/0+$/, "");
  const neg = i!.startsWith("-");
  const digits = neg ? i!.slice(1) : i!;
  return `${neg ? "-" : ""}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}${frac ? "," + frac : ""}`;
}
