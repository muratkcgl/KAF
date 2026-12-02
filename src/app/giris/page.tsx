import { redirect } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { isDesktopApp } from "@/lib/server/config";
import { desktopStatus } from "@/lib/server/desktop/service";
import { currentActor } from "@/lib/web/auth";
import { loginAction } from "../actions/auth";
import { desktopLoginAction, setupAction } from "../actions/desktop";

export const metadata = { title: "Giriş" };

export default async function LoginPage() {
  if (await currentActor()) redirect("/");
  if (isDesktopApp()) return <DesktopEntry />;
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

async function DesktopEntry() {
  const s = await desktopStatus();
  if (!s.setupDone) {
    return (
      <main className="dar">
        <h1>KAF&apos;a hoş geldiniz</h1>
        <div className="kart">
          <p>Program ilk kez açılıyor. Fonu yönetecek kişinin adını ve programa giriş şifresini belirleyin.</p>
          <ActionForm action={setupAction} submitLabel="Kurulumu tamamla" resetOnSuccess={false}>
            <label>
              Adınız soyadınız
              <input name="fullName" required minLength={2} maxLength={120} autoComplete="name" />
            </label>
            <label>
              Şifre (en az 12 karakter)
              <input name="password" type="password" required minLength={12} autoComplete="new-password" />
            </label>
            <label>
              Şifre (tekrar)
              <input name="passwordConfirm" type="password" required minLength={12} autoComplete="new-password" />
            </label>
          </ActionForm>
          <p className="alert alert-warn">
            Şifreyi kâğıda yazıp güvenli bir yerde saklayın. Yedekler de bu şifreyle şifrelenir; şifre unutulursa ne programa
            girilebilir ne de yedekler açılabilir.
          </p>
        </div>
      </main>
    );
  }
  return (
    <main className="dar">
      <h1>Programı açın</h1>
      <p className="muted">Fon kayıtlarına girmek için şifrenizi yazın.</p>
      <div className="kart">
        <ActionForm action={desktopLoginAction} submitLabel="Giriş" resetOnSuccess={false}>
          <label>
            Şifre
            <input name="password" type="password" autoComplete="current-password" required autoFocus />
          </label>
        </ActionForm>
      </div>
    </main>
  );
}
