import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, maybeOne, one, withDb } from "../src/lib/server/db";
import { advanceClockForTests, now, resetClockForTests } from "../src/lib/server/clock";
import { cancelProposal, castVote, createProposal, decide, listProposals, proposalVotes } from "../src/lib/server/governance/proposals";
import { createCorrection, listCorrections } from "../src/lib/server/governance/corrections";
import { consentKeys, createDelegation, endDelegation, requestConsent } from "../src/lib/server/governance/delegation";
import { VOTE_DAYS } from "../src/lib/server/governance/settings";
import { hasCapability, loadAuthority } from "../src/lib/server/authz/roles";
import { assignRole } from "../src/lib/server/members/admin";
import { createExpense, decideExpense } from "../src/lib/server/finance/expenses";
import { setLimit } from "../src/lib/server/finance/limits";
import { approveWithdrawal, requestWithdrawal } from "../src/lib/server/finance/withdrawals";
import { processPending } from "../src/lib/server/finance/pending";
import { todayIstanbul } from "../src/lib/server/finance/dates";
import { D } from "../src/lib/server/finance/money";
import { freshDatabase, inviteMember, login } from "./support/fixtures";
import { deposit, ledgerTotals, pastWeekdays, positions, setupFund, stepUp, unitsOf, type Fund, type Person } from "./support/finance";

let fund: Fund;
let A: Person, B: Person, C: Person, D2: Person;
let everyone: Person[];
const d = pastWeekdays(2, 10);
const DAY = 24 * 3600_000;

async function relogin() {
  for (const p of everyone) {
    const st = await withDb((db) => one<{ status: string }>(db, "select status from members where id = $1", [p.user.memberId]));
    if (st.status !== "ayrildi") p.actor = (await login(p.user)).actor;
  }
}

async function vote(p: Person, id: string, choice: "evet" | "hayir") {
  await stepUp(p);
  return castVote(p.actor, id, choice);
}

async function propose(p: Person, title: string, kind = "diger", extra: { newAdminMemberId?: string } = {}) {
  await stepUp(p);
  return createProposal(p.actor, { kind, title, body: `${title} açıklaması`, ...extra });
}

async function status(id: string) {
  return withDb((db) => one<{ status: string; yes_count: number | null; no_count: number | null; voter_count: number | null; applied_at: Date | null }>(
    db, "select status, yes_count, no_count, voter_count, applied_at from proposals where id = $1", [id],
  ));
}

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen", "C Kuzen", "D Kuzen"]);
  [A, B, C, D2] = fund.members as [Person, Person, Person, Person];
  everyone = [fund.admin, fund.deputy, A, B, C, D2];
  await deposit(fund, A, "60000", d[0]!);
  await deposit(fund, B, "40000", d[0]!);
  await deposit(fund, C, "20000", d[0]!);
  await deposit(fund, D2, "10000", d[0]!);
  await deposit(fund, fund.admin, "10000", d[0]!);
  await stepUp(fund.admin);
  await processPending(fund.admin.actor);
});
afterAll(async () => {
  resetClockForTests();
  await closePool();
});

describe("Oylama kuralı (saf fonksiyon)", () => {
  it("2/3: herkes oy vermeden sonuç çıkmaz; tam katılımda en az 2/3 evet kabul", () => {
    expect(decide("iki_ucte_bir", { voters: 6, voted: 5, yes: 5, no: 0 }, false)).toBeNull();
    expect(decide("iki_ucte_bir", { voters: 6, voted: 6, yes: 4, no: 2 }, false)).toBe("kabul");
    expect(decide("iki_ucte_bir", { voters: 6, voted: 6, yes: 3, no: 3 }, false)).toBe("red");
    expect(decide("iki_ucte_bir", { voters: 5, voted: 5, yes: 3, no: 2 }, false)).toBe("red"); // 3/5 < 2/3
    expect(decide("iki_ucte_bir", { voters: 6, voted: 5, yes: 5, no: 0 }, true)).toBe("sonucsuz");
    expect(decide("salt_cogunluk", { voters: 6, voted: 4, yes: 4, no: 0 }, false)).toBe("kabul");
    expect(decide("salt_cogunluk", { voters: 6, voted: 3, yes: 3, no: 0 }, false)).toBeNull(); // yarısı yetmez
    expect(decide("salt_cogunluk", { voters: 6, voted: 3, yes: 0, no: 3 }, false)).toBe("red");
  });
});

describe("Senaryo 16: üye oylaması", () => {
  it("bir üye bir oy; herkes oy verir ve 2/3 evet çıkarsa kabul; oy, oy veren ve zamanıyla saklanır", async () => {
    await stepUp(A);
    await expect(createProposal(A.actor, { kind: "diger", title: "Yetkisiz teklif", body: "deneme" })).rejects.toThrow(/ana yönetici/);
    const id = await propose(fund.admin, "Aylık rapor biçimi değişsin");
    const p0 = await status(id);
    expect(p0.status).toBe("acik");
    // A'nın birimi D'nin 6 katı; oy ağırlığı yine de birdir.
    expect((await unitsOf(A.user.memberId)).gt((await unitsOf(D2.user.memberId)).times(5))).toBe(true);
    for (const p of [A, B, C, D2, fund.deputy]) expect(await vote(p, id, p === C ? "hayir" : "evet")).toBe("acik");
    // Oylama açıkken kimin oy verdiği görünür, ne oy verdiği görünmez.
    const open = await proposalVotes(B.actor, id);
    expect(open.filter((v) => v.voted_at).length).toBe(5);
    expect(open.every((v) => v.choice === null)).toBe(true);
    await expect(vote(A, id, "hayir")).rejects.toThrow(/oy değiştirilemez/);
    expect(await vote(fund.admin, id, "evet")).toBe("kabul"); // 5 evet / 6 ≥ 2/3
    const p = await status(id);
    expect([p.yes_count, p.no_count, p.voter_count]).toEqual([5, 1, 6]);
    const closed = await proposalVotes(B.actor, id);
    expect(closed.find((v) => v.member_name === "C Kuzen")!.choice).toBe("hayir");
    expect(closed.every((v) => v.voted_at instanceof Date)).toBe(true);
  });

  it("2/3'ün altında kalırsa red; geri çekme yalnızca oy kullanılmadan", async () => {
    const id = await propose(fund.admin, "Kâr dağıtımı yapılsın", "dagitim");
    for (const p of [A, B, C]) await vote(p, id, "evet");
    await vote(D2, id, "hayir");
    await vote(fund.deputy, id, "hayir");
    await stepUp(fund.admin);
    await expect(cancelProposal(fund.admin.actor, id, "vazgeçtim")).rejects.toThrow(/geri çekilemez/);
    expect(await vote(fund.admin, id, "hayir")).toBe("red"); // 3 evet / 6 < 2/3
    const id2 = await propose(fund.admin, "Geri çekilecek teklif");
    await stepUp(fund.admin);
    await cancelProposal(fund.admin.actor, id2, "Yanlış açıldı");
    expect((await status(id2)).status).toBe("iptal");
  });

  it("süre dolunca herkes oy vermediyse sonuçsuz kapanır; hatırlatma oy vermeyenlere gider", async () => {
    const id = await propose(fund.admin, "Fon kapanış tarihi belirlensin", "kapanis");
    for (const p of [A, B, C, D2, fund.admin]) await vote(p, id, "evet");
    advanceClockForTests(3 * DAY + 60_000);
    await relogin();
    await listProposals(A.actor);
    const rem = await withDb((db) => db.query<{ recipients: number }>("select recipients from proposal_reminders where proposal_id = $1", [id]));
    expect(rem.rows.map((r) => r.recipients)).toEqual([1]);
    const notes = await withDb((db) => one<{ n: number }>(db, "select count(*)::int as n from notifications where user_id = $1 and title like 'Hatırlatma:%'", [fund.deputy.user.userId]));
    expect(notes.n).toBe(1);
    advanceClockForTests((VOTE_DAYS - 3) * DAY);
    await relogin();
    await listProposals(A.actor);
    expect((await status(id)).status).toBe("sonucsuz");
    await expect(vote(fund.deputy, id, "evet")).rejects.toThrow(/açık değil/);
  });

  it("teklif açıldıktan sonra katılan üye o oylamada oy kullanmaz; ayrılığı onaylanan üye listeden çıkar", async () => {
    const id = await propose(fund.admin, "Banka değiştirilsin");
    const late = await inviteMember(fund.admin.actor, fund.admin.user.secret, "Geç Kuzen");
    const lateP = { user: late, actor: (await login(late)).actor };
    await expect(vote(lateP, id, "evet")).rejects.toThrow(/oy listesinde değilsiniz/);
    everyone.push(lateP); // sonraki oylamalarda oy hakkı var
    for (const p of [A, B, C, fund.admin, fund.deputy]) await vote(p, id, "evet");
    // D ayrılmak istiyor; tam çekim onaylanınca oy listesinden çıkar ve oylama kalan 5 oyla sonuçlanır.
    await stepUp(D2);
    const w = await requestWithdrawal(D2.actor, { kind: "tam" });
    await stepUp(fund.admin);
    await approveWithdrawal(fund.admin.actor, w);
    const s = await status(id);
    expect(s.status).toBe("kabul");
    expect(s.voter_count).toBe(5);
    const removed = await withDb((db) => one<{ removed_reason: string }>(db, "select removed_reason from proposal_voters where proposal_id = $1 and member_id = $2", [id, D2.user.memberId]));
    expect(removed.removed_reason).toMatch(/Tam çekim/);
  });

  it("veritabanı: kural sağlanmadan kabul yazılamaz, oy değiştirilemez, başkası adına oy verilemez", async () => {
    const id = await propose(fund.admin, "Veritabanı denemesi");
    await expect(withDb((db) => db.query("update proposals set status = 'kabul', closed_at = now() where id = $1", [id]))).rejects.toThrow(/oylama kuralı/);
    await expect(withDb((db) => db.query("insert into votes (proposal_id, member_id, user_id, choice, voted_at) values ($1, $2, $3, 'evet', $4)", [id, A.user.memberId, B.user.userId, now()])))
      .rejects.toThrow(/kendi hesabıyla/);
    await vote(A, id, "evet");
    await expect(withDb((db) => db.query("update votes set choice = 'hayir' where proposal_id = $1", [id]))).rejects.toThrow();
    await expect(withDb((db) => db.query("delete from votes where proposal_id = $1", [id]))).rejects.toThrow();
  });
});

describe("Ana yönetici değişikliği", () => {
  it("rol ekranından yapılamaz, veritabanı oylamasız atamayı reddeder; 2/3 kabul edilince otomatik uygulanır", async () => {
    await expect(withDb((db) => db.query(
      "insert into member_roles (member_id, role, valid_from, reason) values ($1, 'ana_yonetici', now(), 'deneme')", [B.user.memberId],
    ))).rejects.toThrow(/ana yönetici değişikliği yalnızca/);
    // Ana yöneticiyi her aktif üye teklif edebilir.
    const id = await propose(A, "B ana yönetici olsun", "yonetici_degisikligi", { newAdminMemberId: B.user.memberId });
    await expect(propose(C, "C ana yönetici olsun", "yonetici_degisikligi", { newAdminMemberId: C.user.memberId })).rejects.toThrow(/Açık bir ana yönetici/);
    const voters = await withDb((db) => db.query<{ member_id: string }>("select member_id from proposal_voters where proposal_id = $1 and removed_at is null", [id]));
    for (const p of everyone.filter((x) => voters.rows.some((v) => v.member_id === x.user.memberId))) await vote(p, id, "evet");
    expect((await status(id)).status).toBe("kabul");
    const roles = await withDb((db) => db.query<{ member_id: string; role: string }>("select member_id, role::text from member_roles where valid_to is null and member_id = any($1)", [[B.user.memberId, fund.admin.user.memberId]]));
    expect(new Map(roles.rows.map((r) => [r.member_id, r.role]))).toEqual(new Map([[B.user.memberId, "ana_yonetici"], [fund.admin.user.memberId, "uye"]]));
    expect((await status(id)).applied_at).not.toBeNull();
    // Eski yönetici artık fon yönetemez; yenisi yönetir. Sonra yönetimi geri devretmek için yine oylama gerekir.
    expect(hasCapability(await withDb((db) => loadAuthority(db, fund.admin.user.memberId)), "fon_yonetimi")).toBe(false);
    expect(hasCapability(await withDb((db) => loadAuthority(db, B.user.memberId)), "fon_yonetimi")).toBe(true);
    const back = await propose(B, "Yönetim eski yöneticiye dönsün", "yonetici_degisikligi", { newAdminMemberId: fund.admin.user.memberId });
    const v2 = await withDb((db) => db.query<{ member_id: string }>("select member_id from proposal_voters where proposal_id = $1 and removed_at is null", [back]));
    for (const p of everyone.filter((x) => v2.rows.some((v) => v.member_id === x.user.memberId))) await vote(p, back, "evet");
    expect(hasCapability(await withDb((db) => loadAuthority(db, fund.admin.user.memberId)), "fon_yonetimi")).toBe(true);
  });
});

describe("Geçici devir (Karar 17)", () => {
  it("yalnızca yardımcı yöneticiye; devralan yönetir, ana yönetici askıda; önemli işlem salt çoğunluk onayı ister; süre bitince geri döner", async () => {
    await stepUp(fund.admin);
    const exp = await createExpense(fund.admin.actor, { date: todayIstanbul(), amount: "100", accountCode: "5101", cashAccountId: fund.tryAccount, description: "EFT masrafı" });
    await stepUp(fund.admin);
    await expect(createDelegation(fund.admin.actor, { delegateMemberId: A.user.memberId, startsAt: now(), endsAt: new Date(now().getTime() + 5 * DAY), reason: "Tatil" }))
      .rejects.toThrow(/yardımcı yöneticiye/);
    await stepUp(fund.deputy);
    await expect(createDelegation(fund.deputy.actor, { delegateMemberId: fund.deputy.user.memberId, startsAt: now(), endsAt: new Date(now().getTime() + DAY), reason: "Kendime" }))
      .rejects.toThrow(/yalnızca ana yönetici/);
    await stepUp(fund.admin);
    const del = await createDelegation(fund.admin.actor, { delegateMemberId: fund.deputy.user.memberId, startsAt: now(), endsAt: new Date(now().getTime() + 5 * DAY), reason: "Yurt dışı seyahati" });
    const dep = await withDb((db) => loadAuthority(db, fund.deputy.user.memberId));
    const adm = await withDb((db) => loadAuthority(db, fund.admin.user.memberId));
    expect(dep!.delegate && hasCapability(dep, "fon_yonetimi") && hasCapability(dep, "rol_yetki_atama")).toBe(true);
    expect(adm!.suspended && !hasCapability(adm, "fon_yonetimi")).toBe(true);

    // Devralanın rol değişikliği üye onayı ister.
    await stepUp(fund.deputy);
    await expect(assignRole(fund.deputy.actor, C.user.memberId, "yardimci_yonetici", "Gider girişi için")).rejects.toThrow(/salt çoğunluk/);
    await stepUp(fund.deputy);
    await requestConsent(fund.deputy.actor, consentKeys.role(C.user.memberId, "yardimci_yonetici"), "C yardımcı yönetici olsun", "Gider girişleri için");
    const consent = await withDb((db) => one<{ id: string; rule: string }>(db, "select id, rule from proposals where kind = 'devir_onayi' and status = 'acik'"));
    expect(consent.rule).toBe("salt_cogunluk");
    const voters = await withDb((db) => db.query<{ member_id: string }>("select member_id from proposal_voters where proposal_id = $1", [consent.id]));
    const n = voters.rows.length;
    const yes = everyone.filter((x) => voters.rows.some((v) => v.member_id === x.user.memberId)).slice(0, Math.floor(n / 2) + 1);
    for (const p of yes) await vote(p, consent.id, "evet");
    expect((await status(consent.id)).status).toBe("kabul");
    await stepUp(fund.deputy);
    await assignRole(fund.deputy.actor, C.user.memberId, "yardimci_yonetici", "Gider girişi için");
    expect((await status(consent.id)).applied_at).not.toBeNull(); // tek kullanımlık
    // Aynı onay ikinci bir işlemde kullanılamaz; veritabanı da onaysız limit değişikliğini reddeder.
    await stepUp(fund.deputy);
    await expect(setLimit(fund.deputy.actor, "gider", "2000", "Artırım")).rejects.toThrow(/salt çoğunluk/);
    await expect(withDb((db) => db.query(
      "insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values ('gider', 2000, $1, 'deneme', $2, $3)",
      [new Date(now().getTime() + 2 * DAY), fund.deputy.user.userId, now()],
    ))).rejects.toThrow(/salt çoğunluk/);
    // Çift onaylı işlemin onayı da üye onayı ister (ana yöneticinin devirden önce girdiği gider).
    await stepUp(fund.deputy);
    await expect(decideExpense(fund.deputy.actor, exp, "onay")).rejects.toThrow(/salt çoğunluk/);
    await expect(withDb((db) => db.query(
      "insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision, decided_at) values ('expense', $1, $2, $3, 'onay', $4)",
      [exp, fund.admin.user.userId, fund.deputy.user.userId, now()],
    ))).rejects.toThrow(/salt çoğunluk/);
    // Ana yönetici döner ve devri bitirir: yetkiler geri gelir.
    await stepUp(fund.admin);
    await endDelegation(fund.admin.actor, del, "Döndüm");
    expect(hasCapability(await withDb((db) => loadAuthority(db, fund.admin.user.memberId)), "fon_yonetimi")).toBe(true);
    expect(hasCapability(await withDb((db) => loadAuthority(db, fund.deputy.user.memberId)), "fon_yonetimi")).toBe(false);
  });

  it("süre bitince devir kendiliğinden sona erer", async () => {
    await stepUp(fund.admin);
    await createDelegation(fund.admin.actor, { delegateMemberId: fund.deputy.user.memberId, startsAt: now(), endsAt: new Date(now().getTime() + DAY), reason: "Kısa izin" });
    expect((await withDb((db) => loadAuthority(db, fund.deputy.user.memberId)))!.delegate).toBe(true);
    advanceClockForTests(DAY + 60_000);
    await relogin();
    const dep = await withDb((db) => loadAuthority(db, fund.deputy.user.memberId));
    expect(dep!.delegate).toBe(false);
    expect(hasCapability(await withDb((db) => loadAuthority(db, fund.admin.user.memberId)), "fon_yonetimi")).toBe(true);
  });
});

describe("Senaryo 17: tarihsel düzeltme talebi", () => {
  it("geçmiş NAV ve birimler değişmez; düzeltme oylamayla kabul edilince onay gününe yazılır", async () => {
    const day0 = d[0]!;
    const before = await positions(day0, "sonra");
    const todayBefore = (await positions(todayIstanbul(), "sonra")).v.nav;
    const snapBefore = await withDb((db) => one<{ nav: string }>(db, "select nav::text from nav_snapshots where nav_date = $1", [day0]));
    await stepUp(fund.admin);
    await expect(createCorrection(fund.admin.actor, {
      refersToDate: day0, title: "Dengesiz", reason: "Dengesiz düzeltme denemesi",
      lines: [{ accountCode: "5101", tl: "50" }, { accountCode: (await tryLedgerCode()), tl: "-40" }], units: [],
    })).rejects.toThrow(/dengede değil/);
    await stepUp(fund.admin);
    const cid = await createCorrection(fund.admin.actor, {
      refersToDate: day0, title: "Unutulan EFT masrafı", reason: "Banka ekstresinde görülen ama deftere yazılmamış 50 TL EFT masrafı",
      lines: [{ accountCode: "5101", tl: "50" }, { accountCode: await tryLedgerCode(), tl: "-50" }], units: [],
    });
    const c = (await listCorrections(A.actor)).find((x) => x.id === cid)!;
    expect(c.status).toBe("oylamada");
    const voters = await withDb((db) => db.query<{ member_id: string }>("select member_id from proposal_voters where proposal_id = $1 and removed_at is null", [c.proposal_id]));
    for (const p of everyone.filter((x) => voters.rows.some((v) => v.member_id === x.user.memberId))) await vote(p, c.proposal_id!, "evet");
    const after = (await listCorrections(A.actor)).find((x) => x.id === cid)!;
    expect(after.status).toBe("uygulandi");
    const entry = await withDb((db) => one<{ value_date: string; kind: string }>(db, "select value_date, kind from journal_entries where source_type = 'correction' and source_id = $1", [cid]));
    expect(entry).toEqual({ value_date: todayIstanbul(), kind: "duzeltme" });
    // Geçmiş gün değişmedi.
    const snapAfter = await withDb((db) => one<{ nav: string }>(db, "select nav::text from nav_snapshots where nav_date = $1", [day0]));
    expect(snapAfter.nav).toBe(snapBefore.nav);
    expect((await positions(day0, "sonra")).v.nav.toFixed()).toBe(before.v.nav.toFixed());
    // Etki onay gününden itibaren: bugünün NAV'ı (resmi hesap dahil) 50 TL düştü.
    expect((await positions(todayIstanbul(), "sonra")).v.nav.toFixed()).toBe(todayBefore.minus(50).toFixed());
    expect((await positions(todayIstanbul(), "once")).v.nav.toFixed()).toBe(todayBefore.minus(50).toFixed());
    expect(new D((await ledgerTotals()).find((r) => r.code === "5101")!.tl).eq(50)).toBe(true);
  });

  it("reddedilen düzeltme deftere yazılmaz; oylama dışı uygulama veritabanında reddedilir", async () => {
    await stepUp(fund.admin);
    const cid = await createCorrection(fund.admin.actor, {
      refersToDate: d[0]!, title: "Birim düzeltmesi", reason: "A'ya fazla birim verildiği iddiası; incelenecek",
      lines: [], units: [{ memberId: A.user.memberId, units: "-1" }],
    });
    await expect(withDb((db) => db.query("update correction_requests set status = 'uygulandi', applied_at = now() where id = $1", [cid]))).rejects.toThrow(/kabul edilmiş üye oylamasıyla/);
    await expect(withDb((db) => db.query(
      "insert into unit_transactions (member_id, effective_date, units_delta, kind, correction_id) values ($1, current_date, -1, 'duzeltme', $2)", [A.user.memberId, cid],
    ))).rejects.toThrow(/kabul edilmiş düzeltmeden/);
    const c = (await listCorrections(A.actor)).find((x) => x.id === cid)!;
    const unitsBefore = await unitsOf(A.user.memberId);
    await vote(A, c.proposal_id!, "hayir");
    const voters = await withDb((db) => db.query<{ member_id: string }>("select member_id from proposal_voters where proposal_id = $1 and removed_at is null", [c.proposal_id]));
    for (const p of everyone.filter((x) => x !== A && voters.rows.some((v) => v.member_id === x.user.memberId)).slice(0, 2)) await vote(p, c.proposal_id!, "hayir");
    // Herkes oy vermeden 2/3 kuralı sonuç vermez; kalanlar da oy verince red.
    for (const p of everyone.filter((x) => voters.rows.some((v) => v.member_id === x.user.memberId))) {
      if ((await status(c.proposal_id!)).status !== "acik") break;
      const voted = await withDb((db) => maybeOne(db, "select 1 from votes where proposal_id = $1 and member_id = $2", [c.proposal_id, p.user.memberId]));
      if (!voted) await vote(p, c.proposal_id!, "evet");
    }
    expect((await status(c.proposal_id!)).status).toBe("red");
    expect((await listCorrections(A.actor)).find((x) => x.id === cid)!.status).toBe("reddedildi");
    expect((await unitsOf(A.user.memberId)).eq(unitsBefore)).toBe(true);
  });
});

async function tryLedgerCode(): Promise<string> {
  return withDb(async (db) => (await one<{ code: string }>(db, "select code from ledger_accounts where custody_account_id = $1", [fund.tryAccount])).code);
}
