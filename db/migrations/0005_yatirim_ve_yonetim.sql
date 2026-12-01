-- Aşama 4: oylama, ana yönetici değişikliği, tarihsel düzeltme, yatırımlar ve alt havuzlar, geçici devir.
-- Kurallar: "KAF Kuralları v1" (Karar 13, 14, 15, 17) ve 2026-12-01 kullanıcı kararları.

-- ---------------------------------------------------------------------------
-- Oylama (her üyeye bir oy; birim sayısından bağımsız)
-- ---------------------------------------------------------------------------

create table proposals (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('yatirim', 'dagitim', 'yonetici_degisikligi', 'kapanis', 'duzeltme', 'devir_onayi', 'diger')),
  title           text not null check (length(btrim(title)) between 3 and 200),
  body            text not null check (length(btrim(body)) between 3 and 5000),
  -- iki_ucte_bir: bütün oy listesi oy kullanır ve en az 2/3 evet. salt_cogunluk: listenin yarısından fazlası evet (devir dönemi onayları).
  rule            text not null check (rule in ('iki_ucte_bir', 'salt_cogunluk')),
  subject_member_id uuid references members(id),
  subject_type    text check (subject_type is null or length(subject_type) <= 40),
  subject_id      uuid,
  opened_by       uuid not null references users(id),
  opened_at       timestamptz not null,
  closes_at       timestamptz not null,
  reminder_days   int not null check (reminder_days between 1 and 30),
  status          text not null default 'acik' check (status in ('acik', 'kabul', 'red', 'sonucsuz', 'iptal')),
  closed_at       timestamptz,
  yes_count       int,
  no_count        int,
  voter_count     int,
  applied_at      timestamptz,
  cancel_reason   text check (cancel_reason is null or length(btrim(cancel_reason)) >= 3),
  check (closes_at > opened_at),
  check ((status = 'acik') = (closed_at is null)),
  check (kind <> 'yonetici_degisikligi' or (subject_member_id is not null and rule = 'iki_ucte_bir')),
  check (kind <> 'devir_onayi' or rule = 'salt_cogunluk'),
  check (kind = 'devir_onayi' or rule = 'iki_ucte_bir'),
  check (status <> 'iptal' or cancel_reason is not null)
);
create index proposals_open on proposals (status, closes_at);
-- Aynı konu için aynı anda tek açık teklif.
create unique index proposals_one_open_subject on proposals (subject_type, subject_id) where status = 'acik' and subject_id is not null;
create unique index proposals_one_open_admin_change on proposals (kind) where status = 'acik' and kind = 'yonetici_degisikligi';
create trigger proposals_update_only before update or delete on proposals
  for each row execute function kaf_update_only('status', 'closed_at', 'yes_count', 'no_count', 'voter_count', 'applied_at', 'cancel_reason');
create trigger proposals_no_truncate before truncate on proposals execute function kaf_forbid_change();

-- Teklif açıldığı andaki oy listesi. Sonradan üye eklenmez; vefat süreci veya ayrılık onayı ile listeden çıkarılır (Karar 15).
create table proposal_voters (
  proposal_id     uuid not null references proposals(id),
  member_id       uuid not null references members(id),
  removed_at      timestamptz,
  removed_reason  text,
  primary key (proposal_id, member_id),
  check ((removed_at is null) = (removed_reason is null))
);
create trigger proposal_voters_close_only before update or delete on proposal_voters
  for each row execute function kaf_close_only('removed_at', 'removed_reason');
create trigger proposal_voters_no_truncate before truncate on proposal_voters execute function kaf_forbid_change();

create function kaf_voter_insert_guard() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from votes v where v.proposal_id = new.proposal_id) then
    raise exception 'KAF: oy kullanılmaya başlanan teklifin oy listesine üye eklenemez' using errcode = 'P0001';
  end if;
  if not exists (select 1 from proposals p where p.id = new.proposal_id and p.status = 'acik') then
    raise exception 'KAF: kapanmış teklifin oy listesi değiştirilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create table votes (
  proposal_id     uuid not null references proposals(id),
  member_id       uuid not null references members(id),
  user_id         uuid not null references users(id),
  choice          text not null check (choice in ('evet', 'hayir')),
  voted_at        timestamptz not null,
  primary key (proposal_id, member_id)
);
create trigger votes_immutable before update or delete on votes for each row execute function kaf_forbid_change();
create trigger votes_no_truncate before truncate on votes execute function kaf_forbid_change();
create trigger proposal_voters_insert_guard before insert on proposal_voters for each row execute function kaf_voter_insert_guard();

-- Oy yalnızca oy listesindeki üye tarafından, kendi hesabıyla, teklif açıkken ve süre dolmadan verilir.
create function kaf_vote_guard() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from proposals p where p.id = new.proposal_id and p.status = 'acik' and new.voted_at >= p.opened_at and new.voted_at <= p.closes_at) then
    raise exception 'KAF: teklif oylamaya açık değil' using errcode = 'P0001';
  end if;
  if not exists (select 1 from proposal_voters v where v.proposal_id = new.proposal_id and v.member_id = new.member_id and v.removed_at is null) then
    raise exception 'KAF: üye bu teklifin oy listesinde değil' using errcode = 'P0001';
  end if;
  if not exists (select 1 from members m where m.id = new.member_id and m.user_id = new.user_id) then
    raise exception 'KAF: oy yalnızca üyenin kendi hesabıyla verilir' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger votes_guard before insert on votes for each row execute function kaf_vote_guard();

-- Sonuç veritabanında da denetlenir: "kabul" yalnızca kural sağlanınca yazılabilir.
create function kaf_proposal_status_guard() returns trigger
language plpgsql as $$
declare
  n int;
  voted int;
  yes int;
begin
  if old.status <> new.status and old.status <> 'acik' then
    raise exception 'KAF: sonuçlanmış teklif değiştirilemez' using errcode = 'P0001';
  end if;
  if old.status <> 'acik' and (old.yes_count, old.no_count, old.voter_count, old.closed_at) is distinct from (new.yes_count, new.no_count, new.voter_count, new.closed_at) then
    raise exception 'KAF: oylama sonucu değiştirilemez' using errcode = 'P0001';
  end if;
  if old.applied_at is not null and new.applied_at is distinct from old.applied_at then
    raise exception 'KAF: uygulanma zamanı değiştirilemez' using errcode = 'P0001';
  end if;
  if new.applied_at is not null and new.status <> 'kabul' then
    raise exception 'KAF: yalnızca kabul edilen teklif uygulanır' using errcode = 'P0001';
  end if;
  if new.status = 'kabul' and old.status = 'acik' then
    select count(*) into n from proposal_voters where proposal_id = new.id and removed_at is null;
    select count(*), count(*) filter (where v.choice = 'evet') into voted, yes
      from votes v join proposal_voters pv on pv.proposal_id = v.proposal_id and pv.member_id = v.member_id and pv.removed_at is null
     where v.proposal_id = new.id;
    if n = 0 or (new.rule = 'iki_ucte_bir' and (voted < n or yes * 3 < n * 2)) or (new.rule = 'salt_cogunluk' and yes * 2 <= n) then
      raise exception 'KAF: oylama kuralı sağlanmadan teklif kabul edilemez' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger proposals_status_guard before update on proposals for each row execute function kaf_proposal_status_guard();

create table proposal_reminders (
  id              bigserial primary key,
  proposal_id     uuid not null references proposals(id),
  sent_at         timestamptz not null,
  recipients      int not null check (recipients >= 0)
);
create trigger proposal_reminders_immutable before update or delete on proposal_reminders for each row execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Ana yönetici değişikliği yalnızca kabul edilmiş oylamayla
-- ---------------------------------------------------------------------------

alter table member_roles add column proposal_id uuid references proposals(id);
create unique index member_roles_one_per_proposal on member_roles (proposal_id) where proposal_id is not null and role = 'ana_yonetici';

create function kaf_main_admin_guard() returns trigger
language plpgsql as $$
begin
  if new.role <> 'ana_yonetici' then return new; end if;
  -- İlk kurulum: sistemde hiç ana yönetici kaydı yoksa oylama aranmaz.
  if not exists (select 1 from member_roles r where r.role = 'ana_yonetici') then return new; end if;
  if new.proposal_id is null or not exists (
    select 1 from proposals p where p.id = new.proposal_id and p.kind = 'yonetici_degisikligi' and p.status = 'kabul'
       and p.subject_member_id = new.member_id and p.applied_at is null
  ) then
    raise exception 'KAF: ana yönetici değişikliği yalnızca kabul edilmiş üye oylamasıyla yapılır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger member_roles_main_admin_guard before insert on member_roles for each row execute function kaf_main_admin_guard();

-- ---------------------------------------------------------------------------
-- Tarihsel düzeltme (kullanıcı kararı bekleniyor; önerilen: etkisi onay gününden itibaren)
-- ---------------------------------------------------------------------------

alter table journal_entries drop constraint journal_entries_kind_check;
alter table journal_entries add constraint journal_entries_kind_check check (kind in (
  'katki', 'itfa', 'odeme', 'alim', 'satim', 'gider', 'gelir', 'tanimsiz_giris', 'sayim_farki', 'tanimsiz_kapama',
  'duzeltme',       -- oylamayla kabul edilen tarihsel düzeltme
  'yatirim',        -- yatırım alımı ve değer tespiti
  'ek_katki',       -- yatırıma özel ek katkının tahsili ve iadesi (NAV'ı değiştirmez: para ve alt havuz yükümlülüğü)
  'yatirim_satis',  -- yatırım satışı
  'ters_kayit'));

create table correction_requests (
  id              uuid primary key default gen_random_uuid(),
  refers_to_date  date not null,
  title           text not null check (length(btrim(title)) between 3 and 200),
  reason          text not null check (length(btrim(reason)) between 10 and 5000),
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  proposal_id     uuid unique references proposals(id),
  status          text not null default 'oylamada' check (status in ('oylamada', 'reddedildi', 'sonucsuz', 'uygulandi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  applied_at      timestamptz,
  check ((status = 'uygulandi') = (applied_at is not null))
);
create trigger correction_requests_update_only before update or delete on correction_requests
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'applied_at', 'proposal_id');
create trigger correction_requests_no_truncate before truncate on correction_requests execute function kaf_forbid_change();

create table correction_lines (
  correction_id   uuid not null references correction_requests(id),
  line_no         int not null,
  account_id      uuid not null references ledger_accounts(id),
  quantity        numeric(38, 18) not null,
  tl_amount       numeric(24, 8) not null,
  price           numeric(24, 8),
  primary key (correction_id, line_no),
  check (quantity <> 0 or tl_amount <> 0)
);
create trigger correction_lines_immutable before update or delete on correction_lines for each row execute function kaf_forbid_change();

create table correction_unit_lines (
  correction_id   uuid not null references correction_requests(id),
  member_id       uuid not null references members(id),
  units_delta     numeric(38, 18) not null check (units_delta <> 0),
  primary key (correction_id, member_id)
);
create trigger correction_unit_lines_immutable before update or delete on correction_unit_lines for each row execute function kaf_forbid_change();

-- Düzeltmeden doğan birim hareketi: belirli bir NAV kaydına değil, düzeltme talebine bağlıdır.
alter table unit_transactions drop constraint unit_transactions_kind_check;
alter table unit_transactions drop constraint unit_transactions_check;
alter table unit_transactions add column correction_id uuid references correction_requests(id);
alter table unit_transactions alter column nav_snapshot_id drop not null;
alter table unit_transactions alter column journal_entry_id drop not null;
alter table unit_transactions add constraint unit_transactions_kind_check check (kind in ('ihrac', 'itfa', 'duzeltme'));
alter table unit_transactions add constraint unit_transactions_sign_check check (
  (kind = 'ihrac' and units_delta > 0) or (kind = 'itfa' and units_delta < 0) or kind = 'duzeltme');
alter table unit_transactions add constraint unit_transactions_links_check check (
  (kind = 'duzeltme' and correction_id is not null) or (kind <> 'duzeltme' and correction_id is null and nav_snapshot_id is not null and journal_entry_id is not null));

-- Düzeltme hareketleri yalnızca kabul edilmiş bir oylamaya bağlı düzeltme talebinden yazılabilir.
create function kaf_correction_apply_guard() returns trigger
language plpgsql as $$
begin
  if new.status = 'uygulandi' and old.status <> 'uygulandi' and not exists (
    select 1 from proposals p where p.id = new.proposal_id and p.kind = 'duzeltme' and p.status = 'kabul'
  ) then
    raise exception 'KAF: düzeltme yalnızca kabul edilmiş üye oylamasıyla uygulanır' using errcode = 'P0001';
  end if;
  if old.status in ('uygulandi', 'reddedildi', 'sonucsuz', 'iptal') and new.status <> old.status then
    raise exception 'KAF: sonuçlanmış düzeltme talebi değiştirilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger correction_requests_apply_guard before update on correction_requests for each row execute function kaf_correction_apply_guard();

create function kaf_correction_unit_guard() returns trigger
language plpgsql as $$
begin
  if new.kind = 'duzeltme' and not exists (
    select 1 from correction_requests c join proposals p on p.id = c.proposal_id
     where c.id = new.correction_id and p.status = 'kabul' and c.status = 'oylamada'
  ) then
    raise exception 'KAF: düzeltme birim hareketi yalnızca kabul edilmiş düzeltmeden yazılır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger unit_transactions_correction_guard before insert on unit_transactions for each row execute function kaf_correction_unit_guard();

-- ---------------------------------------------------------------------------
-- Geçici devir (Karar 17)
-- ---------------------------------------------------------------------------

create table admin_delegations (
  id              uuid primary key default gen_random_uuid(),
  delegate_member_id uuid not null references members(id),
  starts_at       timestamptz not null,
  ends_at         timestamptz not null,
  reason          text not null check (length(btrim(reason)) between 3 and 500),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  revoked_at      timestamptz,
  revoked_by      uuid references users(id),
  revoke_reason   text,
  check (ends_at > starts_at),
  check (ends_at <= starts_at + interval '90 days'),
  check ((revoked_at is null) = (revoked_by is null)),
  check ((revoked_at is null) = (revoke_reason is null)),
  -- Aynı anda tek devir (geri alınan devrin süresi geri alındığı anda biter).
  exclude using gist (tstzrange(starts_at, least(ends_at, coalesce(revoked_at, ends_at))) with &&)
);
create trigger admin_delegations_close_only before update or delete on admin_delegations
  for each row execute function kaf_close_only('revoked_at', 'revoked_by', 'revoke_reason');
create trigger admin_delegations_no_truncate before truncate on admin_delegations execute function kaf_forbid_change();

create function kaf_delegation_insert_guard() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from member_roles r join members m on m.id = r.member_id
                  where m.user_id = new.created_by and r.role = 'ana_yonetici' and r.valid_to is null) then
    raise exception 'KAF: geçici devri yalnızca ana yönetici yapar' using errcode = 'P0001';
  end if;
  if not exists (select 1 from member_roles r join members m on m.id = r.member_id
                  where r.member_id = new.delegate_member_id and r.role = 'yardimci_yonetici' and r.valid_to is null and m.status = 'aktif') then
    raise exception 'KAF: geçici devir yalnızca aktif bir yardımcı yöneticiye yapılır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger admin_delegations_insert_guard before insert on admin_delegations for each row execute function kaf_delegation_insert_guard();

-- Devir döneminde "önemli işlem" (çift onaylı işlemlerin onayı, rol, görev yetkisi ve limit değişiklikleri) devralan
-- kişi tarafından yapılıyorsa, üyelerin salt çoğunluğuyla kabul edilmiş ve henüz kullanılmamış bir onay teklifi
-- gerekir. Teklif bu işlemde kullanılmış sayılır (tek kullanımlık).
alter table proposals add column consent_key text check (consent_key is null or length(consent_key) <= 120);
alter table proposals add constraint proposals_consent_key check ((kind = 'devir_onayi') = (consent_key is not null));
create unique index proposals_one_open_consent on proposals (consent_key) where status = 'acik' and consent_key is not null;

create function kaf_use_delegate_consent(p_user uuid, p_at timestamptz, p_key text) returns void
language plpgsql as $$
declare
  pid uuid;
begin
  if p_user is null or not exists (
    select 1 from admin_delegations d join members m on m.id = d.delegate_member_id
     where m.user_id = p_user and d.starts_at <= p_at and p_at < d.ends_at and (d.revoked_at is null or p_at < d.revoked_at)
  ) then
    return;
  end if;
  select id into pid from proposals
   where kind = 'devir_onayi' and status = 'kabul' and applied_at is null and consent_key = p_key
   order by closed_at limit 1 for update;
  if pid is null then
    raise exception 'KAF: geçici devir döneminde bu işlem üyelerin salt çoğunluk onayını gerektirir (%)', p_key using errcode = 'P0001';
  end if;
  update proposals set applied_at = p_at where id = pid;
end;
$$;

create function kaf_consent_on_approval() returns trigger
language plpgsql as $$
begin
  if new.decision = 'onay' then
    perform kaf_use_delegate_consent(new.approver_id, new.decided_at, 'onay:' || new.subject_type || ':' || new.subject_id);
  end if;
  return new;
end;
$$;
create trigger approvals_delegate_consent before insert on approvals for each row execute function kaf_consent_on_approval();

create function kaf_consent_on_role() returns trigger
language plpgsql as $$
begin
  perform kaf_use_delegate_consent(new.assigned_by, new.valid_from, 'rol:' || new.member_id || ':' || new.role);
  return new;
end;
$$;
create trigger member_roles_delegate_consent before insert on member_roles for each row execute function kaf_consent_on_role();

create function kaf_consent_on_permission() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    perform kaf_use_delegate_consent(new.granted_by, new.granted_at, 'yetki_ver:' || new.member_id || ':' || new.permission_code);
  elsif old.revoked_at is null and new.revoked_at is not null
        -- Rolü değişen (yardımcı yöneticilikten alınan) kişinin yetkileri rol değişikliğinin parçası olarak kapanır.
        and exists (select 1 from member_roles r where r.member_id = new.member_id and r.valid_to is null and r.role = 'yardimci_yonetici') then
    perform kaf_use_delegate_consent(new.revoked_by, new.revoked_at, 'yetki_al:' || new.member_id || ':' || new.permission_code);
  end if;
  return new;
end;
$$;
create trigger member_permissions_delegate_consent before insert or update on member_permissions for each row execute function kaf_consent_on_permission();

create function kaf_consent_on_policy() returns trigger
language plpgsql as $$
begin
  perform kaf_use_delegate_consent(new.created_by, new.created_at, 'limit:' || new.tx_type || ':' || trim_scale(new.max_amount)::text);
  return new;
end;
$$;
create trigger approval_policies_delegate_consent before insert on approval_policies for each row execute function kaf_consent_on_policy();

-- ---------------------------------------------------------------------------
-- Yatırımlar
-- ---------------------------------------------------------------------------

insert into ledger_accounts (code, name, kind, asset_type) values
  ('4002', 'Yatırım satış kârı', 'gelir', 'TRY'),
  ('4003', 'Yatırım değer artışı', 'gelir', 'TRY'),
  ('5105', 'Yatırım giderleri', 'gider', 'TRY'),
  ('5106', 'Yatırım satış zararı', 'gider', 'TRY'),
  ('5107', 'Yatırım değer azalışı', 'gider', 'TRY');

alter table approvals drop constraint approvals_subject_type_check;
alter table approvals add constraint approvals_subject_type_check check (subject_type in (
  'price', 'trade', 'physical_rate', 'physical_count', 'payout', 'expense', 'income',
  'investment_purchase', 'investment_valuation', 'investment_disposal', 'investment_contribution', 'investment_refund'));

alter table files drop constraint files_purpose_check;
alter table files add constraint files_purpose_check check (purpose in ('dekont', 'fiyat_belgesi', 'sahiplik_belgesi', 'islem_belgesi', 'ekstre',
  'gider_belgesi', 'odeme_belgesi', 'yatirim_belgesi', 'duzeltme_belgesi'));

-- Yatırım kaydı. Model: ortak (bütün üyeler KAF birimleriyle ortaktır) veya ek_katki (alt havuz: yalnızca katkı
-- yapan üyeler ve fonun kendisi, kendi havuz birimleriyle ortaktır; Karar 14).
create table investments (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (length(btrim(name)) between 3 and 200),
  investment_type text not null check (investment_type in ('arsa', 'gayrimenkul', 'is_yeri', 'isletme_ortakligi', 'diger')),
  model           text not null check (model in ('ortak', 'ek_katki')),
  description     text not null check (length(btrim(description)) between 3 and 5000),
  planned_cost    numeric(24, 8) not null check (planned_cost > 0 and planned_cost = round(planned_cost, 2)),
  -- Fonun ortak varlıklarından planlanan pay. Ortak modelde maliyetin tamamıdır.
  planned_fund_amount numeric(24, 8) not null check (planned_fund_amount >= 0 and planned_fund_amount = round(planned_fund_amount, 2)),
  call_deadline   date,
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  ledger_account_id uuid unique references ledger_accounts(id),
  pool_account_id uuid unique references ledger_accounts(id),
  proposal_id     uuid unique references proposals(id),
  status          text not null default 'oylamada' check (status in ('oylamada', 'reddedildi', 'sonucsuz', 'onaylandi', 'alindi', 'satildi', 'iptal')),
  cancel_reason   text,
  closed_at       timestamptz,
  check (planned_fund_amount <= planned_cost),
  check (model = 'ek_katki' or planned_fund_amount = planned_cost),
  check ((model = 'ek_katki') = (call_deadline is not null)),
  check ((model = 'ek_katki') = (pool_account_id is not null)),
  check (status <> 'iptal' or cancel_reason is not null)
);
create trigger investments_update_only before update or delete on investments
  for each row execute function kaf_update_only('status', 'cancel_reason', 'closed_at', 'call_deadline', 'proposal_id');
create trigger investments_no_truncate before truncate on investments execute function kaf_forbid_change();

create function kaf_investment_status_guard() returns trigger
language plpgsql as $$
begin
  if new.status = old.status then
    if new.call_deadline is distinct from old.call_deadline and (old.status <> 'onaylandi' or new.call_deadline < old.call_deadline) then
      raise exception 'KAF: ek katkı son tarihi yalnızca toplama sürerken ileri alınabilir' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if not ((old.status = 'oylamada' and new.status in ('reddedildi', 'sonucsuz', 'onaylandi', 'iptal'))
       or (old.status = 'onaylandi' and new.status in ('alindi', 'iptal'))
       or (old.status = 'alindi' and new.status = 'satildi')) then
    raise exception 'KAF: yatırım durumu % → % geçişi yapılamaz', old.status, new.status using errcode = 'P0001';
  end if;
  if new.status = 'onaylandi' and not exists (
    select 1 from proposals p where p.id = new.proposal_id and p.kind = 'yatirim' and p.status = 'kabul'
  ) then
    raise exception 'KAF: yatırım yalnızca kabul edilmiş üye oylamasıyla onaylanır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger investments_status_guard before update on investments for each row execute function kaf_investment_status_guard();

-- Her yatırımın defterde kendi varlık hesabı (16xxx) ve ek katkılıysa üyelerin alt havuz hakları için yükümlülük hesabı (22xxx).
create sequence investment_code_seq start 1 maxvalue 999;
create function kaf_investment_accounts() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n text := lpad(nextval('investment_code_seq')::text, 3, '0');
begin
  insert into ledger_accounts (code, name, kind, asset_type) values ('16' || n, 'Yatırım: ' || new.name, 'varlik', 'TRY')
    returning id into new.ledger_account_id;
  if new.model = 'ek_katki' then
    insert into ledger_accounts (code, name, kind, asset_type) values ('22' || n, 'Ek katkı hakları: ' || new.name, 'yukumluluk', 'TRY')
      returning id into new.pool_account_id;
  else
    new.pool_account_id := null;
  end if;
  return new;
end;
$$;
create trigger investments_accounts before insert on investments for each row execute function kaf_investment_accounts();

-- Ek katkı: üye bildirir (dekontla), ödeme kontrolü yetkilisi ekstreye bakarak onaylar. Onayla para deftere
-- alt havuz yükümlülüğü olarak yazılır; ana NAV'ı ve KAF birimlerini etkilemez.
create table investment_contributions (
  id              uuid primary key default gen_random_uuid(),
  investment_id   uuid not null references investments(id),
  member_id       uuid not null references members(id),
  custody_account_id uuid not null references custody_accounts(id),
  amount          numeric(24, 8) not null check (amount > 0 and amount = round(amount, 2)),
  value_date      date not null,
  receipt_file_id uuid references files(id),
  statement_line_id uuid references statement_lines(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create unique index investment_contributions_line on investment_contributions (statement_line_id) where statement_line_id is not null and status in ('onay_bekliyor', 'uygulandi');
create trigger investment_contributions_update_only before update or delete on investment_contributions
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at', 'statement_line_id');
create trigger investment_contributions_approval before update on investment_contributions
  for each row execute function kaf_double_approval_guard('investment_contribution', 'created_by', 'onay_bekliyor', 'uygulandi');

create function kaf_contribution_insert_guard() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from investments i where i.id = new.investment_id and i.model = 'ek_katki' and i.status = 'onaylandi') then
    raise exception 'KAF: ek katkı yalnızca onaylanmış ve toplaması süren ek katkılı yatırıma yapılır' using errcode = 'P0001';
  end if;
  if not exists (select 1 from members m where m.id = new.member_id and m.user_id = new.created_by) then
    raise exception 'KAF: ek katkıyı üye kendisi bildirir' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger investment_contributions_insert_guard before insert on investment_contributions for each row execute function kaf_contribution_insert_guard();

-- İptal veya fazla toplanan ek katkının iadesi (çift onaylı para çıkışı).
create table investment_refunds (
  id              uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references investment_contributions(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  amount          numeric(24, 8) not null check (amount > 0 and amount = round(amount, 2)),
  value_date      date not null,
  bank_reference  text check (bank_reference is null or length(bank_reference) <= 120),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger investment_refunds_update_only before update or delete on investment_refunds
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger investment_refunds_approval before update on investment_refunds
  for each row execute function kaf_double_approval_guard('investment_refund', 'created_by', 'onay_bekliyor', 'uygulandi');

-- İade toplamı katkıyı aşamaz; alım yapıldıktan sonra iade olmaz.
create function kaf_refund_guard() returns trigger
language plpgsql as $$
declare
  total numeric;
  refunded numeric;
begin
  if tg_op = 'UPDATE' and not (old.status = 'onay_bekliyor' and new.status = 'uygulandi') then return new; end if;
  select c.amount into total from investment_contributions c join investments i on i.id = c.investment_id
   where c.id = new.contribution_id and c.status = 'uygulandi' and i.status in ('onaylandi', 'iptal');
  if total is null then
    raise exception 'KAF: iade yalnızca onaylanmış ek katkıya ve alım öncesinde (veya iptalde) yapılır' using errcode = 'P0001';
  end if;
  select coalesce(sum(amount), 0) into refunded from investment_refunds
   where contribution_id = new.contribution_id and id <> new.id and status in ('onay_bekliyor', 'uygulandi');
  if refunded + new.amount > total then
    raise exception 'KAF: iade toplamı katkı tutarını aşamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger investment_refunds_guard before insert or update on investment_refunds for each row execute function kaf_refund_guard();

-- Alım: fonun payı ve ek katkılar birlikte yatırım hesabına geçer (çift onaylı).
create table investment_purchases (
  id              uuid primary key default gen_random_uuid(),
  investment_id   uuid not null references investments(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  cost            numeric(24, 8) not null check (cost > 0 and cost = round(cost, 2)),
  fund_amount     numeric(24, 8) not null check (fund_amount >= 0 and fund_amount = round(fund_amount, 2)),
  value_date      date not null,
  evidence_file_id uuid references files(id),
  note            text check (note is null or length(note) <= 1000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check (fund_amount <= cost),
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create unique index investment_purchases_one on investment_purchases (investment_id) where status in ('onay_bekliyor', 'uygulandi');
create trigger investment_purchases_update_only before update or delete on investment_purchases
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger investment_purchases_approval before update on investment_purchases
  for each row execute function kaf_double_approval_guard('investment_purchase', 'created_by', 'onay_bekliyor', 'uygulandi');

create function kaf_purchase_insert_guard() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from investments i join proposals p on p.id = i.proposal_id
                  where i.id = new.investment_id and i.status = 'onaylandi' and p.status = 'kabul') then
    raise exception 'KAF: yatırım alımı yalnızca üye oylamasıyla onaylanmış yatırım için yapılır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger investment_purchases_insert_guard before insert on investment_purchases for each row execute function kaf_purchase_insert_guard();

-- Alt havuz birimleri (alımda bir kez yazılır; birim fiyatı 1 TL). member_id boş = KAF fonunun payı.
create table investment_pool_units (
  investment_id   uuid not null references investments(id),
  member_id       uuid references members(id),
  units           numeric(38, 18) not null check (units > 0),
  purchase_id     uuid not null references investment_purchases(id),
  created_at      timestamptz not null
);
create unique index investment_pool_units_holder on investment_pool_units (investment_id, coalesce(member_id, '00000000-0000-0000-0000-000000000000'::uuid));
create trigger investment_pool_units_immutable before update or delete on investment_pool_units for each row execute function kaf_forbid_change();

-- Güncel değer tespiti: belgeyle girilir, ikinci kişi onaylar.
create table investment_valuations (
  id              uuid primary key default gen_random_uuid(),
  investment_id   uuid not null references investments(id),
  valuation_date  date not null,
  value           numeric(24, 8) not null check (value >= 0 and value = round(value, 2)),
  basis           text not null check (length(btrim(basis)) between 3 and 1000),
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger investment_valuations_update_only before update or delete on investment_valuations
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger investment_valuations_approval before update on investment_valuations
  for each row execute function kaf_double_approval_guard('investment_valuation', 'created_by', 'onay_bekliyor', 'uygulandi');

-- Satış: bedel, satış masrafı, kâr/zarar ve gelirin aktarıldığı yer.
create table investment_disposals (
  id              uuid primary key default gen_random_uuid(),
  investment_id   uuid not null references investments(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  sale_date       date not null,
  proceeds        numeric(24, 8) not null check (proceeds >= 0 and proceeds = round(proceeds, 2)),
  costs           numeric(24, 8) not null check (costs >= 0 and costs = round(costs, 2)),
  evidence_file_id uuid references files(id),
  note            text check (note is null or length(note) <= 1000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null,
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  book_value      numeric(24, 8),
  gain            numeric(24, 8),
  members_share   numeric(24, 8),
  decided_at      timestamptz,
  check (costs <= proceeds),
  check ((status = 'uygulandi') = (journal_entry_id is not null and book_value is not null and gain is not null))
);
create unique index investment_disposals_one on investment_disposals (investment_id) where status in ('onay_bekliyor', 'uygulandi');
create trigger investment_disposals_update_only before update or delete on investment_disposals
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at', 'book_value', 'gain', 'members_share');
create trigger investment_disposals_approval before update on investment_disposals
  for each row execute function kaf_double_approval_guard('investment_disposal', 'created_by', 'onay_bekliyor', 'uygulandi');

-- Satışta ek katkı sahiplerinin payı: o günün resmi NAV'ıyla KAF birimine dönüşür (önerilen; kullanıcı kararı bekleniyor).
create table investment_settlements (
  id              uuid primary key default gen_random_uuid(),
  disposal_id     uuid not null references investment_disposals(id),
  member_id       uuid not null references members(id),
  amount          numeric(24, 8) not null check (amount > 0),
  value_date      date not null,
  created_at      timestamptz not null,
  status          text not null default 'bekliyor' check (status in ('bekliyor', 'birime_donustu')),
  journal_entry_id uuid references journal_entries(id),
  unique (disposal_id, member_id),
  check ((status = 'birime_donustu') = (journal_entry_id is not null))
);
create trigger investment_settlements_update_only before update or delete on investment_settlements
  for each row execute function kaf_update_only('status', 'journal_entry_id');

alter table unit_lots alter column deposit_notice_id drop not null;
alter table unit_lots add column settlement_id uuid unique references investment_settlements(id);
alter table unit_lots add constraint unit_lots_source check ((deposit_notice_id is null) <> (settlement_id is null));

-- Yatırıma ait giderler: kapsam (genel fon / yatırım) ve muhasebe niteliği (maliyete ekle / gider yaz).
alter table expenses add column investment_id uuid references investments(id);
alter table expenses add column treatment text check (treatment in ('maliyet', 'gider'));
alter table expenses add constraint expenses_investment_treatment check ((investment_id is null) = (treatment is null));

alter table statement_matches drop constraint statement_matches_target_type_check;
alter table statement_matches add constraint statement_matches_target_type_check check (target_type in (
  'deposit_notice', 'payout', 'expense', 'income', 'trade', 'tanimsiz',
  'investment_contribution', 'investment_refund', 'investment_purchase', 'investment_disposal'));

-- ---------------------------------------------------------------------------
-- Yetkiler
-- ---------------------------------------------------------------------------

grant select, insert on proposals, proposal_voters, votes, proposal_reminders, correction_requests, correction_lines, correction_unit_lines,
  admin_delegations, investments, investment_contributions, investment_refunds, investment_purchases, investment_pool_units,
  investment_valuations, investment_disposals, investment_settlements to kaf_app;
grant update on proposals, proposal_voters, correction_requests, admin_delegations, investments, investment_contributions,
  investment_refunds, investment_purchases, investment_valuations, investment_disposals, investment_settlements to kaf_app;
grant usage, select on all sequences in schema public to kaf_app;
