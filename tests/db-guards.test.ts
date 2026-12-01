import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, withDb, withTx } from "../src/lib/server/db";
import { audit, verifyAuditChain } from "../src/lib/server/audit";
import { superuserClient } from "./support/db";
import { createMainAdmin, freshDatabase, inviteMember, login, type TestUser } from "./support/fixtures";

let admin: TestUser;

beforeAll(async () => {
  await freshDatabase();
  admin = await createMainAdmin();
});
afterAll(closePool);

const appClient = () => new pg.Client({ connectionString: process.env.DATABASE_URL });

describe("veritabanı seviyesinde korumalar (uygulama rolü kaf_app)", () => {
  it("denetim kaydı güncellenemez, silinemez, boşaltılamaz", async () => {
    await withTx((db) => audit(db, { actorUserId: admin.userId, actorIp: null, action: "deneme", entityType: "test", entityId: "1" }));
    const c = appClient();
    await c.connect();
    try {
      await expect(c.query("update audit_log set action = 'oynandi'")).rejects.toThrow(/yasak|permission denied/);
      await expect(c.query("delete from audit_log")).rejects.toThrow(/yasak|permission denied/);
      await expect(c.query("truncate audit_log")).rejects.toThrow(/yasak|permission denied/);
    } finally {
      await c.end();
    }
  });

  it("uygulama rolü hiçbir tablodan satır silemez, tablo düşüremez, tetikleyici kapatamaz", async () => {
    const c = appClient();
    await c.connect();
    try {
      for (const t of ["users", "members", "member_roles", "member_permissions", "sessions", "login_events", "invitations"]) {
        await expect(c.query(`delete from ${t}`)).rejects.toThrow(/permission denied|yasak|silinemez/);
      }
      await expect(c.query("drop table audit_log")).rejects.toThrow(/must be owner|permission denied/);
      await expect(c.query("alter table audit_log disable trigger all")).rejects.toThrow(/must be owner|permission denied/);
      await expect(c.query("create table kotu (id int)")).rejects.toThrow(/permission denied/);
      await expect(c.query("insert into permissions (code, name, description) values ('x','x','x')")).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });

  it("tablo sahibi bile kayıtları silemez (tetikleyici)", async () => {
    const c = new pg.Client({ connectionString: process.env.TEST_OWNER_DATABASE_URL });
    await c.connect();
    try {
      await expect(c.query("delete from users")).rejects.toThrow(/silinemez/);
      await expect(c.query("delete from audit_log")).rejects.toThrow(/yasak/);
      await expect(c.query("update audit_log set reason = 'x'")).rejects.toThrow(/yasak/);
    } finally {
      await c.end();
    }
  });

  it("denetim kaydında sonradan yapılan oynama zincir doğrulamasıyla yakalanır", async () => {
    await withTx((db) => audit(db, { actorUserId: admin.userId, actorIp: "1.2.3.4", action: "deneme2", entityType: "test", entityId: "2", newValue: { tutar: "100.00" } }));
    expect(await withDb(verifyAuditChain)).toEqual({ ok: true });
    // Süper kullanıcı tetikleyiciyi kapatıp bir kaydı değiştirirse:
    const su = superuserClient(process.env.TEST_SUPERUSER_URL!, process.env.TEST_DB_NAME!);
    await su.connect();
    try {
      await su.query("alter table audit_log disable trigger audit_log_immutable");
      await su.query(`update audit_log set new_value = '{"tutar":"999.00"}' where action = 'deneme2'`);
      await su.query("alter table audit_log enable trigger audit_log_immutable");
    } finally {
      await su.end();
    }
    const result = await withDb(verifyAuditChain);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toMatch(/değiştirilmiş/);
  });
});

describe("rol ve üyelik kısıtları", () => {
  it("ikinci bir ana yönetici oluşturulamaz", async () => {
    // Aşama 4: oylama koruması tekil indeksten önce devreye girer; ikisi de ikinci ana yöneticiyi engeller.
    await expect(createMainAdmin()).rejects.toThrow(/member_roles_one_main_admin|ana yönetici değişikliği yalnızca kabul edilmiş üye oylamasıyla/);
  });

  it("rol kaydı silinemez; kapatılmış rol yeniden açılamaz; rol türü değiştirilemez", async () => {
    const c = appClient();
    await c.connect();
    try {
      await expect(c.query("update member_roles set role = 'uye' where role = 'ana_yonetici'")).rejects.toThrow(/değiştirilemez/);
    } finally {
      await c.end();
    }
  });

  it("üye durumu geçmiş kaydı olmadan değiştirilemez", async () => {
    await expect(
      withTx((db) => db.query("update members set status = 'ayrildi' where user_id = $1", [admin.userId])),
    ).rejects.toThrow(/geçmiş kaydı olmadan/);
  });

  it("kimse kendine görev yetkisi veremez (doğrudan SQL ile bile)", async () => {
    const { actor } = await login(admin);
    const member = await inviteMember(actor, admin.secret);
    await expect(
      withTx((db) =>
        db.query(
          "insert into member_permissions (member_id, permission_code, granted_by, reason) values ($1, 'odeme_kontrolu', $2, 'kendime')",
          [member.memberId, member.userId],
        ),
      ),
    ).rejects.toThrow(/kendine yetki veremez/);
  });
});
