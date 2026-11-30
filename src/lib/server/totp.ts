import { generate, generateSecret, generateURI, verify } from "otplib";
import QRCode from "qrcode";
import { now } from "./clock";

export const TOTP_ISSUER = "KAF";
/** Saat kaymasına karşı bir önceki ve bir sonraki 30 saniyelik dilim kabul edilir. */
const TOLERANCE_SECONDS = 30;

export function newTotpSecret(): string {
  return generateSecret(); // 20 bayt, base32
}

export function totpUri(secret: string, accountLabel: string): string {
  return generateURI({ issuer: TOTP_ISSUER, label: accountLabel, secret });
}

export function totpQrDataUrl(uri: string): Promise<string> {
  return QRCode.toDataURL(uri, { errorCorrectionLevel: "M", margin: 1, width: 240 });
}

export function normalizeCode(code: string): string {
  return code.replace(/\s+/g, "");
}

/**
 * Kodu doğrular. afterStep verilirse o dilim ve öncesindeki kodlar reddedilir (aynı kodun ikinci
 * kez kullanılmasını engeller). Başarılıysa kullanılan zaman dilimini döndürür.
 */
export async function checkTotp(secret: string, code: string, afterStep?: number): Promise<number | null> {
  const token = normalizeCode(code);
  if (!/^\d{6}$/.test(token)) return null;
  const result = await verify({
    secret,
    token,
    epoch: Math.floor(now().getTime() / 1000),
    epochTolerance: TOLERANCE_SECONDS,
    ...(afterStep !== undefined && afterStep > 0 ? { afterTimeStep: afterStep } : {}),
  });
  if (!result.valid) return null;
  // TOTP sonucu kullanılan zaman dilimini içerir (HOTP sonucu içermez).
  const step = (result as { timeStep?: number }).timeStep;
  if (typeof step !== "number") throw new Error("TOTP doğrulama sonucu zaman dilimi içermiyor");
  return step;
}

/** Testler ve kurulum betiği için: şu anki kodu üretir. */
export function currentTotp(secret: string, at: Date = now()): Promise<string> {
  return generate({ secret, epoch: Math.floor(at.getTime() / 1000) });
}
