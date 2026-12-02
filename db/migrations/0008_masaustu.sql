-- Masaüstü (tek bilgisayar, tek kullanıcı) çalışma biçimi. Kullanıcı kararı (2026-12-02):
--   * program tek bilgisayarda çalışır, üyeler internetten girmez;
--   * büyük işlemlerdeki ikinci kişi onayı kaldırılır, her işlemi programdaki tek kullanıcı girer ve onaylar;
--   * aylık rapor üyelere PDF olarak gönderilir, programda üye onayı alınmaz.
-- Bu biçim yalnızca kurulum sırasında tablo sahibi rolüyle açılır (kaf_app değiştiremez). Açık değilse bütün
-- eski kurallar (çift onay, kendi işlemini onaylayamama, üye onayıyla kapanış) aynen geçerlidir.
-- Tek kullanıcıda da kayıtlar silinemez, değiştirilemez ve denetim kaydına düşer; yalnızca "farklı kişi" şartı kalkar.

create table kurulum_ayari (
  tek_satir       boolean primary key default true check (tek_satir),
  tek_kullanici   boolean not null,
  ayarlandi_at    timestamptz not null default now()
);
create trigger kurulum_ayari_immutable before update or delete on kurulum_ayari for each row execute function kaf_forbid_change();
create trigger kurulum_ayari_no_truncate before truncate on kurulum_ayari execute function kaf_forbid_change();
grant select on kurulum_ayari to kaf_app;

create function kaf_tek_kullanici() returns boolean
language sql stable as $$
  select coalesce((select tek_kullanici from kurulum_ayari), false);
$$;

-- Onay kaydında "onaylayan, oluşturandan farklı olmalı" kısıtı tetikleyiciye taşınır.
alter table approvals drop constraint approvals_check;
create function kaf_approval_not_self() returns trigger
language plpgsql as $$
begin
  if new.approver_id = new.subject_created_by and not kaf_tek_kullanici() then
    raise exception 'KAF: kişi kendi işlemini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger approvals_not_self before insert on approvals for each row execute function kaf_approval_not_self();

create or replace function kaf_price_status_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'onay_bekliyor' then
    raise exception 'KAF: karara bağlanmış fiyat değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'onaylandi' and new.source_id = 'banka_ekrani' and not exists (
    select 1 from approvals a where a.subject_type = 'price' and a.subject_id = new.id and a.decision = 'onay'
       and (a.approver_id <> new.entered_by or kaf_tek_kullanici())
  ) then
    raise exception 'KAF: manuel fiyat ikinci kişi onayı olmadan geçerli olamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function kaf_deposit_no_self_confirm() returns trigger
language plpgsql as $$
begin
  if kaf_tek_kullanici() then
    return new;
  end if;
  if exists (select 1 from deposit_notices d join members m on m.id = d.member_id
              where d.id = new.deposit_notice_id and (m.user_id = new.decided_by or d.created_by = new.decided_by)) then
    raise exception 'KAF: kişi kendi para yatırma bildirimini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function kaf_trade_apply_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'onay_bekliyor' then
    raise exception 'KAF: sonuçlanmış işlem değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'uygulandi' and not exists (
    select 1 from approvals a where a.subject_type = 'trade' and a.subject_id = new.id and a.decision = 'onay'
       and (a.approver_id <> new.created_by or kaf_tek_kullanici())
  ) then
    raise exception 'KAF: çift onay gereken işlem ikinci yetkilinin onayı olmadan uygulanamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function kaf_double_approval_guard() returns trigger
language plpgsql as $$
declare
  subject text := tg_argv[0];
  creator uuid := (to_jsonb(new) ->> tg_argv[1])::uuid;
begin
  if old.status <> tg_argv[2] then
    raise exception 'KAF: sonuçlanmış % kaydı değiştirilemez', tg_table_name using errcode = 'P0001';
  end if;
  if new.status = tg_argv[3] and not exists (
    select 1 from approvals a where a.subject_type = subject and a.subject_id = new.id and a.decision = 'onay'
       and (a.approver_id <> creator or kaf_tek_kullanici())
  ) then
    raise exception 'KAF: % ikinci yetkilinin onayı olmadan uygulanamaz', tg_table_name using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace function kaf_withdrawal_no_self() returns trigger
language plpgsql as $$
begin
  if kaf_tek_kullanici() then
    return new;
  end if;
  if new.approved_by is not null and exists (select 1 from members m where m.id = new.member_id and m.user_id = new.approved_by) then
    raise exception 'KAF: kişi kendi çekim talebini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Aylık rapor: tek kullanıcıda cevap listesi boştur; rapor sunan kişinin kapatmasıyla onaylanır.
-- Cevap listesi olan bir rapor (çok kullanıcılı biçimde sunulmuş) yine herkesin onayını ister.
create or replace function kaf_report_status_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'sunuldu' and (old.status, old.decided_at, old.withdraw_reason, old.archive_file_id) is distinct from (new.status, new.decided_at, new.withdraw_reason, new.archive_file_id) then
    raise exception 'KAF: karara bağlanmış rapor değiştirilemez' using errcode = 'P0001';
  end if;
  if new.status = 'onaylandi' and old.status = 'sunuldu' then
    if kaf_tek_kullanici() and not exists (select 1 from report_responders v where v.report_id = new.id) then
      return new;
    end if;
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

-- Masaüstü girişi: tek adımda şifreyle (TOTP yok). Başarılı giriş kilit sayacını sıfırlar.
alter table login_events drop constraint login_events_event_type_check;
alter table login_events add constraint login_events_event_type_check check (event_type in (
  'sifre_hatali', 'sifre_dogru', 'totp_hatali', 'totp_dogru',
  'kurtarma_kodu_hatali', 'kurtarma_kodu_kullanildi',
  'hesap_kilitlendi', 'ip_kilitlendi', 'kilitli_deneme',
  'erisim_engelli', 'yeni_cihaz', 'cikis', 'oturum_sonlandirildi',
  'adim_dogrulama', 'adim_dogrulama_hatali', 'kurtarma_kodlari_yenilendi',
  'masaustu_giris'
));

-- Elle girilen banka bakiyesi (ay sonu mutabakatı için; ekstre dosyası yüklemeye seçenek). Kayıt değiştirilemez;
-- yanlışsa aynı gün için yenisi girilir, en son girilen geçerlidir.
create table bank_balance_entries (
  id                 uuid primary key default gen_random_uuid(),
  custody_account_id uuid not null references custody_accounts(id),
  balance_date       date not null,
  balance            numeric(24, 8) not null,
  note               text check (note is null or length(note) <= 500),
  entered_by         uuid not null references users(id),
  entered_at         timestamptz not null default now()
);
create index bank_balance_entries_account on bank_balance_entries (custody_account_id, balance_date);
create trigger bank_balance_entries_immutable before update or delete on bank_balance_entries for each row execute function kaf_forbid_change();
create trigger bank_balance_entries_no_truncate before truncate on bank_balance_entries execute function kaf_forbid_change();
grant select, insert on bank_balance_entries to kaf_app;

-- Yedek anahtarı: yedekler bu rastgele anahtarla şifrelenir. Anahtarın yönetici şifresiyle sarılmış kopyası her yedeğin
-- başlığına yazılır; yedek başka bilgisayarda yalnızca şifreyle açılır. Şifre değişince sarılmış kopya yenilenir.
-- (Anahtarın açık hali bu bilgisayardaki veritabanıyla aynı korumadadır; yedeğin şifrelenmesi USB kaybına karşıdır.)
create table yedek_anahtari (
  tek_satir       boolean primary key default true check (tek_satir),
  anahtar         bytea not null check (length(anahtar) = 32),
  sarili_anahtar  bytea not null,
  tuz             bytea not null check (length(tuz) >= 16),
  olusturuldu_at  timestamptz not null default now(),
  guncellendi_at  timestamptz not null default now()
);
create trigger yedek_anahtari_update_only before update or delete on yedek_anahtari
  for each row execute function kaf_update_only('sarili_anahtar', 'tuz', 'guncellendi_at');
create trigger yedek_anahtari_no_truncate before truncate on yedek_anahtari execute function kaf_forbid_change();
grant select, insert on yedek_anahtari to kaf_app;
grant update (sarili_anahtar, tuz, guncellendi_at) on yedek_anahtari to kaf_app;

-- Fiyat kaynağı (kullanıcı kararı 2026-12-02): kaynak notu zorunlu, ekran görüntüsü masaüstünde isteğe bağlı.
-- Çok kullanıcılı biçimde belge zorunluluğu aynen sürer. Kural tetikleyiciyle uygulanır (kısıt yerine), çünkü geri
-- yüklemede satırlar kurulum ayarından önce yüklenebilir.
alter table prices drop constraint prices_check1;
alter table prices add constraint prices_source_reason check (
  source_id <> 'banka_ekrani' or (entered_by is not null and length(btrim(coalesce(reason, ''))) >= 3)
);
create function kaf_price_evidence_guard() returns trigger
language plpgsql as $$
begin
  if new.source_id = 'banka_ekrani' and new.evidence_file_id is null and not kaf_tek_kullanici() then
    raise exception 'KAF: manuel fiyat belgesiz girilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger prices_evidence_guard before insert on prices for each row execute function kaf_price_evidence_guard();
