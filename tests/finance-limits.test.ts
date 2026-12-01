import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, withDb } from "../src/lib/server/db";
import { confirmDeposit, contributionLimitHistory, createDepositNotice, currentMinContribution, setMinContribution } from "../src/lib/server/finance/deposits";
import { freshDatabase } from "./support/fixtures";
import { pastWeekdays, setupFund, stepUp, type Fund } from "./support/finance";

let fund: Fund;
const [day] = pastWeekdays(1, 5);

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen"], null);
});
afterAll(closePool);

describe("katkı alt sınırı (kullanıcı kararı: her katkı en az 5.000 TL, ana yönetici değiştirebilir)", () => {
  it("başlangıç sınırı 5.000 TL; altındaki bildirim reddedilir", async () => {
    expect((await currentMinContribution()).toFixed()).toBe("5000");
    const a = fund.members[0]!;
    await expect(createDepositNotice(a.actor, { custodyAccountId: fund.tryAccount, amount: "4999,99", date: day! })).rejects.toThrow(/en az 5\.000,00 TL/);
    await expect(createDepositNotice(a.actor, { custodyAccountId: fund.tryAccount, amount: "5000", date: day! })).resolves.toBeTruthy();
  });

  it("bankaya sınırın altında para geçmişse birime çevrilemez", async () => {
    const b = fund.members[1]!;
    const n = await createDepositNotice(b.actor, { custodyAccountId: fund.tryAccount, amount: "6000", date: day! });
    await stepUp(fund.admin);
    await expect(confirmDeposit(fund.admin.actor, n.id, { valueDate: day!, actualAmount: "4000" })).rejects.toThrow(/alt sınırın altında/);
    const r = await confirmDeposit(fund.admin.actor, n.id, { valueDate: day!, actualAmount: "6000" });
    expect(r.status).toBe("birime_donustu");
  });

  it("yalnızca ana yönetici değiştirir; değişiklik gerekçesiyle denetime yazılır ve eski kayıt korunur", async () => {
    await expect(setMinContribution(fund.deputy.actor, "1000", "Deneme")).rejects.toThrow();
    await expect(setMinContribution(fund.members[0]!.actor, "1000", "Deneme")).rejects.toThrow();
    const pending = await createDepositNotice(fund.members[0]!.actor, { custodyAccountId: fund.tryAccount, amount: "5000", date: day! });
    await stepUp(fund.admin);
    await setMinContribution(fund.admin.actor, "7500", "Aile toplantısı kararı");
    expect((await currentMinContribution()).toFixed()).toBe("7500");
    await expect(createDepositNotice(fund.members[0]!.actor, { custodyAccountId: fund.tryAccount, amount: "5000", date: day! })).rejects.toThrow(/7\.500,00/);
    // Değişiklikten önce oluşturulan bildirim, kendi anındaki sınıra (5.000) tabidir.
    await stepUp(fund.deputy);
    const r = await confirmDeposit(fund.deputy.actor, pending.id, { valueDate: day!, actualAmount: "5000" });
    expect(r.status).toBe("birime_donustu");
    const history = await contributionLimitHistory(fund.admin.actor);
    expect(history.map((h) => h.min_amount)).toEqual(["7500.00000000", "5000.00000000"]);
    const audit = await withDb((db) => db.query("select old_value, new_value, reason from audit_log where action = 'katki_alt_siniri_degisti'"));
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].reason).toBe("Aile toplantısı kararı");
    await expect(withDb((db) => db.query("update contribution_limits set min_amount = 1"))).rejects.toThrow(/KAF|permission/);
    await expect(withDb((db) => db.query("delete from contribution_limits"))).rejects.toThrow(/KAF|permission/);
  });
});
