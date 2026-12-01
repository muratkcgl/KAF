import net from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { advanceClockForTests } from "../src/lib/server/clock";
import { closePool, many, one, withDb, withTx } from "../src/lib/server/db";
import { sendPendingEmails, sendPendingPushes, type Mailer, type Pusher } from "../src/lib/server/delivery";
import { notify, PUSH_BODY } from "../src/lib/server/notify";
import { isAllowedPushEndpoint, myPushDevices, subscribePush, unsubscribePush } from "../src/lib/server/push";
import { scanBuffer } from "../src/lib/server/virus";
import { storeFile } from "../src/lib/server/finance/files";
import { GET as health } from "../src/app/saglik/route";
import { freshDatabase } from "./support/fixtures";
import { PNG, setupFund, type Fund } from "./support/finance";

let fund: Fund;
const OWNER = process.env.TEST_OWNER_DATABASE_URL!;
const sub = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/abone-${n}`,
  keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) },
});

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen"]);
});
afterAll(async () => {
  delete process.env.KAF_CLAMAV_HOST;
  delete process.env.KAF_CLAMAV_PORT;
  delete process.env.KAF_BACKUP_EXPECTED;
  await closePool();
});

async function pendingEmails() {
  return withDb((db) => many<{ id: string; status: string }>(db, "select id, status from email_outbox where status = 'bekliyor'"));
}

describe("E-posta gönderimi", () => {
  it("kuyruktaki e-postalar gönderilir, hata olursa artan aralıkla yeniden denenir, 8 denemede bırakılır", async () => {
    // Önceki adımların (davet vb.) e-postalarını gönderip kuyruğu boşalt.
    const sentTo: string[] = [];
    const ok: Mailer = async (m) => { sentTo.push(m.to); };
    const first = await sendPendingEmails(ok, "kaf@ornek.com", 1000);
    expect(first.failed).toBe(0);
    expect(await pendingEmails()).toHaveLength(0);

    const m = fund.members[0]!;
    await withTx((db) => notify(db, m.user.userId, { kind: "deneme", title: "Deneme", body: "Gövde", email: true }));
    const bad: Mailer = async () => { throw new Error("SMTP kapalı"); };
    const r1 = await sendPendingEmails(bad, "kaf@ornek.com");
    expect(r1).toEqual({ sent: 0, failed: 1 });
    // Bekleme süresi dolmadan yeniden denenmez.
    expect(await sendPendingEmails(bad, "kaf@ornek.com")).toEqual({ sent: 0, failed: 0 });
    advanceClockForTests(3 * 60_000);
    const before = sentTo.length;
    expect(await sendPendingEmails(ok, "kaf@ornek.com")).toEqual({ sent: 1, failed: 0 });
    expect(sentTo.slice(before)).toEqual([m.user.email]);
    const row = await withDb((db) => one<{ status: string; attempts: number; error: string | null }>(
      db, "select status, attempts, error from email_outbox where subject = 'KAF: Deneme'"));
    expect(row).toEqual({ status: "gonderildi", attempts: 2, error: null });

    await withTx((db) => notify(db, m.user.userId, { kind: "deneme", title: "Hep hata", body: "x", email: true }));
    for (let i = 0; i < 8; i += 1) {
      advanceClockForTests(2 ** 9 * 60_000);
      await sendPendingEmails(bad, "kaf@ornek.com");
    }
    const failed = await withDb((db) => one<{ status: string; attempts: number; error: string }>(
      db, "select status, attempts, error from email_outbox where subject = 'KAF: Hep hata'"));
    expect(failed).toEqual({ status: "hata", attempts: 8, error: "SMTP kapalı" });
    advanceClockForTests(2 ** 9 * 60_000);
    expect(await sendPendingEmails(bad, "kaf@ornek.com")).toEqual({ sent: 0, failed: 0 });
  });
});

describe("Telefon bildirimleri (Web Push)", () => {
  it("geçersiz abonelik reddedilir; geçerli abonelik kaydedilir ve denetim kaydı düşer", async () => {
    const a = fund.members[0]!.actor;
    await expect(subscribePush(a, { endpoint: "http://duz-http.com/x", keys: sub(1).keys }, null)).rejects.toThrow(/geçersiz/);
    await expect(subscribePush(a, { endpoint: "https://x.com/1", keys: { p256dh: "kisa", auth: "k" } }, null)).rejects.toThrow(/geçersiz/);
    await expect(subscribePush(a, "bozuk", null)).rejects.toThrow(/geçersiz/);
    // Bilinmeyen veya iç ağ adresleri kabul edilmez (sunucu bu adrese istek atar).
    for (const endpoint of ["https://192.168.1.10/x", "https://localhost/x", "https://fcm.googleapis.com.kotu.com/x", "https://fcm.googleapis.com:8443/x", "https://kotu.com/?fcm.googleapis.com"]) {
      await expect(subscribePush(a, { endpoint, keys: sub(1).keys }, null)).rejects.toThrow(/geçersiz/);
    }
    expect(isAllowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isAllowedPushEndpoint("https://web.push.apple.com/abc")).toBe(true);
    expect(isAllowedPushEndpoint("https://wns2-db5p.notify.windows.com/w/?token=abc")).toBe(true);
    await subscribePush(a, sub(1), "Telefon");
    await subscribePush(a, sub(1), "Telefon"); // aynı cihaz ikinci kez: değişiklik yok
    expect(await myPushDevices(a)).toHaveLength(1);
    const audits = await withDb((db) => many(db, "select 1 from audit_log where action = 'push_acildi' and actor_user_id = $1", [a.userId]));
    expect(audits).toHaveLength(1);
  });

  it("aynı tarayıcıda başka hesap bildirim açarsa eski hesabın aboneliği kapanır", async () => {
    const a = fund.members[0]!.actor;
    const b = fund.members[1]!.actor;
    await subscribePush(b, sub(1), null);
    expect(await myPushDevices(a)).toHaveLength(0);
    expect(await myPushDevices(b)).toHaveLength(1);
    // B kapatır, sonra aynı tarayıcıda yeniden açar: yeni kayıt açılır.
    await unsubscribePush(b, sub(1).endpoint);
    expect(await myPushDevices(b)).toHaveLength(0);
    await subscribePush(b, sub(2), null);
    await subscribePush(a, sub(3), null);
    expect(await myPushDevices(b)).toHaveLength(1);
  });

  it("önemli bildirim yalnızca üyenin açık cihazlarına gider; 410 yanıtında abonelik kapanır; üye kapatınca gitmez", async () => {
    const a = fund.members[0]!;
    await withTx((db) => notify(db, a.user.userId, { kind: "deneme", title: "Rapor hazır", body: "Ekim raporu onayınızı bekliyor" }));
    // email: false olan bildirim telefona gitmez.
    let pushed: { endpoint: string; payload: string }[] = [];
    const ok: Pusher = async (s, payload) => { pushed.push({ endpoint: s.endpoint, payload }); };
    await sendPendingPushes(ok);
    expect(pushed).toHaveLength(0);

    await withTx((db) => notify(db, a.user.userId, { kind: "deneme", title: "Rapor hazır", body: "Ekim raporu onayınızı bekliyor", email: true }));
    await sendPendingPushes(ok);
    expect(pushed.map((p) => p.endpoint)).toEqual([sub(3).endpoint]);
    expect(JSON.parse(pushed[0]!.payload)).toEqual({ title: "Rapor hazır", body: PUSH_BODY, url: "/" });

    await withTx((db) => notify(db, a.user.userId, { kind: "deneme", title: "İkinci", body: "x", email: true }));
    const gone: Pusher = async () => { throw Object.assign(new Error("Gone"), { statusCode: 410 }); };
    expect(await sendPendingPushes(gone)).toEqual({ sent: 0, failed: 0, revoked: 1 });
    expect(await myPushDevices(a.actor)).toHaveLength(0);

    pushed = [];
    const b = fund.members[1]!;
    await unsubscribePush(b.actor, sub(2).endpoint);
    await withTx((db) => notify(db, b.user.userId, { kind: "deneme", title: "Üçüncü", body: "x", email: true }));
    await sendPendingPushes(ok);
    expect(pushed).toHaveLength(0);
  });

  it("uygulama rolü abonelik ve bildirim kayıtlarını silemez, kapatılmış aboneliği yeniden açamaz", async () => {
    await withDb(async (db) => {
      await expect(db.query("delete from push_outbox")).rejects.toThrow(/permission denied|silinemez/);
      await expect(db.query("delete from push_subscriptions")).rejects.toThrow(/permission denied|silinemez/);
      await expect(db.query("update push_subscriptions set revoked_at = null where revoked_at is not null")).rejects.toThrow();
      await expect(db.query("update push_subscriptions set endpoint = 'https://fcm.googleapis.com/baska'")).rejects.toThrow(/permission denied/);
    });
  });
});

/** INSTREAM protokolünü konuşan küçük sahte clamd: içinde "EICAR" geçen akışı zararlı bildirir. */
function fakeClamd(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let data = Buffer.alloc(0);
    let headerDone = false;
    sock.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (!headerDone) {
        const z = buf.indexOf(0);
        if (z < 0) return;
        if (buf.subarray(0, z).toString() !== "zINSTREAM") { sock.end("UNKNOWN COMMAND\0"); return; }
        buf = buf.subarray(z + 1);
        headerDone = true;
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          sock.end(data.includes("EICAR") ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0");
          return;
        }
        if (buf.length < 4 + len) return;
        data = Buffer.concat([data, buf.subarray(4, 4 + len)]);
        buf = buf.subarray(4 + len);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as net.AddressInfo).port;
    resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
  }));
}

describe("Virüs taraması", () => {
  it("temiz dosya 'temiz' işaretlenir, zararlı dosya ve ulaşılamayan tarayıcı yüklemeyi durdurur", async () => {
    const clam = await fakeClamd();
    try {
      const big = Buffer.alloc(200 * 1024, 7); // birden çok parça halinde gönderilir
      expect(await scanBuffer(big, { host: "127.0.0.1", port: clam.port })).toEqual({ clean: true });
      expect(await scanBuffer(Buffer.concat([big, Buffer.from("X5O!P%@AP EICAR")]), { host: "127.0.0.1", port: clam.port }))
        .toEqual({ clean: false, signature: "Eicar-Test-Signature" });

      process.env.KAF_CLAMAV_HOST = "127.0.0.1";
      process.env.KAF_CLAMAV_PORT = String(clam.port);
      const userId = fund.admin.user.userId;
      const id = await withTx((db) => storeFile(db, userId, { data: PNG, originalName: "dekont.png", purpose: "dekont" }));
      const f = await withDb((db) => one<{ scan_status: string }>(db, "select scan_status from files where id = $1", [id]));
      expect(f.scan_status).toBe("temiz");

      const infected = Buffer.concat([PNG, Buffer.from("EICAR")]);
      await expect(withTx((db) => storeFile(db, userId, { data: infected, originalName: "kotu.png", purpose: "dekont" })))
        .rejects.toThrow(/zararlı yazılım/);
    } finally {
      await clam.close();
    }
    const count = await withDb((db) => one<{ n: number }>(db, "select count(*)::int as n from files where original_name = 'kotu.png'"));
    expect(count.n).toBe(0);
    // Tarayıcı kapalı: dosya kabul edilmez.
    await expect(withTx((db) => storeFile(db, fund.admin.user.userId, { data: PNG, originalName: "x.png", purpose: "dekont" })))
      .rejects.toThrow(/Virüs taraması şu an yapılamıyor/);
    delete process.env.KAF_CLAMAV_HOST;
    delete process.env.KAF_CLAMAV_PORT;
  });
});

describe("Sağlık kontrolü", () => {
  it("veritabanı çalışıyorsa 200; yedek beklenen ortamda son yedek eskiyse 503 ve yalnızca sorun türü", async () => {
    const r = await health();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ durum: "ok", sorunlar: [] });
    expect(r.headers.get("cache-control")).toBe("no-store");

    process.env.KAF_BACKUP_EXPECTED = "1";
    const r2 = await health();
    expect(r2.status).toBe(503);
    // Yedek yok; ilk testte 8 kez başarısız olan e-posta da raporlanır.
    expect(await r2.json()).toEqual({ durum: "sorun", sorunlar: ["yedek_gecikti", "eposta_hatasi"] });

    const c = new pg.Client({ connectionString: OWNER });
    await c.connect();
    try {
      await c.query("insert into backup_runs (name, started_at, status) values ('20261201T000000Z', now(), 'calisiyor')");
      await c.query("update backup_runs set status = 'basarili', finished_at = now(), db_bytes = 1, file_count = 0, new_file_count = 0, manifest_sha256 = decode(repeat('00', 32), 'hex') where name = '20261201T000000Z'");
    } finally {
      await c.end();
    }
    const r3 = await health();
    expect(await r3.json()).toEqual({ durum: "sorun", sorunlar: ["eposta_hatasi"] });
    delete process.env.KAF_BACKUP_EXPECTED;
  });
});
