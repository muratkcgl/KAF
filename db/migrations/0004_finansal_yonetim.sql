-- Aşama 3: finansal yönetim. Fiziki altın, sayım, çekim ve ödeme, giderler, banka ekstresi.
-- Bütün finansal kayıtlar yalnızca eklenir; durum alanları tek yönlü değişir.

-- ---------------------------------------------------------------------------
-- Genel: defter kaydı türleri, onay konuları, çift onay denetimi
-- ---------------------------------------------------------------------------

alter table journal_entries drop constraint journal_entries_kind_check;
alter table journal_entries add constraint journal_entries_kind_check check (kind in (
  'katki',          -- üye katkısı (birim ihracı)
  'itfa',           -- birim itfası: üye özkaynağı → üyelere ödenecek
  'odeme',          -- üyeye ödeme: üyelere ödenecek → banka
  'alim', 'satim',  -- altın/döviz/fiziki altın alım-satımı
  'gider',          -- fon gideri
  'gelir',          -- faiz vb. gelir
  'tanimsiz_giris', -- ekstrede görülen, henüz tanımlanmamış gelen para
  'sayim_farki',    -- fiziki sayım farkı
  'tanimsiz_kapama', -- tanımsız giriş, deftere ayrıca yazılmış gerçek kaydıyla eşleşince kapatılır
  'ters_kayit'));

alter table approvals drop constraint approvals_subject_type_check;
alter table approvals add constraint approvals_subject_type_check check (subject_type in (
  'price', 'trade', 'physical_rate', 'physical_count', 'payout', 'expense', 'income'));

-- Çift onaylı kayıtların ortak koruması. Argümanlar: onay konusu, oluşturan sütunu, bekleyen durum, uygulanan durum.
-- Sonuçlanmış kayıt değişmez; "uygulanan" duruma geçiş, oluşturandan farklı birinin onay kaydı olmadan yapılamaz.
create function kaf_double_approval_guard() returns trigger
language plpgsql as $$
declare
  subject text := tg_argv[0];
  creator uuid := (to_jsonb(new) ->> tg_argv[1])::uuid;
begin
  if old.status <> tg_argv[2] then
    raise exception 'KAF: sonuçlanmış % kaydı değiştirilemez', tg_table_name using errcode = 'P0001';
  end if;
  if new.status = tg_argv[3] and not exists (
    select 1 from approvals a where a.subject_type = subject and a.subject_id = new.id and a.decision = 'onay' and a.approver_id <> creator
  ) then
    raise exception 'KAF: % ikinci yetkilinin onayı olmadan uygulanamaz', tg_table_name using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Banka ekstresi dosyaları (CSV ve Excel) da şifreli dosya deposunda saklanır.
alter table files drop constraint files_mime_type_check;
alter table files add constraint files_mime_type_check check (mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
alter table files drop constraint files_purpose_check;
alter table files add constraint files_purpose_check check (purpose in ('dekont', 'fiyat_belgesi', 'sahiplik_belgesi', 'islem_belgesi', 'ekstre', 'gider_belgesi', 'odeme_belgesi'));

-- ---------------------------------------------------------------------------
-- Fiziki altın
-- ---------------------------------------------------------------------------

alter table asset_types drop constraint asset_types_unit_check;
alter table asset_types add constraint asset_types_unit_check check (unit in ('TRY', 'USD', 'EUR', 'gram', 'tur'));
insert into asset_types (code, name, unit, input_decimals) values
  -- Yalnızca fiyat içindir (fiziki altının değerlemesinde kullanılan has altın gram alış fiyatı); hesabı açılmaz.
  ('XAU_HAS', 'Has altın (gram, fiziki altın değerlemesi için)', 'gram', 4),
  -- Miktar, hesabın bağlı olduğu fiziki altın türünün biriminde (adet veya gram) tutulur.
  ('XAU_FIZIKI', 'Fiziki altın', 'tur', 3);
alter table custody_accounts add constraint custody_accounts_no_price_only check (asset_type <> 'XAU_HAS');

-- Yöneticinin tanımladığı fiziki altın türleri (çeyrek, bilezik, külçe...). Tanım değişmez; yanlışsa kapatılıp yenisi açılır.
create table physical_gold_types (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (length(btrim(name)) between 2 and 80),
  unit            text not null check (unit in ('adet', 'gram')),
  -- Bir birimdeki (1 adet veya 1 gram) saf altın miktarı, gram. Ör. 22 ayar gram için 0,916.
  pure_gram_per_unit numeric(38, 18) not null check (pure_gram_per_unit > 0 and pure_gram_per_unit <= 1000),
  input_decimals  int not null check (input_decimals between 0 and 4),
  note            text check (note is null or length(note) <= 500),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  closed_at       timestamptz,
  closed_by       uuid references users(id),
  check (unit <> 'adet' or input_decimals = 0)
);
create unique index physical_gold_types_name_uq on physical_gold_types (lower(name));
create trigger physical_gold_types_close_only before update or delete on physical_gold_types
  for each row execute function kaf_close_only('closed_at', 'closed_by');
create trigger physical_gold_types_no_truncate before truncate on physical_gold_types execute function kaf_forbid_change();

-- Tür bazında bozdurma kesintisi oranı (Karar 10: oranları yönetici girer). Fiyat gibi ikinci kişi onaylar.
-- Oran, effective_date ve sonrasındaki değerleme günlerinde geçerlidir.
create table physical_gold_rates (
  id              uuid primary key default gen_random_uuid(),
  type_id         uuid not null references physical_gold_types(id),
  rate            numeric(9, 6) not null check (rate >= 0 and rate < 1),
  effective_date  date not null,
  reason          text not null check (length(btrim(reason)) >= 3),
  entered_by      uuid not null references users(id),
  entered_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'onaylandi', 'reddedildi')),
  decided_at      timestamptz,
  check ((status = 'onay_bekliyor') = (decided_at is null))
);
create trigger physical_gold_rates_update_only before update or delete on physical_gold_rates
  for each row execute function kaf_update_only('status', 'decided_at');
create trigger physical_gold_rates_approval before update on physical_gold_rates
  for each row execute function kaf_double_approval_guard('physical_rate', 'entered_by', 'onay_bekliyor', 'onaylandi');
create trigger physical_gold_rates_no_truncate before truncate on physical_gold_rates execute function kaf_forbid_change();

-- Fiziki altın hesabında her tür için ayrı defter hesabı.
alter table ledger_accounts add column physical_gold_type_id uuid references physical_gold_types(id);
alter table ledger_accounts drop constraint ledger_accounts_custody_account_id_key;
create unique index ledger_accounts_custody_plain on ledger_accounts (custody_account_id) where physical_gold_type_id is null;
create unique index ledger_accounts_custody_type on ledger_accounts (custody_account_id, physical_gold_type_id) where physical_gold_type_id is not null;
alter table ledger_accounts add constraint ledger_accounts_physical check ((physical_gold_type_id is null) = (asset_type <> 'XAU_FIZIKI'));

-- Fiziki altın hesapları için hesap açılınca defter hesabı açılmaz; tür ilk kullanıldığında açılır.
create or replace function kaf_custody_ledger_account() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.asset_type = 'XAU_FIZIKI' then
    return new;
  end if;
  insert into ledger_accounts (code, name, kind, asset_type, custody_account_id)
  values ('1' || lpad(nextval('ledger_asset_code_seq')::text, 3, '0'), new.name, 'varlik', new.asset_type, new.id);
  return new;
end;
$$;

create function kaf_physical_ledger_account(p_custody uuid, p_type uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r uuid;
  acc record;
  t record;
begin
  select id into r from ledger_accounts where custody_account_id = p_custody and physical_gold_type_id = p_type;
  if r is not null then return r; end if;
  select id, name, asset_type, closed_at into acc from custody_accounts where id = p_custody;
  if acc.id is null or acc.asset_type <> 'XAU_FIZIKI' or acc.closed_at is not null then
    raise exception 'KAF: açık bir fiziki altın hesabı değil' using errcode = 'P0001';
  end if;
  select id, name, closed_at into t from physical_gold_types where id = p_type;
  if t.id is null or t.closed_at is not null then
    raise exception 'KAF: geçerli bir fiziki altın türü değil' using errcode = 'P0001';
  end if;
  insert into ledger_accounts (code, name, kind, asset_type, custody_account_id, physical_gold_type_id)
  values ('1' || lpad(nextval('ledger_asset_code_seq')::text, 3, '0'), acc.name || ' – ' || t.name, 'varlik', 'XAU_FIZIKI', p_custody, p_type)
  returning id into r;
  return r;
end;
$$;
revoke all on function kaf_physical_ledger_account(uuid, uuid) from public;
grant execute on function kaf_physical_ledger_account(uuid, uuid) to kaf_app;

alter table trades add column physical_gold_type_id uuid references physical_gold_types(id);

-- Fiziki sayım: sayan kişi girer, "fiziki sayım onayı" yetkili başka biri onaylar.
create table physical_counts (
  id              uuid primary key default gen_random_uuid(),
  custody_account_id uuid not null references custody_accounts(id),
  count_date      date not null,
  note            text check (note is null or length(note) <= 1000),
  counted_by      uuid not null references users(id),
  counted_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'onaylandi', 'reddedildi', 'iptal')),
  decided_at      timestamptz,
  journal_entry_id uuid references journal_entries(id),
  check ((status = 'onay_bekliyor') = (decided_at is null))
);
create trigger physical_counts_update_only before update or delete on physical_counts
  for each row execute function kaf_update_only('status', 'decided_at', 'journal_entry_id');
create trigger physical_counts_approval before update on physical_counts
  for each row execute function kaf_double_approval_guard('physical_count', 'counted_by', 'onay_bekliyor', 'onaylandi');
create trigger physical_counts_no_truncate before truncate on physical_counts execute function kaf_forbid_change();

create table physical_count_lines (
  id              bigserial primary key,
  count_id        uuid not null references physical_counts(id),
  type_id         uuid not null references physical_gold_types(id),
  system_quantity numeric(38, 18) not null,
  counted_quantity numeric(38, 18) not null check (counted_quantity >= 0),
  explanation     text check (explanation is null or length(explanation) <= 1000),
  unique (count_id, type_id),
  -- Fark varsa açıklama zorunlu.
  check (system_quantity = counted_quantity or length(btrim(coalesce(explanation, ''))) >= 3)
);
create trigger physical_count_lines_immutable before update or delete on physical_count_lines for each row execute function kaf_forbid_change();
create trigger physical_count_lines_no_truncate before truncate on physical_count_lines execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Gider ve gelir hesapları
-- ---------------------------------------------------------------------------

insert into ledger_accounts (code, name, kind, asset_type) values
  ('4001', 'Faiz ve diğer gelirler', 'gelir', 'TRY'),
  ('5101', 'Banka ve EFT masrafları', 'gider', 'TRY'),
  ('5102', 'Saklama ve sigorta giderleri', 'gider', 'TRY'),
  ('5103', 'Hukuk, muhasebe ve danışmanlık', 'gider', 'TRY'),
  ('5104', 'Yazılım ve sunucu giderleri', 'gider', 'TRY'),
  ('5199', 'Diğer giderler', 'gider', 'TRY'),
  ('5901', 'Fiziki sayım farkları', 'gider', 'TRY');

-- ---------------------------------------------------------------------------
-- Çekim, itfa ve ödeme
-- ---------------------------------------------------------------------------

create table withdrawal_requests (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  kind            text not null check (kind in ('kismi', 'tam')),
  -- Kısmi çekimde üyenin istediği TL tutar; tam çekimde boş (bütün birimler).
  requested_amount numeric(24, 8) check (requested_amount is null or requested_amount > 0),
  note            text check (note is null or length(note) <= 1000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'talep_edildi'
                  check (status in ('talep_edildi', 'onaylandi', 'itfa_edildi', 'odendi', 'reddedildi', 'iptal')),
  -- Onay: değerleme günü, onay gününün kendisidir (Karar: onay gününün gün sonu NAV'ı).
  approved_by     uuid references users(id),
  approved_at     timestamptz,
  nav_date        date,
  decision_reason text,
  -- İtfa sonucu
  nav_snapshot_id uuid references nav_snapshots(id),
  units_redeemed  numeric(38, 18) check (units_redeemed is null or units_redeemed > 0),
  amount_tl       numeric(24, 8) check (amount_tl is null or amount_tl > 0),
  journal_entry_id uuid references journal_entries(id),
  redeemed_at     timestamptz,
  paid_at         timestamptz,
  check ((kind = 'kismi') = (requested_amount is not null)),
  check (status not in ('onaylandi', 'itfa_edildi', 'odendi') or (approved_by is not null and nav_date is not null)),
  check (status not in ('itfa_edildi', 'odendi') or (amount_tl is not null and units_redeemed is not null and journal_entry_id is not null)),
  check (approved_by is null or approved_by <> created_by)
);
create unique index withdrawal_one_open on withdrawal_requests (member_id) where status in ('talep_edildi', 'onaylandi');
create trigger withdrawal_requests_update_only before update or delete on withdrawal_requests
  for each row execute function kaf_update_only('status', 'approved_by', 'approved_at', 'nav_date', 'decision_reason',
    'nav_snapshot_id', 'units_redeemed', 'amount_tl', 'journal_entry_id', 'redeemed_at', 'paid_at');

create function kaf_withdrawal_status_guard() returns trigger
language plpgsql as $$
begin
  if old.status = new.status then
    if old.status <> 'talep_edildi' then
      raise exception 'KAF: çekim talebi bu aşamada değiştirilemez' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if not (
    (old.status = 'talep_edildi' and new.status in ('onaylandi', 'reddedildi', 'iptal')) or
    -- Onaylanmış ama itfa edilememiş talep (ör. gün sonu değeri istenen tutarın altında kaldı) gerekçeyle reddedilebilir.
    (old.status = 'onaylandi' and new.status in ('itfa_edildi', 'reddedildi')) or
    (old.status = 'itfa_edildi' and new.status = 'odendi')
  ) then
    raise exception 'KAF: çekim durumu % → % geçişi yapılamaz', old.status, new.status using errcode = 'P0001';
  end if;
  -- Onay bilgileri bir kez yazılır; itfa sonucu bir kez yazılır.
  if old.status <> 'talep_edildi' and (old.approved_by, old.nav_date) is distinct from (new.approved_by, new.nav_date) then
    raise exception 'KAF: çekim onayı değiştirilemez' using errcode = 'P0001';
  end if;
  if old.status in ('itfa_edildi', 'odendi') and (old.amount_tl, old.units_redeemed, old.journal_entry_id) is distinct from (new.amount_tl, new.units_redeemed, new.journal_entry_id) then
    raise exception 'KAF: itfa sonucu değiştirilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger withdrawal_requests_status_guard before update on withdrawal_requests
  for each row execute function kaf_withdrawal_status_guard();
create trigger withdrawal_requests_no_truncate before truncate on withdrawal_requests execute function kaf_forbid_change();

-- Kişi kendi çekimini onaylayamaz (üye olarak talep eden kişi = onaylayan olamaz).
create function kaf_withdrawal_no_self() returns trigger
language plpgsql as $$
begin
  if new.approved_by is not null and exists (select 1 from members m where m.id = new.member_id and m.user_id = new.approved_by) then
    raise exception 'KAF: kişi kendi çekim talebini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger withdrawal_requests_no_self before insert or update on withdrawal_requests
  for each row execute function kaf_withdrawal_no_self();

-- İtfa edilen birimlerin bağlantısı.
alter table unit_transactions add column withdrawal_request_id uuid unique references withdrawal_requests(id);
alter table unit_transactions add constraint unit_transactions_itfa_link check ((kind = 'itfa') = (withdrawal_request_id is not null));

-- Üyeye ödeme (bir çekim birden çok ödemeyle kapanabilir). Çift onay: giren ≠ onaylayan.
create table payouts (
  id              uuid primary key default gen_random_uuid(),
  withdrawal_request_id uuid not null references withdrawal_requests(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  amount          numeric(24, 8) not null check (amount > 0 and amount = round(amount, 2)),
  value_date      date not null,
  bank_reference  text check (bank_reference is null or length(bank_reference) <= 120),
  evidence_file_id uuid references files(id),
  note            text check (note is null or length(note) <= 1000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger payouts_update_only before update or delete on payouts
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger payouts_approval before update on payouts
  for each row execute function kaf_double_approval_guard('payout', 'created_by', 'onay_bekliyor', 'uygulandi');
create trigger payouts_no_truncate before truncate on payouts execute function kaf_forbid_change();

-- Ödemeler toplamı itfa edilen tutarı aşamaz (veritabanı denetimi).
create function kaf_payout_total_guard() returns trigger
language plpgsql as $$
declare
  due numeric;
  paid numeric;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'onay_bekliyor' or new.journal_entry_id is not null then
      raise exception 'KAF: ödeme onay bekleyen olarak girilir' using errcode = 'P0001';
    end if;
    if not exists (select 1 from withdrawal_requests w where w.id = new.withdrawal_request_id and w.status = 'itfa_edildi') then
      raise exception 'KAF: ödeme yalnızca itfa edilmiş ve ödenmemiş çekime girilebilir' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if new.status <> 'uygulandi' then return new; end if;
  select amount_tl into due from withdrawal_requests where id = new.withdrawal_request_id;
  select coalesce(sum(amount), 0) into paid from payouts where withdrawal_request_id = new.withdrawal_request_id and status = 'uygulandi' and id <> new.id;
  if due is null or paid + new.amount > due then
    raise exception 'KAF: ödemeler toplamı itfa edilen tutarı aşamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger payouts_total_guard before insert or update on payouts for each row execute function kaf_payout_total_guard();

-- Nakit yetmediğinde planlanan varlık satışları.
create table asset_sale_plans (
  id              uuid primary key default gen_random_uuid(),
  withdrawal_request_id uuid references withdrawal_requests(id),
  custody_account_id uuid not null references custody_accounts(id),
  physical_gold_type_id uuid references physical_gold_types(id),
  planned_quantity numeric(38, 18) not null check (planned_quantity > 0),
  note            text check (note is null or length(note) <= 1000),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'planlandi' check (status in ('planlandi', 'gerceklesti', 'iptal')),
  trade_id        uuid references trades(id),
  closed_at       timestamptz,
  check ((status = 'gerceklesti') = (trade_id is not null))
);
create trigger asset_sale_plans_update_only before update or delete on asset_sale_plans
  for each row execute function kaf_update_only('status', 'trade_id', 'closed_at');
create trigger asset_sale_plans_no_truncate before truncate on asset_sale_plans execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Giderler ve gelirler (çift onay)
-- ---------------------------------------------------------------------------

create table expenses (
  id              uuid primary key default gen_random_uuid(),
  expense_date    date not null,
  amount          numeric(24, 8) not null check (amount > 0 and amount = round(amount, 2)),
  ledger_account_id uuid not null references ledger_accounts(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  description     text not null check (length(btrim(description)) between 3 and 500),
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger expenses_update_only before update or delete on expenses
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger expenses_approval before update on expenses
  for each row execute function kaf_double_approval_guard('expense', 'created_by', 'onay_bekliyor', 'uygulandi');
create trigger expenses_no_truncate before truncate on expenses execute function kaf_forbid_change();

create table incomes (
  id              uuid primary key default gen_random_uuid(),
  income_date     date not null,
  amount          numeric(24, 8) not null check (amount > 0 and amount = round(amount, 2)),
  cash_custody_account_id uuid not null references custody_accounts(id),
  description     text not null check (length(btrim(description)) between 3 and 500),
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger incomes_update_only before update or delete on incomes
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');
create trigger incomes_approval before update on incomes
  for each row execute function kaf_double_approval_guard('income', 'created_by', 'onay_bekliyor', 'uygulandi');
create trigger incomes_no_truncate before truncate on incomes execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Banka ekstresi
-- ---------------------------------------------------------------------------

create table bank_statements (
  id              uuid primary key default gen_random_uuid(),
  custody_account_id uuid not null references custody_accounts(id),
  file_id         uuid not null references files(id),
  file_sha256     bytea not null,
  format          text not null check (length(format) <= 40),
  period_start    date not null,
  period_end      date not null,
  closing_balance numeric(24, 8),
  line_count      int not null check (line_count >= 0),
  uploaded_by     uuid not null references users(id),
  uploaded_at     timestamptz not null default now(),
  check (period_end >= period_start),
  unique (custody_account_id, file_sha256)
);
create trigger bank_statements_immutable before update or delete on bank_statements for each row execute function kaf_forbid_change();
create trigger bank_statements_no_truncate before truncate on bank_statements execute function kaf_forbid_change();

create table statement_lines (
  id              uuid primary key default gen_random_uuid(),
  statement_id    uuid not null references bank_statements(id),
  custody_account_id uuid not null references custody_accounts(id),
  line_no         int not null,
  booking_date    date not null,
  value_date      date not null,
  -- Hesaba giriş pozitif, çıkış negatif.
  amount          numeric(24, 8) not null check (amount <> 0),
  description     text not null,
  balance         numeric(24, 8),
  -- Aynı hareket farklı ekstrelerde tekrar gelirse tanınır.
  line_hash       bytea not null,
  duplicate_of    uuid references statement_lines(id),
  unique (statement_id, line_no)
);
create unique index statement_lines_unique_hash on statement_lines (custody_account_id, line_hash) where duplicate_of is null;
create trigger statement_lines_immutable before update or delete on statement_lines for each row execute function kaf_forbid_change();
create trigger statement_lines_no_truncate before truncate on statement_lines execute function kaf_forbid_change();

-- Ekstre satırı ↔ kayıt eşleşmesi. Bir satır en fazla bir kayıtla, bir kayıt en fazla bir satırla eşleşir.
create table statement_matches (
  id              uuid primary key default gen_random_uuid(),
  statement_line_id uuid not null unique references statement_lines(id),
  target_type     text not null check (target_type in ('deposit_notice', 'payout', 'expense', 'income', 'trade', 'tanimsiz')),
  target_id       uuid,
  automatic       boolean not null,
  matched_by      uuid references users(id),
  matched_at      timestamptz not null default now(),
  -- Tanımsız giriş için yazılan defter kaydı
  journal_entry_id uuid references journal_entries(id),
  check (automatic or matched_by is not null),
  check ((target_type = 'tanimsiz') = (target_id is null))
);
create unique index statement_matches_target on statement_matches (target_type, target_id) where target_id is not null;
-- Bir satırın en fazla bir "tanımsız giriş" kaydı ve en fazla bir gerçek eşleşmesi olur.
alter table statement_matches drop constraint statement_matches_statement_line_id_key;
create unique index statement_matches_line_real on statement_matches (statement_line_id) where target_type <> 'tanimsiz';
create unique index statement_matches_line_tanimsiz on statement_matches (statement_line_id) where target_type = 'tanimsiz';
create trigger statement_matches_immutable before update or delete on statement_matches for each row execute function kaf_forbid_change();
create trigger statement_matches_no_truncate before truncate on statement_matches execute function kaf_forbid_change();

-- Tanımsız girişler sonradan bir bildirimle eşleşince kapanır (bildirim, aynı ekstre satırına bağlanır).
alter table deposit_confirmations add column statement_line_id uuid unique references statement_lines(id);
alter table incomes add column statement_line_id uuid unique references statement_lines(id);

create table review_items (
  id              uuid primary key default gen_random_uuid(),
  statement_line_id uuid not null references statement_lines(id),
  reason          text not null check (reason in ('eslesmedi', 'mukerrer', 'tanimsiz_giris', 'tutar_farkli')),
  detail          text,
  created_at      timestamptz not null default now(),
  resolved_at     timestamptz,
  resolved_by     uuid references users(id),
  resolution      text,
  check ((resolved_at is null) = (resolved_by is null)),
  check (resolved_at is null or length(btrim(coalesce(resolution, ''))) >= 3)
);
create unique index review_items_one_open on review_items (statement_line_id) where resolved_at is null;
create trigger review_items_close_only before update or delete on review_items
  for each row execute function kaf_close_only('resolved_at', 'resolved_by', 'resolution');
create trigger review_items_no_truncate before truncate on review_items execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- İşlem başına üst limitler (kullanıcı kararı, 2026-12-01) ve 24 saat kuralı
-- ---------------------------------------------------------------------------

create table approval_policies (
  id              uuid primary key default gen_random_uuid(),
  tx_type         text not null check (tx_type in ('odeme', 'gider', 'alim_satim')),
  max_amount      numeric(24, 8) not null check (max_amount > 0),
  effective_at    timestamptz not null,
  reason          text not null check (length(btrim(reason)) >= 3),
  created_by      uuid references users(id),
  created_at      timestamptz not null default now(),
  -- Değişiklik en erken kayıttan 24 saat sonra yürürlüğe girer (kurucu kayıtlar hariç: created_by boş).
  check (created_by is null or effective_at >= created_at + interval '24 hours')
);
create index approval_policies_lookup on approval_policies (tx_type, effective_at desc);
create trigger approval_policies_immutable before update or delete on approval_policies for each row execute function kaf_forbid_change();
create trigger approval_policies_no_truncate before truncate on approval_policies execute function kaf_forbid_change();

-- Uygulama rolü kaydedeni boş (anında geçerli) limit yazamaz: 24 saat kuralı yalnızca kuruluş kayıtlarında aşılmaz.
create function kaf_policy_insert_guard() returns trigger
language plpgsql as $$
begin
  if new.created_by is null and current_user = 'kaf_app' then
    raise exception 'KAF: limit değişikliği kaydedenle ve 24 saat beklemeyle yapılır' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger approval_policies_insert_guard before insert on approval_policies for each row execute function kaf_policy_insert_guard();

-- Başlangıç limitleri (kullanıcı kararı, 2026-12-01): üyeye ödeme 5.000 TL, alım-satım 10.000 TL, gider 1.000 TL.
insert into approval_policies (tx_type, max_amount, effective_at, reason, created_by, created_at) values
  ('odeme', 5000, '2026-01-01 00:00:00+03', 'Kuruluş kararı: üyeye ödemede işlem başına üst limit', null, '2026-01-01 00:00:00+03'),
  ('alim_satim', 10000, '2026-01-01 00:00:00+03', 'Kuruluş kararı: altın/döviz alım-satımında işlem başına üst limit', null, '2026-01-01 00:00:00+03'),
  ('gider', 1000, '2026-01-01 00:00:00+03', 'Kuruluş kararı: giderde işlem başına üst limit', null, '2026-01-01 00:00:00+03');

-- ---------------------------------------------------------------------------
-- Yetkiler
-- ---------------------------------------------------------------------------

grant select, insert on physical_gold_types, physical_gold_rates, physical_counts, physical_count_lines, withdrawal_requests, payouts,
  asset_sale_plans, expenses, incomes, bank_statements, statement_lines, statement_matches, review_items, approval_policies to kaf_app;
grant update on physical_gold_types, physical_gold_rates, physical_counts, withdrawal_requests, payouts, asset_sale_plans,
  expenses, incomes, review_items to kaf_app;
grant usage, select on all sequences in schema public to kaf_app;
