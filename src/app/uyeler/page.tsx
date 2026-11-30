import Link from "next/link";
import { hasCapability, ROLE_NAMES } from "@/lib/server/authz/roles";
import { listMembers } from "@/lib/server/members/queries";
import { currentAuthority, requireActor } from "@/lib/web/auth";
import { formatDate, MEMBER_STATUS_NAMES, USER_STATUS_NAMES } from "@/lib/web/format";

export const metadata = { title: "Üyeler" };

export default async function MembersPage() {
  const actor = await requireActor();
  const [members, authority] = await Promise.all([listMembers(actor), currentAuthority()]);
  const admin = hasCapability(authority, "uye_yonetimi");
  return (
    <main>
      <h1>Üyeler</h1>
      <div className="kart tablo-kap">
        <table>
          <thead>
            <tr>
              <th>Ad soyad</th>
              <th>Rol</th>
              <th>Üyelik</th>
              <th>Başlangıç</th>
              {admin && <th>E-posta</th>}
              {admin && <th>Giriş erişimi</th>}
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.member_id}>
                <td>{admin ? <Link href={`/uyeler/${m.member_id}`}>{m.full_name}</Link> : m.full_name}</td>
                <td>{ROLE_NAMES[m.role]}</td>
                <td>{MEMBER_STATUS_NAMES[m.status] ?? m.status}</td>
                <td>{formatDate(m.joined_at)}</td>
                {admin && <td>{m.email}</td>}
                {admin && (
                  <td>
                    <span className={m.user_status === "aktif" ? "rozet" : "rozet rozet-hata"}>{USER_STATUS_NAMES[m.user_status ?? ""]}</span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}
