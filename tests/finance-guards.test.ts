import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, one, withDb, withTx } from "../src/lib/server/db";
import { createDepositNotice } from "../src/lib/server/finance/deposits";
import { enterValuationPrice } from "../src/lib/server/finance/prices";
import { createTrade } from "../src/lib/server/finance/trades";
import { postEntry, systemAccountId } from "../src/lib/server/finance/ledger";
import { D } from "../src/lib/server/finance/money";
import { readFileForActor } from "../src/lib/server/finance/queries";
import { freshDatabase } from "./support/fixtures";
import { approvedPrice, deposit, evidence, pastWeekdays, setupFund, stepUp, trade, type Fund } from "./support/finance";

let fund: Fund;
const d = pastWeekdays(4);
const FIN_TABLES = [
  "files", "custody_accounts", "account_holders", "holding_arrangements", "ledger_accounts", "periods", "journal_entries", "journal_lines",
  "approvals", "prices", "nav_snapshots", "nav_snapshot_lines", "unit_transactions", "unit_lots", "deposit_notices", "deposit_confirmations",
  "trades", "market_holidays", "monthly_reports", "report_responders", "report_responses",
];

beforeAll(async () => {
  await freshDatabase();
  fund = await setupFund(["A Kuzen", "B Kuzen"]);
  await deposit(fund, fund.members[0]!, "1000", d[0]!);
  await trade(fund, "alim", fund.goldAccount, "0,1", "400", d[1]!);
  await approvedPrice(fund, "XAU_BANKA", d[2]!, "4100");
  await deposit(fund, fund.members[1]!, "500", d[2]!);
});
afterAll(closePool);

async function asRole(url: string, fn: (c: pg.Client) => Promise<void>) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}
const APP = () => process.env.DATABASE_URL!;
const OWNER = () => process.env.TEST_OWNER_DATABASE_URL!;

describe("finansal kayıtlar veritabanı seviyesinde korunur", () => {
  it("uygulama rolü hiçbir finansal tablodan silemez ve boşaltamaz", async () => {
    await asRole(APP(), async (c) => {
      for (const t of FIN_TABLES) {
        await expect(c.query(`delete from ${t}`), t).rejects.toThrow(/permission denied|silinemez|yasak/);
        await expect(c.query(`truncate ${t} cascade`), t).rejects.toThrow(/permission denied|yasak/);
      }
      await expect(c.query("insert into ledger_accounts (code, name, kind, asset_type) values ('9999', 'x', 'varlik', 'TRY')")).rejects.toThrow(/permission denied/);
      await expect(c.query("insert into asset_types (code, name, unit, input_decimals) values ('BTC','x','x',8)")).rejects.toThrow(/permission denied/);
      // Aşama 5: dönem durumu yalnızca kapanış kurallarıyla değişir (onaylı rapor olmadan kapanmaz, kapalı dönem açılmaz).
      await expect(c.query("update periods set status = 'kapali'")).rejects.toThrow(/geçemez|onayladığı rapor|permission denied/);
      await expect(c.query("update periods set month = month")).rejects.toThrow(/permission denied/);
    });
  });

  it("tablo sahibi bile defter, birim ve NAV kayıtlarını değiştiremez veya silemez", async () => {
    await asRole(OWNER(), async (c) => {
      for (const t of ["journal_entries", "journal_lines", "unit_transactions", "unit_lots", "nav_snapshots", "nav_snapshot_lines", "approvals", "deposit_confirmations", "files", "ledger_accounts"]) {
        await expect(c.query(`delete from ${t}`), t).rejects.toThrow(/KAF/);
        await expect(c.query(`truncate ${t} cascade`), t).rejects.toThrow(/KAF/);
      }
      await expect(c.query("update journal_lines set tl_amount = tl_amount * 2")).rejects.toThrow(/KAF/);
      await expect(c.query("update unit_transactions set units_delta = units_delta + 1")).rejects.toThrow(/KAF/);
      await expect(c.query("update nav_snapshots set nav = nav + 1")).rejects.toThrow(/KAF/);
      await expect(c.query("update deposit_notices set declared_amount = 1")).rejects.toThrow(/KAF/);
      await expect(c.query("update prices set value = value + 1")).rejects.toThrow(/KAF/);
      await expect(c.query("update trades set quantity = 99")).rejects.toThrow(/KAF/);
      await expect(c.query("delete from trades")).rejects.toThrow(/KAF/);
      await expect(c.query("delete from deposit_notices")).rejects.toThrow(/KAF/);
    });
  });

  it("dengesiz defter kaydı işlem sonunda reddedilir; TL hesabında miktar ve tutar ayrışamaz", async () => {
    const cash = await withDb((db) => one<{ id: string }>(db, "select id from ledger_accounts where code = '1001'"));
    const userId = fund.admin.user.userId;
    const insertEntry = `insert into journal_entries (value_date, kind, description, source_type, source_id, period_month, created_by)
                         values ($1, 'alim', 'x', 'test', gen_random_uuid(), date_trunc('month', $1::date)::date, $2) returning id`;
    await expect(
      withTx(async (db) => {
        const e = await one<{ id: string }>(db, insertEntry, [d[3], userId]);
        await db.query("insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount) values ($1, 1, $2, 10, 10)", [e.id, cash.id]);
      }),
    ).rejects.toThrow(/en az iki satır|dengede değil/);
    await expect(
      withTx(async (db) => {
        const e = await one<{ id: string }>(db, insertEntry, [d[3], userId]);
        await db.query("insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount) values ($1, 1, $2, 10, 10)", [e.id, cash.id]);
        await db.query("insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount) values ($1, 2, (select id from ledger_accounts where code='1002'), -0.01, -9)", [e.id]);
      }),
    ).rejects.toThrow(/dengede değil/);
    await expect(
      withTx(async (db) => {
        const e = await one<{ id: string }>(db, insertEntry, [d[3], userId]);
        await db.query("insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount) values ($1, 1, $2, 11, 10)", [e.id, cash.id]);
        await db.query("insert into journal_lines (entry_id, line_no, account_id, quantity, tl_amount) values ($1, 2, (select id from ledger_accounts where code='5001'), -10, -10)", [e.id]);
      }),
    ).rejects.toThrow(/miktar ve TL/);
  });

  it("onaysız fiyat geçerli olamaz, kişi kendi fiyatını veya işlemini veritabanında da onaylayamaz", async () => {
    const priceId = await enterValuationPrice(fund.admin.actor, { assetType: "USD", value: "35", validAt: `${d[3]}T12:00`, reason: "Banka ekranı", evidence: evidence() });
    await expect(withDb((db) => db.query("update prices set status = 'onaylandi' where id = $1", [priceId]))).rejects.toThrow(/ikinci kişi onayı/);
    await expect(
      withDb((db) => db.query("insert into approvals (subject_type, subject_id, subject_created_by, approver_id, decision) values ('price', $1, $2, $2, 'onay')", [priceId, fund.admin.user.userId])),
    ).rejects.toThrow(/kendi işlemini onaylayamaz/);
    await stepUp(fund.admin);
    const tradeId = await createTrade(fund.admin.actor, { side: "alim", assetAccountId: fund.goldAccount, cashAccountId: fund.tryAccount, quantity: "0,01", grossAmount: "41", valueDate: d[3]!, evidence: evidence() });
    await expect(withDb((db) => db.query("update trades set status = 'reddedildi', quantity = 5 where id = $1", [tradeId]))).rejects.toThrow(/KAF/);
  });

  it("para yatırma bildirimi kendi kendine onaylanamaz ve durumu geri alınamaz", async () => {
    const a = fund.members[0]!;
    const n = await createDepositNotice(a.actor, { custodyAccountId: fund.tryAccount, amount: "10", date: d[3]! });
    await expect(
      withDb((db) => db.query("insert into deposit_confirmations (deposit_notice_id, decision, value_date, actual_amount, decided_by) values ($1, 'onay', $2, 10, $3)", [n.id, d[3], a.user.userId])),
    ).rejects.toThrow(/KAF/);
    await expect(withDb((db) => db.query("update deposit_notices set status = 'birime_donustu' where id = $1", [n.id]))).rejects.toThrow(/geçişi/);
    const done = await withDb((db) => one<{ id: string }>(db, "select id from deposit_notices where status = 'birime_donustu' limit 1"));
    await expect(withDb((db) => db.query("update deposit_notices set status = 'bildirildi' where id = $1", [done.id]))).rejects.toThrow(/geçişi/);
  });

  it("dondurulmuş NAV, tarihine geriye dönük defter kaydıyla tutarsız hale getirilemez", async () => {
    const userId = fund.admin.user.userId;
    await expect(
      withTx(async (db) =>
        postEntry(db, {
          valueDate: d[0]!, kind: "alim", description: "geri tarihli", sourceType: "test", sourceId: "00000000-0000-0000-0000-000000000001", createdBy: userId,
          lines: [
            { accountId: await systemAccountId(db, "5001"), quantity: new D(1), tl: new D(1) },
            { accountId: (await one<{ id: string }>(db, "select id from ledger_accounts where code = '1001'")).id, quantity: new D(-1), tl: new D(-1) },
          ],
        }),
      ),
    ).rejects.toThrow(/kesinleşti/);
  });
});

describe("dosya erişimi", () => {
  it("dekontu yükleyen ve yöneticiler açar; başka üye açamaz; fiyat belgesini herkes açar", async () => {
    const [a, b] = fund.members as [Fund["members"][number], Fund["members"][number]];
    const files = await withDb((db) => db.query<{ id: string; purpose: string; uploaded_by: string }>("select id, purpose, uploaded_by from files"));
    const receiptOfA = files.rows.find((f) => f.purpose === "dekont" && f.uploaded_by === a.user.userId)!;
    const priceDoc = files.rows.find((f) => f.purpose === "fiyat_belgesi")!;
    expect((await readFileForActor(a.actor, receiptOfA.id)).data.subarray(0, 4).toString("hex")).toBe("89504e47");
    await expect(readFileForActor(fund.admin.actor, receiptOfA.id)).resolves.toBeTruthy();
    await expect(readFileForActor(fund.deputy.actor, receiptOfA.id)).resolves.toBeTruthy();
    await expect(readFileForActor(b.actor, receiptOfA.id)).rejects.toThrow(/yetkiniz yok/);
    await expect(readFileForActor(b.actor, priceDoc.id)).resolves.toBeTruthy();
    await expect(readFileForActor(b.actor, "00000000-0000-0000-0000-000000000000")).rejects.toThrow(/bulunamadı/);
  });

  it("diskteki dosya şifreli; içerik düz metin olarak okunamaz", async () => {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const { filesDir } = await import("../src/lib/server/config");
    const f = await withDb((db) => one<{ storage_key: string }>(db, "select storage_key from files limit 1"));
    const raw = await readFile(path.join(filesDir(), f.storage_key));
    expect(raw.subarray(0, 4).toString("latin1")).toBe("KAF1");
    expect(raw.includes(Buffer.from("IHDR"))).toBe(false);
  });
});
