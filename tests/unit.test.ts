import { describe, expect, it } from "vitest";
import { checkPasswordPolicy } from "../src/lib/server/password";
import { decryptSecret, encryptSecret } from "../src/lib/server/crypto";
import { deviceLabel } from "../src/lib/server/auth/device-label";
import { normalizeRecoveryCode } from "../src/lib/server/auth/recovery";

describe("şifre kuralı", () => {
  it.each([
    ["kısa", /12/],
    ["123456789012345", /rakam/],
    ["aaaaaaaaaaaaaa", /farklı karakter/],
    ["password12345", /yaygın/],
    ["Fenerbahce1907!", /yaygın/],
    ["qwertyuiop123", /yaygın/],
  ])("%s reddedilir", (pw, re) => {
    expect(checkPasswordPolicy(pw)).toMatch(re);
  });

  it("e-postayı içeren şifre reddedilir", () => {
    expect(checkPasswordPolicy("ayse.kuzen-2026-xyz", { email: "ayse.kuzen@ornek.com" })).toMatch(/e-posta/);
  });

  it("güçlü şifre kabul edilir", () => {
    expect(checkPasswordPolicy("Mavi-Kedi-Uzun-Yol-42")).toBeNull();
  });
});

describe("şifreleme", () => {
  it("TOTP anahtarı şifrelenip geri çözülür; her şifrelemede farklı çıktı", () => {
    const a = encryptSecret("GEZDGNBVGY3TQOJQGEZDGNBVGY");
    const b = encryptSecret("GEZDGNBVGY3TQOJQGEZDGNBVGY");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY");
  });

  it("değiştirilmiş şifreli metin reddedilir", () => {
    const a = encryptSecret("gizli");
    const raw = Buffer.from(a.slice(3), "base64");
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    expect(() => decryptSecret("v1:" + raw.toString("base64"))).toThrow();
  });
});

describe("yardımcılar", () => {
  it("cihaz adı", () => {
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36")).toBe("Chrome · Android");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1")).toBe("Safari · iOS");
    expect(deviceLabel(null)).toBe("Bilinmeyen cihaz");
  });

  it("kurtarma kodu biçimden bağımsız", () => {
    expect(normalizeRecoveryCode("ab2cd-ef3gh")).toBe("AB2CDEF3GH");
  });
});
