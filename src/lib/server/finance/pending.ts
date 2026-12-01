import { hasCapability, loadAuthority } from "../authz/roles";
import { many, withTx } from "../db";
import { YetkiHatasi } from "../errors";
import type { Actor } from "../actor";
import { unitizeDeposit } from "./deposits";
import { unitizeSettlement } from "./investments";
import { lockFinance } from "./ledger";
import { redeemWithdrawal } from "./withdrawals";

/**
 * Bekleyen birim işlemlerini tarih sırasıyla yapar: onaylanmış katkıların birime dönüşmesi ve
 * onaylanmış çekimlerin itfası. Tarih sırası önemlidir: bir günün NAV'ı kesinleşince ondan önceki
 * bir güne NAV dondurulamaz.
 */
export async function processPending(actor: Actor): Promise<{ units: number; redeemed: number; waiting: { label: string; reason: string }[] }> {
  return withTx(async (db) => {
    const a = await loadAuthority(db, actor.memberId);
    if (!hasCapability(a, "odeme_kontrolu") && !hasCapability(a, "fon_yonetimi")) throw new YetkiHatasi();
    await lockFinance(db);
    const items = await many<{ kind: "katki" | "itfa" | "yatirim_payi"; id: string; label: string; d: string }>(
      db,
      `select 'katki' as kind, d.id, d.reference_code as label, c.value_date as d, c.decided_at as t
         from deposit_notices d join deposit_confirmations c on c.deposit_notice_id = d.id where d.status = 'onaylandi'
       union all
       select 'itfa', w.id, 'Çekim ' || u.full_name, w.nav_date, w.approved_at
         from withdrawal_requests w join members m on m.id = w.member_id join users u on u.id = m.user_id where w.status = 'onaylandi'
       union all
       select 'yatirim_payi', s.id, 'Yatırım payı ' || u.full_name, s.value_date, s.created_at
         from investment_settlements s join members m on m.id = s.member_id join users u on u.id = m.user_id where s.status = 'bekliyor'
       order by d, t`,
    );
    let units = 0;
    let redeemed = 0;
    const waiting: { label: string; reason: string }[] = [];
    for (const it of items) {
      if (it.kind === "yatirim_payi") {
        const r = await unitizeSettlement(db, it.id, actor.userId);
        if (r.status === "birime_donustu") units += 1;
        else waiting.push({ label: it.label, reason: r.reason });
      } else if (it.kind === "katki") {
        const r = await unitizeDeposit(db, it.id, actor.userId);
        if (r.status === "birime_donustu") units += 1;
        else waiting.push({ label: it.label, reason: r.reason });
      } else {
        const r = await redeemWithdrawal(db, it.id, actor.userId);
        if (r.status === "itfa_edildi") redeemed += 1;
        else waiting.push({ label: it.label, reason: r.reason });
      }
    }
    return { units, redeemed, waiting };
  });
}
