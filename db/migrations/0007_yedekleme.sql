-- Aşama 6: yedekleme ve geri yükleme testlerinin kayıtları (tasarım belgesi: backup_runs, restore_tests),
-- e-posta gönderim denemeleri ve PWA push bildirimleri (talimat Madde 20).
-- Kayıtlar yalnızca eklenir; yedek işi yalnızca sonuç alanlarını bir kez doldurur.

create table backup_runs (
  id              uuid primary key default gen_random_uuid(),
  name            text not null unique check (name ~ '^[0-9]{8}T[0-9]{6}Z$'),
  started_at      timestamptz not null,
  finished_at     timestamptz,
  status          text not null default 'calisiyor' check (status in ('calisiyor', 'basarili', 'basarisiz')),
  db_bytes        bigint,
  file_count      int,
  new_file_count  int,
  manifest_sha256 bytea,
  audit_head_seq  bigint,
  audit_head_hash bytea,
  error           text,
  check ((status = 'calisiyor') = (finished_at is null)),
  check (status <> 'basarili' or manifest_sha256 is not null),
  check (status <> 'basarisiz' or error is not null)
);
create trigger backup_runs_update_only before update or delete on backup_runs
  for each row execute function kaf_update_only('status', 'finished_at', 'db_bytes', 'file_count', 'new_file_count', 'manifest_sha256', 'audit_head_seq', 'audit_head_hash', 'error');
create trigger backup_runs_no_truncate before truncate on backup_runs execute function kaf_forbid_change();

create function kaf_backup_run_guard() returns trigger
language plpgsql as $$
begin
  if old.status <> 'calisiyor' then
    raise exception 'KAF: tamamlanmış yedek kaydı değiştirilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger backup_runs_status_guard before update on backup_runs for each row execute function kaf_backup_run_guard();

-- Geri yükleme testi: yedek ayrı bir veritabanına açılır ve denetimler orada çalışır; sonuç buraya yazılır.
create table restore_tests (
  id              uuid primary key default gen_random_uuid(),
  backup_name     text not null check (backup_name ~ '^[0-9]{8}T[0-9]{6}Z$'),
  started_at      timestamptz not null,
  finished_at     timestamptz not null,
  status          text not null check (status in ('basarili', 'basarisiz')),
  environment     text not null check (length(btrim(environment)) between 1 and 100),
  checks          jsonb not null,
  error           text,
  recorded_at     timestamptz not null default now(),
  check (finished_at >= started_at),
  check (status = 'basarili' or error is not null)
);
create trigger restore_tests_immutable before update or delete on restore_tests for each row execute function kaf_forbid_change();
create trigger restore_tests_no_truncate before truncate on restore_tests execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- E-posta gönderimi: arka plan işçisi kuyruğu SMTP ile gönderir; hata olursa artan aralıklarla yeniden dener.
-- ---------------------------------------------------------------------------

alter table email_outbox add column attempts int not null default 0 check (attempts >= 0);
alter table email_outbox add column next_attempt_at timestamptz;
create index email_outbox_pending on email_outbox (status, next_attempt_at) where status = 'bekliyor';

-- ---------------------------------------------------------------------------
-- PWA push bildirimleri (Web Push, VAPID). İçerik uçtan uca şifreli iletilir.
-- ---------------------------------------------------------------------------

create table push_subscriptions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  endpoint        text not null check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  p256dh          text not null check (length(p256dh) between 20 and 200),
  auth            text not null check (length(auth) between 8 and 100),
  user_agent      text check (user_agent is null or length(user_agent) <= 300),
  created_at      timestamptz not null default now(),
  revoked_at      timestamptz,
  revoke_reason   text
);
create index push_subscriptions_user on push_subscriptions (user_id) where revoked_at is null;
-- Bir tarayıcı adresi aynı anda yalnızca bir hesaba bildirim alır.
create unique index push_subscriptions_active_endpoint on push_subscriptions (endpoint) where revoked_at is null;
create trigger push_subscriptions_close_only before update or delete on push_subscriptions
  for each row execute function kaf_close_only('revoked_at', 'revoke_reason');

create table push_outbox (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references push_subscriptions(id),
  title           text not null,
  body            text not null,
  url             text check (url is null or url ~ '^/'),
  created_at      timestamptz not null default now(),
  status          text not null default 'bekliyor' check (status in ('bekliyor', 'gonderildi', 'hata')),
  attempts        int not null default 0,
  next_attempt_at timestamptz,
  sent_at         timestamptz,
  error           text
);
create index push_outbox_pending on push_outbox (status, next_attempt_at) where status = 'bekliyor';
create trigger push_outbox_no_delete before delete on push_outbox for each row execute function kaf_forbid_delete();

grant select on backup_runs to kaf_app;
grant select, insert on push_subscriptions, push_outbox to kaf_app;
grant update (revoked_at, revoke_reason) on push_subscriptions to kaf_app;
grant update (status, attempts, next_attempt_at, sent_at, error) on push_outbox to kaf_app;
grant select, insert on restore_tests to kaf_app;
