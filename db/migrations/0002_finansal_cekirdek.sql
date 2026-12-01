-- KAF Aşama 2: finansal çekirdek.
-- Defter (çift taraflı), varlık hesapları ve sahiplik geçmişi, fiyatlar, NAV ve birimler,
-- para yatırma bildirimleri, altın/döviz alım-satımı (çift onay), dosyalar.
-- Para tutarları NUMERIC(24,8), miktar/birim/fiyatlar NUMERIC(38,18). Kayan noktalı sayı kullanılmaz.

-- ---------------------------------------------------------------------------
-- Dosyalar (dekont, fiyat ekran görüntüsü, sahiplik belgesi). İçerik diskte şifreli durur.
-- ---------------------------------------------------------------------------

create table files (
  id              uuid primary key default gen_random_uuid(),
  storage_key     text not null unique,
  sha256          bytea not null,
  mime_type       text not null check (mime_type in ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes      int not null check (size_bytes > 0 and size_bytes <= 10485760),
  original_name   text not null check (length(original_name) <= 200),
  purpose         text not null check (purpose in ('dekont', 'fiyat_belgesi', 'sahiplik_belgesi', 'islem_belgesi')),
  uploaded_by     uuid not null references users(id),
  uploaded_at     timestamptz not null default now(),
  scan_status     text not null default 'taranmadi' check (scan_status in ('taranmadi', 'temiz', 'zararli'))
);
create trigger files_immutable before update or delete on files for each row execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Varlık türleri, kurumlar ve saklama hesapları
-- ---------------------------------------------------------------------------

create table asset_types (
  code            text primary key check (code ~ '^[A-Z_]{2,20}$'),
  name            text not null,
  unit            text not null check (unit in ('TRY', 'USD', 'EUR', 'gram')),
  -- Banka hesabında tutarların kaç ondalıkla girileceği (TL/USD/EUR: 2, gram: 4)
  input_decimals  int not null check (input_decimals between 0 and 8)
);
insert into asset_types (code, name, unit, input_decimals) values
  ('TRY', 'Türk lirası', 'TRY', 2),
  ('USD', 'Amerikan doları', 'USD', 2),
  ('EUR', 'Euro', 'EUR', 2),
  ('XAU_BANKA', 'Banka altını (gram)', 'gram', 4),
  ('XAU_YATIRIM', 'Yatırım hesabı altını (gram)', 'gram', 4);

create table institutions (
  id              uuid primary key default gen_random_uuid(),
  name            text not null unique check (length(btrim(name)) between 2 and 120),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now()
);
create trigger institutions_no_delete before delete on institutions for each row execute function kaf_forbid_delete();

create table custody_accounts (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (length(btrim(name)) between 2 and 120),
  institution_id  uuid not null references institutions(id),
  asset_type      text not null references asset_types(code),
  account_ref     text check (account_ref is null or length(account_ref) <= 64),
  location        text check (location is null or length(location) <= 200),
  opened_at       timestamptz not null default now(),
  created_by      uuid not null references users(id),
  closed_at       timestamptz,
  closed_by       uuid references users(id)
);
create unique index custody_accounts_name_uq on custody_accounts (lower(name));
create trigger custody_accounts_close_only before update or delete on custody_accounts
  for each row execute function kaf_close_only('closed_at', 'closed_by');

-- Hesabın hukuki sahip(ler)i. Tarihçeli: sahiplik değişince eski satır kapanır, yenisi eklenir.
create table account_holders (
  id              uuid primary key default gen_random_uuid(),
  custody_account_id uuid not null references custody_accounts(id),
  holder_type     text not null check (holder_type in ('kisi', 'tuzel_kisi')),
  member_id       uuid references members(id),
  holder_name     text not null check (length(btrim(holder_name)) between 2 and 160),
  holder_role     text not null check (holder_role in ('asil_sahip', 'ortak_sahip', 'yetkili_vekil')),
  document_file_id uuid references files(id),
  note            text check (note is null or length(note) <= 1000),
  valid_from      timestamptz not null default now(),
  valid_to        timestamptz,
  created_by      uuid not null references users(id),
  ended_by        uuid references users(id),
  end_reason      text,
  check (holder_type = 'kisi' or member_id is null)
);
create trigger account_holders_close_only before update or delete on account_holders
  for each row execute function kaf_close_only('valid_to', 'ended_by', 'end_reason');

-- Varlığın KAF adına nasıl tutulduğu (ör. "üye adına, KAF adına emaneten").
create table holding_arrangements (
  id              uuid primary key default gen_random_uuid(),
  custody_account_id uuid not null references custody_accounts(id),
  description     text not null check (length(btrim(description)) between 5 and 2000),
  document_file_id uuid references files(id),
  valid_from      timestamptz not null default now(),
  valid_to        timestamptz,
  created_by      uuid not null references users(id),
  ended_by        uuid references users(id),
  end_reason      text
);
create unique index holding_arrangements_one_current on holding_arrangements (custody_account_id) where valid_to is null;
create trigger holding_arrangements_close_only before update or delete on holding_arrangements
  for each row execute function kaf_close_only('valid_to', 'ended_by', 'end_reason');

-- ---------------------------------------------------------------------------
-- Defter
-- ---------------------------------------------------------------------------

create table ledger_accounts (
  id              uuid primary key default gen_random_uuid(),
  code            text not null unique check (code ~ '^[0-9]{4,8}$'),
  name            text not null,
  kind            text not null check (kind in ('varlik', 'yukumluluk', 'ozkaynak', 'gelir', 'gider')),
  asset_type      text not null references asset_types(code),
  custody_account_id uuid unique references custody_accounts(id),
  created_at      timestamptz not null default now(),
  check (custody_account_id is null or kind = 'varlik'),
  -- Gelir, gider ve özkaynak hesapları TL cinsindendir.
  check (kind in ('varlik', 'yukumluluk') or asset_type = 'TRY')
);
create trigger ledger_accounts_immutable before update or delete on ledger_accounts for each row execute function kaf_forbid_change();

insert into ledger_accounts (code, name, kind, asset_type) values
  ('2001', 'Tanımlanmamış gelen para', 'yukumluluk', 'TRY'),
  ('2101', 'Üyelere ödenecek', 'yukumluluk', 'TRY'),
  ('3001', 'Üye katkıları', 'ozkaynak', 'TRY'),
  ('5001', 'Alım-satım işlem masrafları', 'gider', 'TRY');

-- Her saklama hesabı için defterde bir varlık hesabı otomatik açılır. Uygulama rolü defter hesabı
-- oluşturamaz; bu işlev tablo sahibinin yetkisiyle çalışır.
create sequence ledger_asset_code_seq start 1 maxvalue 999;
create function kaf_custody_ledger_account() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into ledger_accounts (code, name, kind, asset_type, custody_account_id)
  values ('1' || lpad(nextval('ledger_asset_code_seq')::text, 3, '0'), new.name, 'varlik', new.asset_type, new.id);
  return new;
end;
$$;
revoke all on function kaf_custody_ledger_account() from public;
create trigger custody_accounts_ledger after insert on custody_accounts
  for each row execute function kaf_custody_ledger_account();

create table periods (
  month           date primary key check (extract(day from month) = 1),
  status          text not null default 'acik' check (status in ('acik', 'kapanista', 'kapali')),
  created_at      timestamptz not null default now()
);
create trigger periods_no_delete before delete on periods for each row execute function kaf_forbid_delete();

create table journal_entries (
  id              uuid primary key default gen_random_uuid(),
  entry_no        bigserial unique,
  value_date      date not null,
  posted_at       timestamptz not null default now(),
  kind            text not null check (kind in ('katki', 'alim', 'satim', 'ters_kayit')),
  description     text not null check (length(btrim(description)) > 0),
  source_type     text,
  source_id       uuid,
  period_month    date not null references periods(month),
  reverses_entry_id uuid references journal_entries(id),
  created_by      uuid not null references users(id),
  check (period_month = date_trunc('month', value_date)::date)
);
create unique index journal_entries_one_reversal on journal_entries (reverses_entry_id) where reverses_entry_id is not null;
create unique index journal_entries_source on journal_entries (source_type, source_id) where source_id is not null and kind <> 'ters_kayit';

create table journal_lines (
  id              bigserial primary key,
  entry_id        uuid not null references journal_entries(id),
  line_no         int not null,
  account_id      uuid not null references ledger_accounts(id),
  -- Borç pozitif, alacak negatif. Miktar hesabın kendi biriminde, tl_amount TL karşılığında.
  quantity        numeric(38, 18) not null,
  tl_amount       numeric(24, 8) not null,
  price           numeric(38, 18),
  unique (entry_id, line_no),
  check (quantity <> 0 or tl_amount <> 0),
  check (sign(quantity) = sign(tl_amount) or quantity = 0 or tl_amount = 0)
);
create index journal_lines_account on journal_lines (account_id);

create trigger journal_entries_immutable before update or delete on journal_entries for each row execute function kaf_forbid_change();
create trigger journal_entries_no_truncate before truncate on journal_entries execute function kaf_forbid_change();
create trigger journal_lines_immutable before update or delete on journal_lines for each row execute function kaf_forbid_change();
create trigger journal_lines_no_truncate before truncate on journal_lines execute function kaf_forbid_change();

-- Dönem kontrolü: ilgili ay yoksa açık olarak oluşturulur; kapanışta veya kapalı aya kayıt eklenemez.
create function kaf_journal_period_guard() returns trigger
language plpgsql as $$
declare st text;
begin
  new.period_month := date_trunc('month', new.value_date)::date;
  insert into periods (month) values (new.period_month) on conflict do nothing;
  select status into st from periods where month = new.period_month;
  if st <> 'acik' then
    raise exception 'KAF: % dönemi % durumunda; kayıt eklenemez (tarihsel düzeltme süreci gerekir)', new.period_month, st
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger journal_entries_period before insert on journal_entries for each row execute function kaf_journal_period_guard();

-- TL miktarı hesabın birimiyle tutarlı olmalı: TL hesaplarında miktar = TL tutarı.
create function kaf_journal_line_guard() returns trigger
language plpgsql as $$
declare at text;
begin
  select asset_type into at from ledger_accounts where id = new.account_id;
  if at = 'TRY' and new.quantity <> new.tl_amount then
    raise exception 'KAF: TL hesabında miktar ve TL tutarı eşit olmalı' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger journal_lines_unit_guard before insert on journal_lines for each row execute function kaf_journal_line_guard();

-- Her kaydın TL borç ve alacak toplamı eşit olmalı ve en az iki satırı bulunmalı (işlem sonunda denetlenir).
create function kaf_journal_balance_guard() returns trigger
language plpgsql as $$
declare
  e uuid;
  total numeric;
  n int;
begin
  if tg_table_name = 'journal_entries' then e := new.id; else e := new.entry_id; end if;
  select coalesce(sum(tl_amount), 0), count(*) into total, n from journal_lines where entry_id = e;
  if n < 2 then
    raise exception 'KAF: defter kaydı en az iki satır içermeli' using errcode = 'P0001';
  end if;
  if total <> 0 then
    raise exception 'KAF: defter kaydı dengede değil (TL farkı %)', total using errcode = 'P0001';
  end if;
  return null;
end;
$$;
create constraint trigger journal_lines_balanced after insert on journal_lines
  deferrable initially deferred for each row execute function kaf_journal_balance_guard();
create constraint trigger journal_entries_balanced after insert on journal_entries
  deferrable initially deferred for each row execute function kaf_journal_balance_guard();

-- ---------------------------------------------------------------------------
-- Onaylar (çift onay ve ikinci kişi onayı için ortak tablo)
-- ---------------------------------------------------------------------------

create table approvals (
  id              uuid primary key default gen_random_uuid(),
  subject_type    text not null check (subject_type in ('price', 'trade')),
  subject_id      uuid not null,
  subject_created_by uuid not null references users(id),
  approver_id     uuid not null references users(id),
  decision        text not null check (decision in ('onay', 'red')),
  reason          text,
  decided_at      timestamptz not null default now(),
  -- İşlemi oluşturan kişi kendi işlemini onaylayamaz.
  check (approver_id <> subject_created_by),
  check (decision = 'onay' or length(btrim(coalesce(reason, ''))) > 0)
);
create unique index approvals_one_per_person on approvals (subject_type, subject_id, approver_id);
create trigger approvals_immutable before update or delete on approvals for each row execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Fiyatlar
-- ---------------------------------------------------------------------------

create table price_sources (
  id              text primary key,
  name            text not null,
  source_type     text not null check (source_type in ('manuel', 'otomatik', 'banka')),
  reliability_note text not null
);
insert into price_sources (id, name, source_type, reliability_note) values
  ('banka_ekrani', 'Bankanın alış fiyatı (yetkili girer, ekran görüntüsü ile)', 'banka',
   'Değerlemede kullanılır. İkinci kişi onayı gerekir.'),
  ('tcmb', 'TCMB gösterge döviz alış kuru', 'otomatik',
   'Yalnızca karşılaştırma ve uyarı içindir; bankanın vereceği kur değildir.');

-- Piyasaların kapalı olduğu tatil günleri (hafta sonu ayrıca kapalı sayılır).
create table market_holidays (
  day             date primary key,
  description     text not null,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now()
);
create trigger market_holidays_immutable before update or delete on market_holidays for each row execute function kaf_forbid_change();

create table prices (
  id              uuid primary key default gen_random_uuid(),
  asset_type      text not null references asset_types(code) check (asset_type <> 'TRY'),
  price_kind      text not null check (price_kind in ('degerleme_alis', 'gosterge')),
  value           numeric(38, 18) not null check (value > 0),
  -- Fiyatın geçerli olduğu an (ör. banka ekranındaki saat)
  valid_at        timestamptz not null,
  -- Fiyatın İstanbul saatine göre ait olduğu gün
  price_date      date not null,
  source_id       text not null references price_sources(id),
  entered_by      uuid references users(id),
  entered_at      timestamptz not null default now(),
  reason          text,
  evidence_file_id uuid references files(id),
  supersedes_id   uuid references prices(id),
  status          text not null check (status in ('onay_bekliyor', 'onaylandi', 'reddedildi')),
  decided_at      timestamptz,
  check (price_date = (valid_at at time zone 'Europe/Istanbul')::date),
  check (source_id <> 'banka_ekrani' or (entered_by is not null and evidence_file_id is not null and length(btrim(coalesce(reason, ''))) > 0)),
  check (price_kind <> 'degerleme_alis' or source_id = 'banka_ekrani'),
  check ((status = 'onay_bekliyor') = (decided_at is null))
);
create index prices_lookup on prices (asset_type, price_kind, price_date, valid_at desc) where status = 'onaylandi';
-- Yalnızca listelenen sütunlar güncellenebilir; diğerleri ve silme yasak.
create function kaf_update_only() returns trigger
language plpgsql as $$
declare
  o jsonb := to_jsonb(old);
  n jsonb := to_jsonb(new);
  col text;
begin
  if tg_op = 'DELETE' then
    raise exception 'KAF: % tablosundan kayıt silinemez', tg_table_name using errcode = 'P0001';
  end if;
  for col in select jsonb_object_keys(o) loop
    if not (col = any(tg_argv)) and (o -> col) is distinct from (n -> col) then
      raise exception 'KAF: %.% değiştirilemez', tg_table_name, col using errcode = 'P0001';
    end if;
  end loop;
  return new;
end;
$$;
create trigger prices_update_only before update or delete on prices
  for each row execute function kaf_update_only('status', 'decided_at');

-- Fiyat yalnızca bir kez karara bağlanabilir ("onay_bekliyor" → "onaylandi" | "reddedildi").
create function kaf_price_status_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'onay_bekliyor' then
    raise exception 'KAF: karara bağlanmış fiyat değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'onaylandi' and new.source_id = 'banka_ekrani' and not exists (
    select 1 from approvals a where a.subject_type = 'price' and a.subject_id = new.id and a.decision = 'onay'
       and a.approver_id <> new.entered_by
  ) then
    raise exception 'KAF: manuel fiyat ikinci kişi onayı olmadan geçerli olamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger prices_status_guard before update on prices for each row execute function kaf_price_status_guard();

-- ---------------------------------------------------------------------------
-- NAV ve birimler
-- ---------------------------------------------------------------------------

create table nav_snapshots (
  id              uuid primary key default gen_random_uuid(),
  nav_date        date not null unique,
  computed_at     timestamptz not null default now(),
  computed_by     uuid not null references users(id),
  total_assets    numeric(38, 18) not null,
  total_liabilities numeric(38, 18) not null,
  nav             numeric(38, 18) not null,
  units_outstanding numeric(38, 18) not null check (units_outstanding >= 0),
  -- Bilgi amaçlı; hesaplarda yuvarlanmış birim fiyatı değil NAV ve birim sayısı kullanılır.
  unit_price      numeric(38, 18) not null check (unit_price > 0),
  last_entry_no   bigint not null default 0,
  checks          jsonb not null,
  check (nav = total_assets - total_liabilities)
);
create trigger nav_snapshots_immutable before update or delete on nav_snapshots for each row execute function kaf_forbid_change();

create table nav_snapshot_lines (
  id              bigserial primary key,
  snapshot_id     uuid not null references nav_snapshots(id),
  ledger_account_id uuid not null references ledger_accounts(id),
  quantity        numeric(38, 18) not null,
  price_id        uuid references prices(id),
  price           numeric(38, 18) not null,
  value           numeric(38, 18) not null
);
create trigger nav_snapshot_lines_immutable before update or delete on nav_snapshot_lines for each row execute function kaf_forbid_change();

create table unit_transactions (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  effective_date  date not null,
  units_delta     numeric(38, 18) not null check (units_delta <> 0),
  nav_snapshot_id uuid not null references nav_snapshots(id),
  journal_entry_id uuid not null references journal_entries(id),
  kind            text not null check (kind in ('ihrac', 'itfa')),
  created_at      timestamptz not null default now(),
  check ((kind = 'ihrac') = (units_delta > 0))
);
create trigger unit_transactions_immutable before update or delete on unit_transactions for each row execute function kaf_forbid_change();
create trigger unit_transactions_no_truncate before truncate on unit_transactions execute function kaf_forbid_change();

-- Her katkının ayrı edinim kaydı.
create table unit_lots (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  deposit_notice_id uuid not null unique,
  unit_transaction_id uuid not null unique references unit_transactions(id),
  acquired_date   date not null,
  amount_tl       numeric(24, 8) not null check (amount_tl > 0),
  units           numeric(38, 18) not null check (units > 0),
  nav_snapshot_id uuid not null references nav_snapshots(id),
  -- Birime dönüşmeyen, fonda kalan çok küçük yuvarlama farkı (TL)
  rounding_remainder_tl numeric(38, 18) not null check (rounding_remainder_tl >= 0),
  created_at      timestamptz not null default now()
);
create trigger unit_lots_immutable before update or delete on unit_lots for each row execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Para yatırma
-- ---------------------------------------------------------------------------

create table deposit_notices (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  reference_code  text not null unique check (reference_code ~ '^KAF-[0-9A-Z]{4}-[0-9A-Z]{4}$'),
  custody_account_id uuid not null references custody_accounts(id),
  declared_amount numeric(24, 8) not null check (declared_amount > 0),
  declared_date   date not null,
  note            text check (note is null or length(note) <= 1000),
  receipt_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'bildirildi'
                  check (status in ('bildirildi', 'onaylandi', 'birime_donustu', 'reddedildi', 'iptal'))
);
create index deposit_notices_member on deposit_notices (member_id, created_at desc);
create trigger deposit_notices_no_delete before delete on deposit_notices for each row execute function kaf_forbid_delete();
alter table unit_lots add foreign key (deposit_notice_id) references deposit_notices(id);

-- Bildirime yalnızca bir kez dekont eklenebilir ve durum yalnızca ileri gidebilir.
create function kaf_deposit_notice_guard() returns trigger
language plpgsql as $$
begin
  if old.member_id <> new.member_id or old.reference_code <> new.reference_code
     or old.custody_account_id <> new.custody_account_id or old.declared_amount <> new.declared_amount
     or old.declared_date <> new.declared_date or old.created_by <> new.created_by or old.created_at <> new.created_at
     or old.note is distinct from new.note then
    raise exception 'KAF: para yatırma bildiriminin içeriği değiştirilemez' using errcode = 'P0001';
  end if;
  if old.receipt_file_id is not null and old.receipt_file_id is distinct from new.receipt_file_id then
    raise exception 'KAF: yüklenmiş dekont değiştirilemez' using errcode = 'P0001';
  end if;
  if old.status <> new.status and not (
       (old.status = 'bildirildi' and new.status in ('onaylandi', 'reddedildi', 'iptal'))
    or (old.status = 'onaylandi' and new.status = 'birime_donustu')) then
    raise exception 'KAF: bildirim durumu % → % geçişi yapılamaz', old.status, new.status using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger deposit_notices_guard before update on deposit_notices for each row execute function kaf_deposit_notice_guard();

-- Banka hareketiyle doğrulama: gerçek valör tarihi ve gerçek tutar.
create table deposit_confirmations (
  id              uuid primary key default gen_random_uuid(),
  deposit_notice_id uuid not null unique references deposit_notices(id),
  decision        text not null check (decision in ('onay', 'red')),
  value_date      date,
  actual_amount   numeric(24, 8),
  bank_reference  text check (bank_reference is null or length(bank_reference) <= 120),
  reason          text,
  decided_by      uuid not null references users(id),
  decided_at      timestamptz not null default now(),
  check (decision = 'red' or (value_date is not null and actual_amount > 0)),
  check (decision = 'onay' or length(btrim(coalesce(reason, ''))) > 0)
);
create trigger deposit_confirmations_immutable before update or delete on deposit_confirmations for each row execute function kaf_forbid_change();

-- Üye kendi para yatırma bildirimini onaylayamaz.
create function kaf_deposit_no_self_confirm() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from deposit_notices d join members m on m.id = d.member_id
              where d.id = new.deposit_notice_id and (m.user_id = new.decided_by or d.created_by = new.decided_by)) then
    raise exception 'KAF: kişi kendi para yatırma bildirimini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger deposit_confirmations_no_self before insert on deposit_confirmations
  for each row execute function kaf_deposit_no_self_confirm();

-- ---------------------------------------------------------------------------
-- Altın / döviz alım-satımı (çift onay)
-- ---------------------------------------------------------------------------

create table trades (
  id              uuid primary key default gen_random_uuid(),
  side            text not null check (side in ('alim', 'satim')),
  asset_custody_account_id uuid not null references custody_accounts(id),
  cash_custody_account_id uuid not null references custody_accounts(id),
  quantity        numeric(38, 18) not null check (quantity > 0),
  -- Masraf hariç işlem tutarı (TL)
  gross_amount    numeric(24, 8) not null check (gross_amount > 0),
  fee_amount      numeric(24, 8) not null default 0 check (fee_amount >= 0),
  value_date      date not null,
  note            text check (note is null or length(note) <= 1000),
  evidence_file_id uuid references files(id),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  status          text not null default 'onay_bekliyor' check (status in ('onay_bekliyor', 'uygulandi', 'reddedildi', 'iptal')),
  journal_entry_id uuid references journal_entries(id),
  decided_at      timestamptz,
  check (asset_custody_account_id <> cash_custody_account_id),
  check ((status = 'uygulandi') = (journal_entry_id is not null))
);
create trigger trades_update_only before update or delete on trades
  for each row execute function kaf_update_only('status', 'journal_entry_id', 'decided_at');

-- Alım-satım ancak oluşturan dışında bir yetkilinin onayıyla deftere yazılabilir.
create function kaf_trade_apply_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'onay_bekliyor' then
    raise exception 'KAF: sonuçlanmış işlem değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'uygulandi' and not exists (
    select 1 from approvals a where a.subject_type = 'trade' and a.subject_id = new.id and a.decision = 'onay'
       and a.approver_id <> new.created_by
  ) then
    raise exception 'KAF: çift onay gereken işlem ikinci yetkilinin onayı olmadan uygulanamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger trades_apply_guard before update on trades for each row execute function kaf_trade_apply_guard();

-- Tablo sahibi dahil kimse finansal tabloları toptan boşaltamaz.
create trigger files_no_truncate before truncate on files execute function kaf_forbid_change();
create trigger custody_accounts_no_truncate before truncate on custody_accounts execute function kaf_forbid_change();
create trigger account_holders_no_truncate before truncate on account_holders execute function kaf_forbid_change();
create trigger holding_arrangements_no_truncate before truncate on holding_arrangements execute function kaf_forbid_change();
create trigger ledger_accounts_no_truncate before truncate on ledger_accounts execute function kaf_forbid_change();
create trigger approvals_no_truncate before truncate on approvals execute function kaf_forbid_change();
create trigger prices_no_truncate before truncate on prices execute function kaf_forbid_change();
create trigger nav_snapshots_no_truncate before truncate on nav_snapshots execute function kaf_forbid_change();
create trigger nav_snapshot_lines_no_truncate before truncate on nav_snapshot_lines execute function kaf_forbid_change();
create trigger unit_lots_no_truncate before truncate on unit_lots execute function kaf_forbid_change();
create trigger deposit_notices_no_truncate before truncate on deposit_notices execute function kaf_forbid_change();
create trigger deposit_confirmations_no_truncate before truncate on deposit_confirmations execute function kaf_forbid_change();
create trigger trades_no_truncate before truncate on trades execute function kaf_forbid_change();
create trigger market_holidays_no_truncate before truncate on market_holidays execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Uygulama rolünün yetkileri
-- ---------------------------------------------------------------------------

grant select, insert on files, asset_types, institutions, custody_accounts, account_holders, holding_arrangements,
  ledger_accounts, periods, journal_entries, journal_lines, approvals, price_sources, market_holidays, prices,
  nav_snapshots, nav_snapshot_lines, unit_transactions, unit_lots, deposit_notices, deposit_confirmations, trades to kaf_app;
grant update on custody_accounts, account_holders, holding_arrangements, prices, deposit_notices, trades to kaf_app;
-- Varlık türleri ve fiyat kaynakları yalnızca göçlerle eklenir. Dönem durumu Aşama 5'te kapanış süreciyle değişecek;
-- o zamana kadar uygulama dönemi kapatamaz.
revoke insert on asset_types, price_sources, ledger_accounts from kaf_app;
grant usage, select on all sequences in schema public to kaf_app;
