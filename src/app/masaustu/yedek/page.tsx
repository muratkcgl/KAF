import { now } from "@/lib/server/clock";
import { BackupActions } from "@/components/desktop/BackupActions";
import { listBackupFiles, readUsbCopyInfo } from "@/lib/desktop-shared/backup-info";
import { requirePageCapability } from "@/lib/web/auth";
import { formatDateTime } from "@/lib/web/format";

export const metadata = { title: "Yedek" };

export default async function DesktopBackupPage() {
  await requirePageCapability("fon_yonetimi");
  const dir = process.env.KAF_BACKUP_DIR ?? "";
  const [backups, usb] = await Promise.all([dir ? listBackupFiles(dir) : Promise.resolve([]), dir ? readUsbCopyInfo(dir) : Promise.resolve(null)]);
  const days = usb ? Math.floor((now().getTime() - new Date(usb.at).getTime()) / 86400_000) : null;
  return (
    <main>
      <h1>Yedek</h1>
      <section className="kart">
        <p>
          Program her kapanışta bu bilgisayara şifreli yedek alır (son 30 yedek ve her ayın son yedeği saklanır). Bilgisayar bozulur
          veya çalınırsa kayıtlar ancak USB bellekteki kopyadan kurtarılır: <strong>her ay sonunda yedeği USB belleğe kopyalayın</strong>
          ve USB belleği bilgisayardan ayrı bir yerde saklayın. Yedek, yönetici şifresi olmadan açılamaz.
        </p>
        {usb ? (
          <p className={days !== null && days > 31 ? "alert alert-warn" : "muted"}>
            Son USB kopyası: {formatDateTime(usb.at)} ({days} gün önce).
          </p>
        ) : (
          <p className="alert alert-warn">Henüz USB belleğe yedek kopyalanmadı.</p>
        )}
      </section>
      <BackupActions />
      <section className="kart">
        <h2>Bu bilgisayardaki yedekler ({backups.length})</h2>
        <table>
          <thead><tr><th>Alındığı an</th><th className="sag">Boyut</th></tr></thead>
          <tbody>
            {backups.map((b) => (
              <tr key={b.name}><td>{formatDateTime(b.createdAt)}</td><td className="sag">{(b.bytes / 1024 / 1024).toFixed(1)} MB</td></tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
