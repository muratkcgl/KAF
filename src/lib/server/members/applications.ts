import { z } from "zod";
import { audit } from "../audit";
import { normalizeEmail } from "../auth/login";
import { requireStepUp } from "../auth/session";
import { requireCapability } from "../authz/roles";
import { now } from "../clock";
import { config, SECURITY } from "../config";
import { randomToken, sha256 } from "../crypto";
import { many, maybeOne, one, withDb, withTx, type Db } from "../db";
import { KafError } from "../errors";
import type { Actor, RequestMeta } from "../actor";
import { insertInvitation } from "./invitations";

export function applicationUrl(token: string): string {
  return `${config().KAF_BASE_URL.replace(/\/$/, "")}/basvuru/${token}`;
}

export async function createApplicationLink(actor: Actor, raw: { label: string; days: number; maxUses: number | null }) {
  const input = z
    .object({
      label: z.string().trim().min(1, "Bağlantıya bir ad verin.").max(120),
      days: z.number().int().min(1, "Süre en az 1 gün.").max(90, "Süre en fazla 90 gün."),
      maxUses: z.number().int().min(1).max(500).nullable(),
    })
    .parse(raw);
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    await requireStepUp(db, actor);
    const token = randomToken();
    const at = now();
    const expires = new Date(at.getTime() + input.days * 86400_000);
    const link = await one<{ id: string }>(
      db,
      `insert into application_links (token_hash, label, created_by, created_at, expires_at, max_uses)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [sha256(token), input.label, actor.userId, at, expires, input.maxUses],
    );
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "basvuru_baglantisi_olusturuldu",
      entityType: "application_link",
      entityId: link.id,
      newValue: { label: input.label, expires_at: expires.toISOString(), max_uses: input.maxUses },
    });
    return { id: link.id, url: applicationUrl(token) };
  });
}

export async function revokeApplicationLink(actor: Actor, linkId: string) {
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    const r = await maybeOne<{ id: string; label: string }>(
      db,
      "update application_links set revoked_at = $2, revoked_by = $3 where id = $1 and revoked_at is null returning id, label",
      [linkId, now(), actor.userId],
    );
    if (!r) throw new KafError("bulunamadi", "Bağlantı bulunamadı.");
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "basvuru_baglantisi_iptal_edildi",
      entityType: "application_link",
      entityId: r.id,
      newValue: { label: r.label },
    });
  });
}

export interface ApplicationLinkRow {
  id: string;
  label: string;
  created_at: Date;
  expires_at: Date;
  max_uses: number | null;
  revoked_at: Date | null;
  uses: number;
}

export async function listApplicationLinks(actor: Actor): Promise<ApplicationLinkRow[]> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    return many<ApplicationLinkRow>(
      db,
      `select l.id, l.label, l.created_at, l.expires_at, l.max_uses, l.revoked_at,
              (select count(*)::int from membership_applications a where a.link_id = l.id) as uses
         from application_links l order by l.created_at desc limit 100`,
    );
  });
}

async function findUsableLink(db: Db, token: string, lock = false) {
  return maybeOne<{ id: string; label: string }>(
    db,
    `select l.id, l.label from application_links l
      where l.token_hash = $1 and l.revoked_at is null and l.expires_at > $2
        and (l.max_uses is null or (select count(*) from membership_applications a where a.link_id = l.id) < l.max_uses)
      ${lock ? "for update" : ""}`,
    [sha256(token), now()],
  );
}

export async function isApplicationLinkUsable(token: string): Promise<boolean> {
  return withDb(async (db) => (await findUsableLink(db, token)) !== null);
}

const applicationSchema = z.object({
  fullName: z.string().trim().min(2, "Ad soyad en az 2 karakter olmalı.").max(120),
  email: z.string().trim().toLowerCase().email("Geçerli bir e-posta adresi girin.").max(254),
  phone: z.string().trim().max(32).optional(),
  message: z.string().trim().max(2000).optional(),
});

export type SubmitResult = { ok: true } | { ok: false; message: string };

/** Herkese açık başvuru. Yanıt, e-postanın sistemde olup olmadığını belli etmez. */
export async function submitApplication(token: string, raw: unknown, meta: RequestMeta): Promise<SubmitResult> {
  const parsed = applicationSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Form hatalı." };
  const input = parsed.data;
  const email = normalizeEmail(input.email);
  return withTx(async (db) => {
    const link = await findUsableLink(db, token, true);
    if (!link) return { ok: false, message: "Başvuru bağlantısı geçersiz veya süresi dolmuş." };
    const at = now();
    if (meta.ip) {
      await db.query("select pg_advisory_xact_lock(hashtext($1))", [`kaf-apply:${meta.ip}`]);
      const { n } = await one<{ n: number }>(
        db,
        "select count(*)::int as n from membership_applications where ip = $1 and submitted_at > $2",
        [meta.ip, new Date(at.getTime() - 3600_000)],
      );
      if (n >= SECURITY.applicationsPerIpPerHour) return { ok: false, message: "Çok fazla başvuru yapıldı. Lütfen daha sonra deneyin." };
    }
    const existingUser = await maybeOne(db, "select 1 from users where email = $1", [email]);
    const pending = await maybeOne(db, "select 1 from membership_applications where email = $1 and status = 'bekliyor'", [email]);
    if (existingUser || pending) return { ok: true }; // sessizce yok say: e-posta varlığı sızdırılmaz
    const app = await one<{ id: string }>(
      db,
      `insert into membership_applications (link_id, full_name, email, phone, message, submitted_at, ip)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [link.id, input.fullName, email, input.phone || null, input.message || null, at, meta.ip],
    );
    await audit(db, {
      actorUserId: null,
      actorIp: meta.ip,
      action: "basvuru_alindi",
      entityType: "membership_application",
      entityId: app.id,
      newValue: { full_name: input.fullName, email, link_id: link.id },
    });
    return { ok: true };
  });
}

export interface ApplicationRow {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  message: string | null;
  submitted_at: Date;
  status: "bekliyor" | "onaylandi" | "reddedildi";
  decided_at: Date | null;
  decision_reason: string | null;
  decided_by_name: string | null;
  link_label: string;
}

export async function listApplications(actor: Actor): Promise<ApplicationRow[]> {
  return withDb(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    return many<ApplicationRow>(
      db,
      `select a.id, a.full_name, a.email, a.phone, a.message, a.submitted_at, a.status, a.decided_at, a.decision_reason,
              u.full_name as decided_by_name, l.label as link_label
         from membership_applications a
         join application_links l on l.id = a.link_id
         left join users u on u.id = a.decided_by
        order by (a.status = 'bekliyor') desc, a.submitted_at desc limit 200`,
    );
  });
}

/** Başvuruyu onaylar ve başvurana davet bağlantısı üretir. Hesap, kişi daveti kabul edince oluşur. */
export async function approveApplication(actor: Actor, applicationId: string) {
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    await requireStepUp(db, actor);
    const app = await maybeOne<{ id: string; full_name: string; email: string }>(
      db,
      "select id, full_name, email from membership_applications where id = $1 and status = 'bekliyor' for update",
      [applicationId],
    );
    if (!app) throw new KafError("bulunamadi", "Bekleyen başvuru bulunamadı.");
    await db.query(
      "update membership_applications set status = 'onaylandi', decided_by = $2, decided_at = $3 where id = $1",
      [app.id, actor.userId, now()],
    );
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "basvuru_onaylandi",
      entityType: "membership_application",
      entityId: app.id,
      oldValue: { status: "bekliyor" },
      newValue: { status: "onaylandi" },
    });
    return insertInvitation(db, actor, { email: app.email, fullName: app.full_name, sourceApplicationId: app.id });
  });
}

export async function rejectApplication(actor: Actor, applicationId: string, reason: string) {
  const why = z.string().trim().min(3, "Ret gerekçesi yazın.").max(500).parse(reason);
  return withTx(async (db) => {
    await requireCapability(db, actor, "uye_yonetimi");
    const r = await maybeOne<{ id: string }>(
      db,
      `update membership_applications set status = 'reddedildi', decided_by = $2, decided_at = $3, decision_reason = $4
        where id = $1 and status = 'bekliyor' returning id`,
      [applicationId, actor.userId, now(), why],
    );
    if (!r) throw new KafError("bulunamadi", "Bekleyen başvuru bulunamadı.");
    await audit(db, {
      actorUserId: actor.userId,
      actorIp: actor.ip,
      action: "basvuru_reddedildi",
      entityType: "membership_application",
      entityId: r.id,
      oldValue: { status: "bekliyor" },
      newValue: { status: "reddedildi" },
      reason: why,
    });
  });
}
