-- Aşama 5: aylık rapor, üye onayı/reddi, yeniden sunma, PDF arşivi ve dönem kilidi.
-- Kurallar: talimat Madde 19; Madde 16 kullanıcı kararı (2026-12-01): cevap süresi 14 gün, süre dolunca
-- cevap vermeyen üye onaylamış sayılır. Süre ve kural rapor sunulurken rapora yazılır; sonradan değişse
-- bile sunulmuş raporlar etkilenmez.

alter table files drop constraint files_purpose_check;
alter table files add constraint files_purpose_check check (purpose in ('dekont', 'fiyat_belgesi', 'sahiplik_belgesi', 'islem_belgesi', 'ekstre',
  'gider_belgesi', 'odeme_belgesi', 'yatirim_belgesi', 'duzeltme_belgesi', 'aylik_rapor'));

-- ---------------------------------------------------------------------------
-- Aylık rapor (her sunuş yeni bir sürümdür; eski sürümler ve ret gerekçeleri saklanır)
-- ---------------------------------------------------------------------------

create table monthly_reports (
  id              uuid primary key default gen_random_uuid(),
  month           date not null references periods(month),
  version         int not null check (version >= 1),
  status          text not null default 'sunuldu' check (status in ('sunuldu', 'reddedildi', 'geri_cekildi', 'onaylandi')),
  -- Raporun bütün rakamları (sunulduğu andaki hâli). PDF ve ekran bu veriden üretilir.
  data            jsonb not null,
  data_sha256     bytea not null check (length(data_sha256) = 32),
  nav_snapshot_id uuid not null references nav_snapshots(id),
  -- Sunulan raporun PDF'i ve dönem kapanınca onay listesiyle birlikte arşivlenen PDF.
  pdf_file_id     uuid not null references files(id),
  archive_file_id uuid references files(id),
  submitted_by    uuid not null references users(id),
  submitted_at    timestamptz not null,
  respond_by      timestamptz not null,
  silence_counts  boolean not null,
  decided_at      timestamptz,
  withdraw_reason text check (withdraw_reason is null or length(btrim(withdraw_reason)) >= 3),
  unique (month, version),
  check (respond_by > submitted_at),
  check ((status = 'sunuldu') = (decided_at is null)),
  check ((status = 'geri_cekildi') = (withdraw_reason is not null)),
  check ((status = 'onaylandi') = (archive_file_id is not null))
);
create unique index monthly_reports_one_live on monthly_reports (month) where status in ('sunuldu', 'onaylandi');
create trigger monthly_reports_update_only before update or delete on monthly_reports
  for each row execute function kaf_update_only('status', 'decided_at', 'withdraw_reason', 'archive_file_id');
create trigger monthly_reports_no_truncate before truncate on monthly_reports execute function kaf_forbid_change();

-- Cevap verecek üyeler: rapor sunulduğu anda aktif olan üyeler (sonradan eklenmez; ayrılan veya vefat eden çıkarılır).
create table report_responders (
  report_id       uuid not null references monthly_reports(id),
  member_id       uuid not null references members(id),
  removed_at      timestamptz,
  removed_reason  text,
  primary key (report_id, member_id),
  check ((removed_at is null) = (removed_reason is null))
);
create trigger report_responders_close_only before update or delete on report_responders
  for each row execute function kaf_close_only('removed_at', 'removed_reason');
create trigger report_responders_no_truncate before truncate on report_responders execute function kaf_forbid_change();

create function kaf_report_responder_guard() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from monthly_reports r where r.id = new.report_id and r.status = 'sunuldu') then
    raise exception 'KAF: karara bağlanmış raporun cevap listesi değiştirilemez' using errcode = 'P0001';
  end if;
  if exists (select 1 from report_responses x where x.report_id = new.report_id) then
    raise exception 'KAF: cevap verilmeye başlanan raporun listesine üye eklenemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Cevaplar değiştirilemez. "sessiz_onay": süre dolunca cevap vermeyen üyenin onaylamış sayılması (Madde 16).
create table report_responses (
  report_id       uuid not null references monthly_reports(id),
  member_id       uuid not null references members(id),
  decision        text not null check (decision in ('onay', 'red', 'sessiz_onay')),
  reason          text check (reason is null or length(reason) <= 2000),
  responded_at    timestamptz not null,
  recorded_by     uuid not null references users(id),
  primary key (report_id, member_id),
  check (decision <> 'red' or length(btrim(coalesce(reason, ''))) >= 3)
);
create trigger report_responses_immutable before update or delete on report_responses for each row execute function kaf_forbid_change();
create trigger report_responses_no_truncate before truncate on report_responses execute function kaf_forbid_change();
create trigger report_responders_insert_guard before insert on report_responders for each row execute function kaf_report_responder_guard();

create function kaf_report_response_guard() returns trigger
language plpgsql as $$
declare r monthly_reports%rowtype;
begin
  select * into r from monthly_reports where id = new.report_id;
  if r.status <> 'sunuldu' or new.responded_at < r.submitted_at then
    raise exception 'KAF: rapor cevaba açık değil' using errcode = 'P0001';
  end if;
  if not exists (select 1 from report_responders v where v.report_id = new.report_id and v.member_id = new.member_id and v.removed_at is null) then
    raise exception 'KAF: üye bu raporun cevap listesinde değil' using errcode = 'P0001';
  end if;
  if new.decision = 'sessiz_onay' then
    if not r.silence_counts or new.responded_at < r.respond_by then
      raise exception 'KAF: sessizlik ancak cevap süresi dolduktan sonra ve kural izin veriyorsa onay sayılır' using errcode = 'P0001';
    end if;
  else
    if new.responded_at > r.respond_by then
      raise exception 'KAF: cevap süresi doldu' using errcode = 'P0001';
    end if;
    if not exists (select 1 from members m where m.id = new.member_id and m.user_id = new.recorded_by) then
      raise exception 'KAF: rapor yalnızca üyenin kendi hesabıyla onaylanır veya reddedilir' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger report_responses_guard before insert on report_responses for each row execute function kaf_report_response_guard();

-- Rapor durumu: "onaylandi" yalnızca listedeki herkes onay verdiyse (veya süre sonunda onay sayıldıysa), "reddedildi" yalnızca gerekçeli ret varsa.
create function kaf_report_status_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'sunuldu' and (old.status, old.decided_at, old.withdraw_reason, old.archive_file_id) is distinct from (new.status, new.decided_at, new.withdraw_reason, new.archive_file_id) then
    raise exception 'KAF: karara bağlanmış rapor değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'onaylandi' and old.status = 'sunuldu' then
    if not exists (select 1 from report_responders v where v.report_id = new.id and v.removed_at is null) or exists (
      select 1 from report_responders v
       where v.report_id = new.id and v.removed_at is null
         and not exists (select 1 from report_responses x where x.report_id = v.report_id and x.member_id = v.member_id and x.decision in ('onay', 'sessiz_onay'))
    ) then
      raise exception 'KAF: bütün üyelerin onayı olmadan rapor onaylanamaz' using errcode = 'P0001';
    end if;
  end if;
  if new.status = 'reddedildi' and old.status = 'sunuldu'
     and not exists (select 1 from report_responses x where x.report_id = new.id and x.decision = 'red') then
    raise exception 'KAF: gerekçeli ret olmadan rapor reddedilmiş sayılamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger monthly_reports_status_guard before update on monthly_reports for each row execute function kaf_report_status_guard();

-- Yeni sürüm yalnızca o ayın dönemi açıkken ve önceki aylar kapalıyken sunulur.
create function kaf_report_insert_guard() returns trigger
language plpgsql as $$
begin
  if new.status <> 'sunuldu' then
    raise exception 'KAF: rapor sunulmuş olarak eklenir' using errcode = 'P0001';
  end if;
  if exists (select 1 from periods p where p.month < new.month and p.status <> 'kapali') then
    raise exception 'KAF: önceki aylar kapanmadan bu ayın raporu sunulamaz' using errcode = 'P0001';
  end if;
  if not exists (select 1 from nav_snapshots s where s.id = new.nav_snapshot_id
                  and s.nav_date = (new.month + interval '1 month' - interval '1 day')::date) then
    raise exception 'KAF: rapor ay sonunun kesinleşmiş NAV kaydına dayanmalı' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger monthly_reports_insert_guard before insert on monthly_reports for each row execute function kaf_report_insert_guard();

-- ---------------------------------------------------------------------------
-- Dönem kilidi
-- ---------------------------------------------------------------------------

alter table periods add column closed_at timestamptz;
alter table periods add column closed_by uuid references users(id);
alter table periods add column report_id uuid references monthly_reports(id);
alter table periods add constraint periods_closed check ((status = 'kapali') = (closed_at is not null and closed_by is not null and report_id is not null));

-- acik → kapanista: o ay için sunulmuş rapor var. kapanista → acik: rapor reddedildi veya geri çekildi.
-- kapanista → kapali: onaylanmış rapor. Kapalı dönem bir daha açılmaz (düzeltme tarihsel düzeltme sürecindedir).
create function kaf_period_status_guard() returns trigger
language plpgsql as $$
begin
  if old.month <> new.month or old.created_at <> new.created_at then
    raise exception 'KAF: dönem kaydı değiştirilemez' using errcode = 'P0001';
  end if;
  if old.status = 'kapali' then
    raise exception 'KAF: kapalı dönem değiştirilemez' using errcode = 'P0001';
  end if;
  if old.status = new.status then
    if (old.closed_at, old.closed_by, old.report_id) is distinct from (new.closed_at, new.closed_by, new.report_id) then
      raise exception 'KAF: dönem kapanış bilgisi yalnızca kapanışta yazılır' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if old.status = 'acik' and new.status = 'kapanista' then
    if not exists (select 1 from monthly_reports r where r.month = new.month and r.status = 'sunuldu') then
      raise exception 'KAF: sunulmuş rapor olmadan dönem kapanışa alınamaz' using errcode = 'P0001';
    end if;
  elsif old.status = 'kapanista' and new.status = 'acik' then
    if exists (select 1 from monthly_reports r where r.month = new.month and r.status in ('sunuldu', 'onaylandi')) then
      raise exception 'KAF: rapor reddedilmeden veya geri çekilmeden dönem yeniden açılamaz' using errcode = 'P0001';
    end if;
  elsif old.status = 'kapanista' and new.status = 'kapali' then
    if not exists (select 1 from monthly_reports r where r.id = new.report_id and r.month = new.month and r.status = 'onaylandi') then
      raise exception 'KAF: bütün üyelerin onayladığı rapor olmadan dönem kapanmaz' using errcode = 'P0001';
    end if;
    if exists (select 1 from periods p where p.month < new.month and p.status <> 'kapali') then
      raise exception 'KAF: önceki aylar kapanmadan bu ay kapanmaz' using errcode = 'P0001';
    end if;
  else
    raise exception 'KAF: dönem % durumundan % durumuna geçemez', old.status, new.status using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger periods_status_guard before update on periods for each row execute function kaf_period_status_guard();

-- Kapanıştaki veya kapalı aya birim hareketi ve NAV kaydı yazılamaz (defter kaydı zaten engelleniyor).
create function kaf_period_open_guard() returns trigger
language plpgsql as $$
declare
  d date;
  st text;
begin
  if tg_table_name = 'unit_transactions' then d := new.effective_date; else d := new.nav_date; end if;
  select status into st from periods where month = date_trunc('month', d)::date;
  if st is not null and st <> 'acik' then
    raise exception 'KAF: % dönemi % durumunda; bu tarihe kayıt eklenemez (tarihsel düzeltme süreci gerekir)', date_trunc('month', d)::date, st
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger unit_transactions_period before insert on unit_transactions for each row execute function kaf_period_open_guard();
create trigger nav_snapshots_period before insert on nav_snapshots for each row execute function kaf_period_open_guard();

-- ---------------------------------------------------------------------------
-- Yetkiler
-- ---------------------------------------------------------------------------

grant select, insert on monthly_reports, report_responders, report_responses to kaf_app;
grant update on monthly_reports, report_responders to kaf_app;
grant update (status, closed_at, closed_by, report_id) on periods to kaf_app;
