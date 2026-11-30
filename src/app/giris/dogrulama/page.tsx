import { redirect } from "next/navigation";
import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { hasPendingLogin } from "@/lib/server/auth/login";
import { withDb } from "@/lib/server/db";
import { readCookie } from "@/lib/web/request";
import { secondFactorAction } from "../../actions/auth";

export const metadata = { title: "Doğrulama" };

export default async function SecondFactorPage() {
  const pending = await readCookie("giris");
  if (!pending || !(await withDb((db) => hasPendingLogin(db, pending)))) redirect("/giris");
  return (
    <main className="dar">
      <h1>Doğrulama kodu</h1>
      <div className="kart">
        <ActionForm action={secondFactorAction} submitLabel="Giriş yap" resetOnSuccess={false}>
          <input type="hidden" name="method" value="totp" />
          <label>
            Doğrulama uygulamasındaki 6 haneli kod
            <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required autoFocus />
          </label>
        </ActionForm>
      </div>
      <details className="kart">
        <summary>Telefonuma erişemiyorum: kurtarma kodu kullan</summary>
        <ActionForm action={secondFactorAction} submitLabel="Kurtarma koduyla giriş" resetOnSuccess={false}>
          <input type="hidden" name="method" value="kurtarma" />
          <label>
            Kurtarma kodu (ör. ABCDE-23456)
            <input name="code" autoComplete="off" required />
          </label>
        </ActionForm>
      </details>
      <p className="muted"><Link href="/giris">Giriş sayfasına dön</Link></p>
    </main>
  );
}
