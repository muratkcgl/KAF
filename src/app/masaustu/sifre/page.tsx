import { ActionForm } from "@/components/ActionForm";
import { requireActor } from "@/lib/web/auth";
import { changePasswordAction } from "../../actions/desktop";

export const metadata = { title: "Şifre" };

export default async function DesktopPasswordPage() {
  await requireActor();
  return (
    <main className="dar">
      <h1>Şifre değiştir</h1>
      <div className="kart">
        <ActionForm action={changePasswordAction} submitLabel="Şifreyi değiştir">
          <label>Mevcut şifre<input name="current" type="password" required autoComplete="current-password" /></label>
          <label>Yeni şifre (en az 12 karakter)<input name="next" type="password" required minLength={12} autoComplete="new-password" /></label>
          <label>Yeni şifre (tekrar)<input name="confirm" type="password" required minLength={12} autoComplete="new-password" /></label>
        </ActionForm>
        <p className="muted">Yeni şifreyi güvenli bir yere yazın. Bundan sonra alınan yedekler yeni şifreyle açılır; eski yedekler eski şifreyle.</p>
      </div>
    </main>
  );
}
