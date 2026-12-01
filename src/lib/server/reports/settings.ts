/**
 * Aylık rapora cevap süresi ve süre dolunca sessizliğin onay sayılması (Madde 16, kullanıcı kararı 2026-12-01:
 * "14 gün, cevapsız onay sayılsın"). Değerler rapor sunulurken rapora yazılır; sonradan değişse bile sunulmuş raporlar etkilenmez.
 */
export const REPORT_RESPONSE_DAYS = 14;
export const SILENCE_COUNTS_AS_APPROVAL = true;
