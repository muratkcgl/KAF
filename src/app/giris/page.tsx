import { redirect } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { currentActor } from "@/lib/web/auth";
import { loginAction } from "../actions/auth";

export const metadata = { title: "Giriş" };

export default async function LoginPage() {
  if (await currentActor()) redirect("/");
  return (
    <main className="dar">
      <h1>Giriş</h1>
      <div className="kart">
        <ActionForm action={loginAction} submitLabel="Devam" resetOnSuccess={false}>
          <label>
            E-posta
            <input name="email" type="email" autoComplete="username" required />
          </label>
          <label>
            Şifre
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
        </ActionForm>
        <p className="muted">Sonraki adımda doğrulama uygulamanızdaki 6 haneli kod istenecek.</p>
      </div>
    </main>
  );
}
