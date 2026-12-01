import { ActionForm } from "@/components/ActionForm";
import { isApplicationLinkUsable } from "@/lib/server/members/applications";
import { submitApplicationAction } from "../../actions/public";

export const metadata = { title: "Üyelik başvurusu" };

export default async function ApplyPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const usable = /^[A-Za-z0-9_-]{20,100}$/.test(token) && (await isApplicationLinkUsable(token));
  if (!usable) {
    return (
      <main className="dar">
        <h1>Başvuru bağlantısı geçersiz</h1>
        <p>Bu bağlantı bulunamadı, iptal edilmiş veya süresi dolmuş.</p>
      </main>
    );
  }
  return (
    <main className="dar">
      <h1>KAF üyelik başvurusu</h1>
      <div className="kart">
        <p className="muted">
          Başvurunuz fon yöneticisine iletilir. Onaylanırsa size hesabınızı oluşturmanız için bir davet bağlantısı gönderilir.
        </p>
        <ActionForm action={submitApplicationAction.bind(null, token)} submitLabel="Başvur">
          <label>Ad soyad<input name="fullName" required minLength={2} maxLength={120} autoComplete="name" /></label>
          <label>E-posta<input name="email" type="email" required autoComplete="email" /></label>
          <label>Telefon (isteğe bağlı)<input name="phone" type="tel" maxLength={32} autoComplete="tel" /></label>
          <label>Not (isteğe bağlı; ör. kimin akrabasısınız)<textarea name="message" maxLength={2000} /></label>
        </ActionForm>
      </div>
    </main>
  );
}
