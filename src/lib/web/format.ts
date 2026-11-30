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
};
