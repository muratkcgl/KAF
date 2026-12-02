import { hasFreshStepUp } from "@/lib/server/auth/session";
import { isDesktopApp, SECURITY } from "@/lib/server/config";
import type { Actor } from "@/lib/server/actor";
import { stepUpAction } from "@/app/actions/auth";
import { ActionForm } from "./ActionForm";

/** Kritik işlemlerden önce doğrulama kodunun yeniden girilmesi için kutu. */
export async function StepUpBox({ actor }: { actor: Actor }) {
  // Masaüstü programında doğrulama kodu yoktur (tek kullanıcı, şifreyle giriş).
  if (isDesktopApp()) return null;
  const fresh = await hasFreshStepUp(actor);
  return (
    <section className="kart" id="adim-dogrulama">
      <h2>Kritik işlem doğrulaması</h2>
      {fresh ? (
        <p className="alert alert-ok" data-testid="adim-dogrulandi">
          Doğrulama kodunuz son {SECURITY.stepUpMinutes} dakika içinde girildi; kritik işlemler açık.
        </p>
      ) : (
        <>
          <p className="muted">
            Davet, onay, rol ve yetki değişikliği gibi işlemler için doğrulama uygulamanızdaki 6 haneli kodu girin. Kod{" "}
            {SECURITY.stepUpMinutes} dakika geçerli olur.
          </p>
          <ActionForm action={stepUpAction} submitLabel="Doğrula" className="form-satir">
            <label>
              Doğrulama kodu
              <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required />
            </label>
          </ActionForm>
        </>
      )}
    </section>
  );
}
