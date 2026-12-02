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
  cekim_talep_edildi: "Çekim talep edildi",
  cekim_iptal: "Çekim talebi iptal edildi",
  cekim_onaylandi: "Çekim onaylandı",
  cekim_reddedildi: "Çekim reddedildi",
  birim_itfa_edildi: "Birim itfa edildi",
  odeme_girildi: "Üyeye ödeme girildi",
  odeme_onaylandi: "Üyeye ödeme onaylandı (deftere yazıldı)",
  odeme_reddedildi: "Üyeye ödeme reddedildi",
  odeme_iptal: "Üyeye ödeme iptal edildi",
  satis_plani_olusturuldu: "Varlık satış planı oluşturuldu",
  satis_plani_gerceklesti: "Satış planı gerçekleşti",
  satis_plani_iptal: "Satış planı iptal edildi",
  gider_girildi: "Gider girildi",
  gider_onaylandi: "Gider onaylandı (deftere yazıldı)",
  gider_reddedildi: "Gider reddedildi",
  gider_iptal: "Gider iptal edildi",
  gelir_girildi: "Gelir girildi",
  gelir_onaylandi: "Gelir onaylandı (deftere yazıldı)",
  gelir_reddedildi: "Gelir reddedildi",
  gelir_iptal: "Gelir iptal edildi",
  ekstre_yuklendi: "Banka ekstresi yüklendi",
  ekstre_satiri_eslesti: "Ekstre satırı elle eşleştirildi",
  ekstre_yeniden_eslesti: "Ekstre satırları yeniden eşleştirildi",
  inceleme_kapatildi: "İnceleme maddesi kapatıldı",
  fiziki_altin_turu_eklendi: "Fiziki altın türü eklendi",
  kesinti_orani_girildi: "Kesinti oranı girildi",
  kesinti_orani_onaylandi: "Kesinti oranı onaylandı",
  kesinti_orani_reddedildi: "Kesinti oranı reddedildi",
  fiziki_sayim_girildi: "Fiziki sayım girildi",
  fiziki_sayim_onaylandi: "Fiziki sayım onaylandı",
  fiziki_sayim_reddedildi: "Fiziki sayım reddedildi",
  limit_degisikligi_kaydedildi: "İşlem limiti değişikliği kaydedildi (24 saat sonra geçerli)",
  oylama_acildi: "Oylama açıldı",
  oy_kullanildi: "Oy kullanıldı",
  oylama_sonuclandi: "Oylama sonuçlandı",
  oylama_geri_cekildi: "Oylama geri çekildi",
  ana_yonetici_degisti: "Ana yönetici değişti (üye oylamasıyla)",
  gecici_devir_yapildi: "Geçici yönetici devri yapıldı",
  gecici_devir_bitirildi: "Geçici devir erken bitirildi",
  duzeltme_talebi_acildi: "Tarihsel düzeltme talebi açıldı",
  duzeltme_uygulandi: "Tarihsel düzeltme uygulandı",
  duzeltme_uygulanamadi: "Kabul edilen düzeltme uygulanamadı",
  yatirim_teklif_edildi: "Yatırım teklif edildi",
  yatirim_oylama_sonucu: "Yatırım oylaması sonuçlandı",
  ek_katki_suresi_uzatildi: "Ek katkı süresi uzatıldı",
  yatirim_iptal_edildi: "Yatırım iptal edildi",
  ek_katki_bildirildi: "Ek katkı bildirildi",
  ek_katki_onaylandi: "Ek katkı onaylandı",
  ek_katki_reddedildi: "Ek katkı reddedildi",
  ek_katki_geri_alindi: "Ek katkı bildirimi geri alındı",
  ek_katki_iadesi_girildi: "Ek katkı iadesi girildi",
  ek_katki_iade_edildi: "Ek katkı iade edildi",
  ek_katki_iadesi_reddedildi: "Ek katkı iadesi reddedildi",
  yatirim_alimi_girildi: "Yatırım alımı girildi",
  yatirim_alindi: "Yatırım alındı (deftere yazıldı)",
  yatirim_alimi_reddedildi: "Yatırım alımı reddedildi",
  yatirim_degeri_girildi: "Yatırım değer tespiti girildi",
  yatirim_degeri_onaylandi: "Yatırım değer tespiti onaylandı",
  yatirim_degeri_reddedildi: "Yatırım değer tespiti reddedildi",
  yatirim_satisi_girildi: "Yatırım satışı girildi",
  yatirim_satildi: "Yatırım satıldı (deftere yazıldı)",
  yatirim_satisi_reddedildi: "Yatırım satışı reddedildi",
  aylik_rapor_sunuldu: "Aylık rapor üye onayına sunuldu",
  aylik_rapor_onaylandi: "Üye aylık raporu onayladı",
  aylik_rapor_reddedildi: "Üye aylık raporu reddetti",
  aylik_rapor_geri_cekildi: "Aylık rapor geri çekildi",
  aylik_rapor_sessiz_onay: "Cevap süresi doldu, cevapsız üyeler onaylamış sayıldı",
  donem_kapandi: "Dönem kapandı, rapor arşivlendi",
  push_acildi: "Cihazda bildirimler açıldı",
  push_kapatildi: "Cihazda bildirimler kapatıldı",
};

export const PROPOSAL_KIND_NAMES: Record<string, string> = {
  yatirim: "Yeni yatırım", dagitim: "Kazanç dağıtımı", yonetici_degisikligi: "Ana yönetici değişikliği", kapanis: "Fonun kapatılması",
  duzeltme: "Tarihsel düzeltme", devir_onayi: "Geçici devirde önemli işlem onayı", diger: "Diğer önemli karar",
};

export const PROPOSAL_STATUS_NAMES: Record<string, string> = {
  acik: "Oylamada", kabul: "Kabul edildi", red: "Reddedildi", sonucsuz: "Süre doldu, sonuçsuz", iptal: "Geri çekildi",
};

export const INVESTMENT_STATUS_NAMES: Record<string, string> = {
  oylamada: "Üye oylamasında", reddedildi: "Oylamada reddedildi", sonucsuz: "Oylama sonuçsuz kaldı", onaylandi: "Onaylandı, alım bekliyor",
  alindi: "Elde tutuluyor", satildi: "Satıldı", iptal: "İptal edildi",
};

export const CORRECTION_STATUS_NAMES: Record<string, string> = {
  oylamada: "Oylamada (veya kabul edildi, uygulanmayı bekliyor)", reddedildi: "Reddedildi", sonucsuz: "Oylama sonuçsuz kaldı", uygulandi: "Uygulandı", iptal: "Geri çekildi",
};

export const WITHDRAWAL_STATUS_NAMES: Record<string, string> = {
  talep_edildi: "Onay bekliyor",
  onaylandi: "Onaylandı, gün sonu NAV'ı bekleniyor",
  itfa_edildi: "İtfa edildi, ödeme bekliyor",
  odendi: "Ödendi",
  reddedildi: "Reddedildi",
  iptal: "İptal edildi",
};

export const SALE_PLAN_STATUS_NAMES: Record<string, string> = { planlandi: "Planlandı", gerceklesti: "Gerçekleşti", iptal: "İptal edildi" };

export const REVIEW_REASON_NAMES: Record<string, string> = {
  eslesmedi: "Kayıtlı bir işlemle eşleşmedi",
  mukerrer: "Mükerrer olabilir",
  tanimsiz_giris: "Tanımlanmamış gelen para (2001'de bekliyor)",
  tutar_farkli: "Referans tuttu, tutar farklı",
};

export const MATCH_TARGET_NAMES: Record<string, string> = {
  deposit_notice: "Katkı", payout: "Üyeye ödeme", expense: "Gider", income: "Gelir", trade: "Alım-satım", tanimsiz: "Tanımsız giriş",
  investment_contribution: "Ek katkı", investment_refund: "Ek katkı iadesi", investment_purchase: "Yatırım alımı", investment_disposal: "Yatırım satışı",
};

export const COUNT_STATUS_NAMES: Record<string, string> = { onay_bekliyor: "İkinci kişinin onayını bekliyor", onaylandi: "Onaylandı", reddedildi: "Reddedildi" };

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
