import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { SECURITY } from "@/lib/server/config";
import { prepareInvitationAcceptance } from "@/lib/server/members/invitations";
import { acceptInvitationAction } from "../../actions/public";

export const metadata = { title: "Daveti kabul et" };

export default async function AcceptInvitationPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const view = /^[A-Za-z0-9_-]{20,100}$/.test(token) ? await prepareInvitationAcceptance(token) : null;
  if (!view) {
    return (
      <main className="dar">
        <h1>Davet geçersiz</h1>
        <p>Bu davet bulunamadı, kullanılmış, iptal edilmiş veya süresi dolmuş. Yeni bir davet için fon yöneticisiyle görüşün.</p>
      </main>
    );
  }
  return (
    <main className="dar">
      <h1>KAF&apos;a hoş geldiniz</h1>
      <div className="kart">
        <p>
          <strong>{view.fullName}</strong> ({view.email}) adına hesap oluşturuyorsunuz.
        </p>
      </div>
      <div className="kart">
        <h2>1. Doğrulama uygulamasını kurun</h2>
        <p className="muted">
          Telefonunuzdaki Google Authenticator, Microsoft Authenticator veya benzeri bir uygulamayla bu kodu tarayın. Her girişte
          bu uygulamadaki 6 haneli kod istenecek.
        </p>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="qr" src={view.qrDataUrl} alt="Doğrulama uygulaması için QR kodu" width={240} height={240} />
        <details>
          <summary>QR kodunu tarayamıyorum</summary>
          <p className="muted">Uygulamaya elle şu anahtarı girin (zamana dayalı, 6 hane):</p>
          <p className="mono" data-testid="totp-anahtari">{view.totpSecret}</p>
        </details>
      </div>
      <div className="kart">
        <h2>2. Şifrenizi belirleyin ve kodu girin</h2>
        <ActionForm action={acceptInvitationAction.bind(null, token)} submitLabel="Hesabımı oluştur" resetOnSuccess>
          <label>
            Şifre (en az {SECURITY.passwordMinLength} karakter; uzun bir cümle iyi bir seçimdir)
            <input name="password" type="password" autoComplete="new-password" required minLength={SECURITY.passwordMinLength} />
          </label>
          <label>
            Şifre (tekrar)
            <input name="passwordConfirm" type="password" autoComplete="new-password" required />
          </label>
          <label>
            Telefon (isteğe bağlı)
            <input name="phone" type="tel" autoComplete="tel" maxLength={32} />
          </label>
          <label>
            Uygulamadaki 6 haneli kod
            <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required />
          </label>
        </ActionForm>
        <p className="muted">
          Hesabınız oluşunca kurtarma kodlarınız burada bir kez gösterilecek. Onları kaydettikten sonra <Link href="/giris">giriş yapın</Link>.
        </p>
      </div>
    </main>
  );
}
