import pg from "pg";
import { withDb, one, many } from "../../src/lib/server/db";
import { grantPermission } from "../../src/lib/server/members/admin";
import { createCustodyAccount } from "../../src/lib/server/finance/accounts";
import { confirmDeposit, createDepositNotice, setMinContribution } from "../../src/lib/server/finance/deposits";
import { decidePrice, enterValuationPrice } from "../../src/lib/server/finance/prices";
import { approveTrade, createTrade } from "../../src/lib/server/finance/trades";
import { addDays, isWeekend, todayIstanbul } from "../../src/lib/server/finance/dates";
import { memberPositions, valuate } from "../../src/lib/server/finance/nav";
import { D, type Dec } from "../../src/lib/server/finance/money";
import type { Actor } from "../../src/lib/server/actor";
import { createMainAdmin, inviteMember, login, makeDeputy, stepUpNow, type TestUser } from "./fixtures";

export const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5d10000000049454e44ae426082", "hex");
export const evidence = (name = "belge.png") => ({ data: PNG, originalName: name });

export interface Person {
  user: TestUser;
  actor: Actor;
}

export interface Fund {
  admin: Person;
  deputy: Person;
  members: Person[];
  tryAccount: string;
  goldAccount: string;
  usdAccount: string;
}

/**
 * Senaryolar büyük tutarlar kullanır: kuruluş limitlerini (ödeme 5.000, alım-satım 10.000, gider 1.000 TL) testte
 * sahip rolüyle anında geçerli yüksek bir limitle değiştirir. Uygulama rolü bunu yapamaz (veritabanı reddeder).
 */
export async function raiseLimitsForTests(amount = "1000000000000"): Promise<void> {
  const c = new pg.Client({ connectionString: process.env.TEST_OWNER_DATABASE_URL });
  await c.connect();
  try {
    for (const t of ["odeme", "gider", "alim_satim"]) {
      await c.query(
        "insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values ($1, $2, '2026-01-02 00:00:00+03', 'Test senaryoları', null, '2026-01-02 00:00:00+03')",
        [t, amount],
      );
    }
  } finally {
    await c.end();
  }
}

/** Bugünden geriye doğru, en az 2 gün önce biten n adet hafta içi günü (artan sırada). */
export function pastWeekdays(n: number, startBack = 60): string[] {
  const out: string[] = [];
  let d = addDays(todayIstanbul(), -startBack);
  while (out.length < n) {
    if (!isWeekend(d)) out.push(d);
    d = addDays(d, 1);
  }
  if (out[out.length - 1]! >= addDays(todayIstanbul(), -1)) throw new Error("Test günleri geçmişte değil");
  return out;
}

export async function stepUp(p: Person): Promise<Actor> {
  return stepUpNow(p.actor, p.user.secret);
}

/**
 * Test fonu. Katkı alt sınırı varsayılan olarak 0,01 TL'ye çekilir (senaryolar küçük tutarlar da kullanır);
 * gerçek başlangıç sınırı (5.000 TL) ayrı testte denenir. null verilirse sınıra dokunulmaz.
 */
export async function setupFund(memberNames: string[] = ["A Kuzen", "B Kuzen", "C Kuzen"], minContribution: string | null = "0,01", raiseLimits = true): Promise<Fund> {
  if (raiseLimits) await raiseLimitsForTests();
  const adminUser = await createMainAdmin();
  const admin = { user: adminUser, actor: (await login(adminUser)).actor };
  const deputyUser = await inviteMember(admin.actor, adminUser.secret, "Yardımcı Yönetici");
  await makeDeputy(admin.actor, adminUser.secret, deputyUser.memberId);
  for (const permission of ["odeme_kontrolu", "islem_dogrulama", "manuel_fiyat_girisi"]) {
    await stepUp(admin);
    await grantPermission(admin.actor, deputyUser.memberId, { permission, validUntil: null, reason: "Test için görev yetkisi" });
  }
  const deputy = { user: deputyUser, actor: (await login(deputyUser)).actor };
  const members: Person[] = [];
  for (const name of memberNames) {
    const u = await inviteMember(admin.actor, adminUser.secret, name);
    members.push({ user: u, actor: (await login(u)).actor });
  }
  await stepUp(admin);
  const tryAccount = await createCustodyAccount(admin.actor, { name: "Fon TL hesabı", institutionName: "Deneme Bankası", assetType: "TRY" });
  await stepUp(admin);
  const goldAccount = await createCustodyAccount(admin.actor, { name: "Fon altın hesabı", institutionName: "Deneme Bankası", assetType: "XAU_BANKA" });
  await stepUp(admin);
  const usdAccount = await createCustodyAccount(admin.actor, { name: "Fon dolar hesabı", institutionName: "Deneme Bankası", assetType: "USD" });
  if (minContribution) {
    await stepUp(admin);
    await setMinContribution(admin.actor, minContribution, "Test senaryoları küçük tutarlar kullanır");
  }
  return { admin, deputy, members, tryAccount, goldAccount, usdAccount };
}

/** Üye bildirir, onay yetkilisi (üye kendisi değilse yönetici, aksi hâlde yardımcı) onaylar. */
export async function deposit(fund: Fund, member: Person, amount: string, date: string) {
  const n = await createDepositNotice(member.actor, { custodyAccountId: fund.tryAccount, amount, date, receipt: evidence("dekont.png") });
  const confirmer = member.actor.userId === fund.admin.actor.userId ? fund.deputy : fund.admin;
  await stepUp(confirmer);
  const r = await confirmDeposit(confirmer.actor, n.id, { valueDate: date, actualAmount: amount });
  return { ...r, noticeId: n.id, reference: n.referenceCode };
}

/** Yönetici girer, yardımcı onaylar. */
export async function approvedPrice(fund: Fund, assetType: string, date: string, value: string, time = "17:30") {
  const id = await enterValuationPrice(fund.admin.actor, { assetType, value, validAt: `${date}T${time}`, reason: "Banka alış ekranı", evidence: evidence("ekran.png") });
  await decidePrice(fund.deputy.actor, id, "onay");
  return id;
}

/** Yönetici girer, yardımcı onaylar (çift onay). */
export async function trade(fund: Fund, side: "alim" | "satim", account: string, quantity: string, gross: string, date: string, fee = "0") {
  await stepUp(fund.admin);
  const id = await createTrade(fund.admin.actor, {
    side, assetAccountId: account, cashAccountId: fund.tryAccount, quantity, grossAmount: gross, feeAmount: fee, valueDate: date, evidence: evidence("islem.png"),
  });
  await stepUp(fund.deputy);
  await approveTrade(fund.deputy.actor, id);
  return id;
}

export async function positions(date: string, mode: "once" | "sonra" = "sonra") {
  return withDb(async (db) => {
    const v = await valuate(db, date, mode);
    const p = await memberPositions(db, v, mode);
    return { v, byMember: new Map(p.map((x) => [x.memberId, x])), list: p };
  });
}

export async function memberValueOf(memberId: string, date: string): Promise<Dec> {
  return (await positions(date)).byMember.get(memberId)?.value ?? new D(0);
}

export async function snapshotCount(): Promise<number> {
  return withDb(async (db) => (await one<{ n: number }>(db, "select count(*)::int as n from nav_snapshots")).n);
}

export async function unitsOf(memberId: string): Promise<Dec> {
  return withDb(async (db) => new D((await one<{ u: string }>(db, "select coalesce(sum(units_delta),0)::text as u from unit_transactions where member_id = $1", [memberId])).u));
}

export async function ledgerTotals() {
  return withDb((db) => many<{ code: string; q: string; tl: string }>(
    db,
    "select a.code, coalesce(sum(l.quantity),0)::text as q, coalesce(sum(l.tl_amount),0)::text as tl from ledger_accounts a left join journal_lines l on l.account_id = a.id group by a.code order by a.code",
  ));
}
