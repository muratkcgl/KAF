/**
 * Oylama süresi ve hatırlatma aralığı (Karar 15). Kullanıcı kararı bekleniyor; önerilen değerlerle çalışılıyor
 * (14 gün, 3 günde bir hatırlatma). Değer, teklif açılırken teklife yazılır; sonradan değişse bile açık teklifler etkilenmez.
 */
export const VOTE_DAYS = 14;
export const REMINDER_DAYS = 3;
