-- KAF Aşama 1: kimlik, oturum, üyelik, rol/yetki ve denetim kaydı.
-- Bu göç tablo sahibi rolüyle (kaf_owner) çalışır. Uygulama kaf_app rolüyle bağlanır;
-- kaf_app hiçbir tabloda DELETE/TRUNCATE yetkisine sahip değildir ve tetikleyicileri kapatamaz.

-- ---------------------------------------------------------------------------
-- Ortak yardımcılar
-- ---------------------------------------------------------------------------

-- Silme ve değiştirme yasağı (yalnızca eklenen tablolar için).
create function kaf_forbid_change() returns trigger
language plpgsql as $$
begin
  raise exception 'KAF: % tablosunda % yasaktır (kayıtlar yalnızca eklenir)', tg_table_name, tg_op
    using errcode = 'P0001';
end;
$$;

-- Yalnızca silme yasağı (durum alanı güncellenebilen tablolar için).
create function kaf_forbid_delete() returns trigger
language plpgsql as $$
begin
  raise exception 'KAF: % tablosundan kayıt silinemez', tg_table_name
    using errcode = 'P0001';
end;
$$;

-- ---------------------------------------------------------------------------
-- Kullanıcılar ve kimlik doğrulama
-- ---------------------------------------------------------------------------

create type kaf_user_status as enum ('aktif', 'askida', 'kapali');

create table users (
  id               uuid primary key default gen_random_uuid(),
  full_name        text not null check (length(btrim(full_name)) between 2 and 120),
  email            text not null check (email = lower(btrim(email)) and email like '%_@_%'),
  phone            text check (phone is null or length(phone) <= 32),
  password_hash    text not null,
  password_changed_at timestamptz not null default now(),
  status           kaf_user_status not null default 'aktif',
  created_at       timestamptz not null default now(),
  created_by       uuid references users(id)
);
create unique index users_email_uq on users (email);
create trigger users_no_delete before delete on users for each row execute function kaf_forbid_delete();
create trigger users_no_truncate before truncate on users execute function kaf_forbid_change();

-- TOTP gizli anahtarı uygulama tarafında AES-256-GCM ile şifrelenmiş olarak tutulur.
create table totp_factors (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  secret_enc      text not null,
  verified_at     timestamptz not null,
  last_used_step  bigint not null default 0,
  created_at      timestamptz not null default now(),
  disabled_at     timestamptz,
  disabled_by     uuid references users(id)
);
create unique index totp_factors_one_active on totp_factors (user_id) where disabled_at is null;
create trigger totp_factors_no_delete before delete on totp_factors for each row execute function kaf_forbid_delete();

-- Davet kabulü veya yeniden kurulum sırasında henüz doğrulanmamış TOTP anahtarı.
create table totp_enrollments (
  id              uuid primary key default gen_random_uuid(),
  invitation_id   uuid,
  user_id         uuid references users(id),
  secret_enc      text not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  consumed_at     timestamptz,
  check (invitation_id is not null or user_id is not null)
);
create trigger totp_enrollments_no_delete before delete on totp_enrollments for each row execute function kaf_forbid_delete();

create table recovery_codes (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  batch_id        uuid not null,
  code_hash       text not null,
  created_at      timestamptz not null default now(),
  used_at         timestamptz,
  invalidated_at  timestamptz
);
create index recovery_codes_user on recovery_codes (user_id) where used_at is null and invalidated_at is null;
create trigger recovery_codes_no_delete before delete on recovery_codes for each row execute function kaf_forbid_delete();

create table trusted_devices (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references users(id),
  device_token_hash bytea not null unique,
  label             text not null,
  first_seen_at     timestamptz not null default now(),
  first_ip          inet,
  last_seen_at      timestamptz not null default now(),
  revoked_at        timestamptz,
  revoked_by        uuid references users(id)
);
create trigger trusted_devices_no_delete before delete on trusted_devices for each row execute function kaf_forbid_delete();

create type kaf_session_stage as enum ('sifre_dogrulandi', 'tam');

create table sessions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  token_hash      bytea not null unique,
  stage           kaf_session_stage not null,
  created_at      timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  expires_at      timestamptz not null,
  stepped_up_at   timestamptz,
  ip              inet,
  user_agent      text,
  device_id       uuid references trusted_devices(id),
  revoked_at      timestamptz,
  revoked_by      uuid references users(id),
  revoke_reason   text
);
create index sessions_user_active on sessions (user_id) where revoked_at is null;
create trigger sessions_no_delete before delete on sessions for each row execute function kaf_forbid_delete();

-- Giriş olayları: başarılı/başarısız girişler, kilitlenmeler, yeni cihazlar. Yalnızca eklenir.
create table login_events (
  id              bigserial primary key,
  occurred_at     timestamptz not null default now(),
  user_id         uuid references users(id),
  email_attempted text,
  event_type      text not null check (event_type in (
    'sifre_hatali', 'sifre_dogru', 'totp_hatali', 'totp_dogru',
    'kurtarma_kodu_hatali', 'kurtarma_kodu_kullanildi',
    'hesap_kilitlendi', 'ip_kilitlendi', 'kilitli_deneme',
    'erisim_engelli', 'yeni_cihaz', 'cikis', 'oturum_sonlandirildi',
    'adim_dogrulama', 'adim_dogrulama_hatali', 'kurtarma_kodlari_yenilendi'
  )),
  ip              inet,
  user_agent      text,
  session_id      uuid,
  device_id       uuid
);
create index login_events_user on login_events (user_id, occurred_at desc);
create index login_events_ip on login_events (ip, occurred_at desc);
create trigger login_events_immutable before update or delete on login_events for each row execute function kaf_forbid_change();
create trigger login_events_no_truncate before truncate on login_events execute function kaf_forbid_change();

-- Geçici kilitler. Her kilit ayrı satırdır; seviye arttıkça süre uzar.
create table lockouts (
  id              bigserial primary key,
  scope           text not null check (scope in ('hesap', 'ip')),
  lock_key        text not null,
  level           int not null check (level >= 1),
  created_at      timestamptz not null default now(),
  locked_until    timestamptz not null
);
create index lockouts_key on lockouts (scope, lock_key, created_at desc);
create trigger lockouts_immutable before update or delete on lockouts for each row execute function kaf_forbid_change();

-- ---------------------------------------------------------------------------
-- Üyelik
-- ---------------------------------------------------------------------------

create type kaf_member_status as enum ('aday', 'aktif', 'ayriliyor', 'ayrildi', 'vefat_surecinde');

create table members (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null unique references users(id),
  status          kaf_member_status not null,
  joined_at       timestamptz not null default now(),
  left_at         timestamptz,
  created_at      timestamptz not null default now(),
  created_by      uuid references users(id)
);
create trigger members_no_delete before delete on members for each row execute function kaf_forbid_delete();
create trigger members_no_truncate before truncate on members execute function kaf_forbid_change();

create table member_status_history (
  id              bigserial primary key,
  member_id       uuid not null references members(id),
  from_status     kaf_member_status,
  to_status       kaf_member_status not null,
  changed_at      timestamptz not null default now(),
  changed_by      uuid references users(id),
  reason          text not null check (length(btrim(reason)) > 0)
);
create trigger member_status_history_immutable before update or delete on member_status_history for each row execute function kaf_forbid_change();

-- Üyenin durumu yalnızca geçmiş kaydıyla birlikte değişebilir: geçmişteki son kayıt yeni durumla aynı olmalı.
create function kaf_member_status_guard() returns trigger
language plpgsql as $$
declare last_status kaf_member_status;
begin
  select to_status into last_status from member_status_history
   where member_id = new.id order by id desc limit 1;
  if last_status is distinct from new.status then
    raise exception 'KAF: üye durumu geçmiş kaydı olmadan değiştirilemez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create constraint trigger members_status_guard after insert or update of status on members
  deferrable initially deferred for each row execute function kaf_member_status_guard();

create table application_links (
  id              uuid primary key default gen_random_uuid(),
  token_hash      bytea not null unique,
  label           text not null check (length(btrim(label)) between 1 and 120),
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  max_uses        int check (max_uses is null or max_uses > 0),
  revoked_at      timestamptz,
  revoked_by      uuid references users(id)
);
create trigger application_links_no_delete before delete on application_links for each row execute function kaf_forbid_delete();

create type kaf_application_status as enum ('bekliyor', 'onaylandi', 'reddedildi');

create table membership_applications (
  id              uuid primary key default gen_random_uuid(),
  link_id         uuid not null references application_links(id),
  full_name       text not null check (length(btrim(full_name)) between 2 and 120),
  email           text not null check (email = lower(btrim(email)) and email like '%_@_%'),
  phone           text check (phone is null or length(phone) <= 32),
  message         text check (message is null or length(message) <= 2000),
  submitted_at    timestamptz not null default now(),
  ip              inet,
  status          kaf_application_status not null default 'bekliyor',
  decided_by      uuid references users(id),
  decided_at      timestamptz,
  decision_reason text,
  check ((status = 'bekliyor') = (decided_by is null)),
  check (status <> 'reddedildi' or length(btrim(coalesce(decision_reason, ''))) > 0)
);
create unique index membership_applications_one_pending on membership_applications (email) where status = 'bekliyor';
create trigger membership_applications_no_delete before delete on membership_applications for each row execute function kaf_forbid_delete();

create table invitations (
  id              uuid primary key default gen_random_uuid(),
  email           text not null check (email = lower(btrim(email)) and email like '%_@_%'),
  full_name       text not null check (length(btrim(full_name)) between 2 and 120),
  token_hash      bytea not null unique,
  created_by      uuid not null references users(id),
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  source_application_id uuid references membership_applications(id),
  accepted_at     timestamptz,
  accepted_user_id uuid references users(id),
  revoked_at      timestamptz,
  revoked_by      uuid references users(id),
  revoke_reason   text,
  check (not (accepted_at is not null and revoked_at is not null))
);
create unique index invitations_one_open on invitations (email) where accepted_at is null and revoked_at is null;
create trigger invitations_no_delete before delete on invitations for each row execute function kaf_forbid_delete();
alter table totp_enrollments add foreign key (invitation_id) references invitations(id);

-- ---------------------------------------------------------------------------
-- Roller ve görev yetkileri
-- ---------------------------------------------------------------------------

create type kaf_role as enum ('ana_yonetici', 'yardimci_yonetici', 'uye');

create table member_roles (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  role            kaf_role not null,
  valid_from      timestamptz not null default now(),
  valid_to        timestamptz,
  assigned_by     uuid references users(id),
  reason          text not null check (length(btrim(reason)) > 0),
  ended_by        uuid references users(id),
  end_reason      text,
  check (valid_to is null or valid_to >= valid_from)
);
-- Bir üyenin aynı anda tek geçerli rolü olur.
create unique index member_roles_one_current on member_roles (member_id) where valid_to is null;
-- Aynı anda yalnızca bir ana yönetici bulunabilir.
create unique index member_roles_one_main_admin on member_roles (role) where role = 'ana_yonetici' and valid_to is null;

create table permissions (
  code            text primary key,
  name            text not null,
  description     text not null
);

create table member_permissions (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null references members(id),
  permission_code text not null references permissions(code),
  granted_by      uuid not null references users(id),
  granted_at      timestamptz not null default now(),
  valid_until     timestamptz,
  reason          text not null check (length(btrim(reason)) > 0),
  revoked_at      timestamptz,
  revoked_by      uuid references users(id),
  revoke_reason   text,
  check (valid_until is null or valid_until > granted_at),
  check ((revoked_at is null) = (revoked_by is null))
);
create unique index member_permissions_one_open on member_permissions (member_id, permission_code) where revoked_at is null;

-- Rol ve yetki satırları silinemez; yalnızca kapatma alanları bir kez doldurulabilir.
create function kaf_close_only() returns trigger
language plpgsql as $$
declare
  o jsonb := to_jsonb(old);
  n jsonb := to_jsonb(new);
  col text;
  closing text[] := tg_argv;
begin
  if tg_op = 'DELETE' then
    raise exception 'KAF: % tablosundan kayıt silinemez', tg_table_name using errcode = 'P0001';
  end if;
  for col in select jsonb_object_keys(o) loop
    if col = any(closing) then
      if (o -> col) <> 'null'::jsonb and (o -> col) is distinct from (n -> col) then
        raise exception 'KAF: %.% bir kez kapatıldıktan sonra değiştirilemez', tg_table_name, col using errcode = 'P0001';
      end if;
    elsif (o -> col) is distinct from (n -> col) then
      raise exception 'KAF: %.% değiştirilemez', tg_table_name, col using errcode = 'P0001';
    end if;
  end loop;
  return new;
end;
$$;
create trigger member_roles_close_only before update or delete on member_roles
  for each row execute function kaf_close_only('valid_to', 'ended_by', 'end_reason');
create trigger member_permissions_close_only before update or delete on member_permissions
  for each row execute function kaf_close_only('revoked_at', 'revoked_by', 'revoke_reason');

-- Kimse kendine görev yetkisi veremez.
create function kaf_no_self_grant() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from members m where m.id = new.member_id and m.user_id = new.granted_by) then
    raise exception 'KAF: kişi kendine yetki veremez' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger member_permissions_no_self_grant before insert on member_permissions
  for each row execute function kaf_no_self_grant();

-- Kimse kendi rolünü atayamaz (ilk kurulum hariç: assigned_by boş olabilir yalnızca sistem kurulumunda).
create function kaf_no_self_role() returns trigger
language plpgsql as $$
begin
  if new.assigned_by is not null and exists (select 1 from members m where m.id = new.member_id and m.user_id = new.assigned_by) then
    raise exception 'KAF: kişi kendi rolünü atayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger member_roles_no_self_assign before insert on member_roles
  for each row execute function kaf_no_self_role();

insert into permissions (code, name, description) values
  ('odeme_kontrolu', 'Ödeme kontrolü / onayı', 'Üye ödemelerini kontrol etme ve onaylama (Aşama 2-3).'),
  ('ekstre_inceleme', 'Banka ekstresi yükleme ve eşleştirme', 'Ekstre içe aktarma ve hareket eşleştirme (Aşama 3).'),
  ('islem_dogrulama', 'İşlem doğrulama (ikinci onay)', 'Çift onay gerektiren işlemlerde ikinci onay (Aşama 3).'),
  ('fiziki_sayim_onayi', 'Fiziki sayım ikinci onayı', 'Fiziki altın sayımında ikinci onay (Aşama 3).'),
  ('manuel_fiyat_girisi', 'Manuel fiyat girişi', 'Kaynak ve gerekçeyle manuel fiyat girme (Aşama 2).');

-- ---------------------------------------------------------------------------
-- Bildirimler ve e-posta kuyruğu
-- ---------------------------------------------------------------------------

create table notifications (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references users(id),
  kind            text not null,
  title           text not null,
  body            text not null,
  created_at      timestamptz not null default now(),
  read_at         timestamptz
);
create index notifications_user on notifications (user_id, created_at desc);
create trigger notifications_no_delete before delete on notifications for each row execute function kaf_forbid_delete();

-- E-posta servisi seçilene kadar e-postalar burada bekler; gönderilmiş sayılmaz.
create table email_outbox (
  id              uuid primary key default gen_random_uuid(),
  to_email        text not null,
  subject         text not null,
  body_text       text not null,
  created_at      timestamptz not null default now(),
  status          text not null default 'bekliyor' check (status in ('bekliyor', 'gonderildi', 'hata')),
  sent_at         timestamptz,
  error           text
);
create trigger email_outbox_no_delete before delete on email_outbox for each row execute function kaf_forbid_delete();

-- ---------------------------------------------------------------------------
-- Denetim kaydı (zincirlenmiş özetlerle)
-- ---------------------------------------------------------------------------

create table audit_log (
  id              bigserial primary key,
  seq             bigint not null unique,
  occurred_at     timestamptz not null,
  actor_user_id   uuid references users(id),
  actor_ip        inet,
  action          text not null,
  entity_type     text not null,
  entity_id       text,
  old_value       jsonb,
  new_value       jsonb,
  reason          text,
  prev_hash       bytea,
  row_hash        bytea not null
);
create index audit_log_entity on audit_log (entity_type, entity_id);
create index audit_log_actor on audit_log (actor_user_id, occurred_at desc);

create function kaf_audit_row_hash(
  p_seq bigint, p_occurred_at timestamptz, p_actor uuid, p_ip inet, p_action text,
  p_entity_type text, p_entity_id text, p_old jsonb, p_new jsonb, p_reason text, p_prev bytea
) returns bytea
language sql immutable as $$
  select sha256(convert_to(
    p_seq::text || chr(31) ||
    to_char(p_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || chr(31) ||
    coalesce(p_actor::text, '-') || chr(31) ||
    coalesce(host(p_ip), '-') || chr(31) ||
    p_action || chr(31) ||
    p_entity_type || chr(31) ||
    coalesce(p_entity_id, '-') || chr(31) ||
    coalesce(p_old::text, '-') || chr(31) ||
    coalesce(p_new::text, '-') || chr(31) ||
    coalesce(p_reason, '-') || chr(31) ||
    coalesce(encode(p_prev, 'hex'), '-'),
  'UTF8'))
$$;

-- Sıra numarası, zaman ve özet uygulama tarafından değil, veritabanı tarafından atanır.
create function kaf_audit_chain() returns trigger
language plpgsql as $$
declare
  last_seq bigint;
  last_hash bytea;
begin
  perform pg_advisory_xact_lock(7270001);
  select seq, row_hash into last_seq, last_hash from audit_log order by seq desc limit 1;
  new.seq := coalesce(last_seq, 0) + 1;
  new.prev_hash := last_hash;
  new.occurred_at := clock_timestamp();
  new.row_hash := kaf_audit_row_hash(new.seq, new.occurred_at, new.actor_user_id, new.actor_ip, new.action,
    new.entity_type, new.entity_id, new.old_value, new.new_value, new.reason, new.prev_hash);
  return new;
end;
$$;
create trigger audit_log_chain before insert on audit_log for each row execute function kaf_audit_chain();
create trigger audit_log_immutable before update or delete on audit_log for each row execute function kaf_forbid_change();
create trigger audit_log_no_truncate before truncate on audit_log execute function kaf_forbid_change();

-- Zinciri baştan sona doğrular. Bozuk ilk kaydı döndürür; zincir sağlamsa satır döndürmez.
create function kaf_audit_verify() returns table (bad_seq bigint, problem text)
language plpgsql stable as $$
declare
  r record;
  expected_prev bytea := null;
  expected_seq bigint := 1;
begin
  for r in select * from audit_log order by seq loop
    if r.seq <> expected_seq then
      bad_seq := r.seq; problem := 'sıra numarasında boşluk'; return next; return;
    end if;
    if r.prev_hash is distinct from expected_prev then
      bad_seq := r.seq; problem := 'önceki özet uyuşmuyor'; return next; return;
    end if;
    if r.row_hash <> kaf_audit_row_hash(r.seq, r.occurred_at, r.actor_user_id, r.actor_ip, r.action,
        r.entity_type, r.entity_id, r.old_value, r.new_value, r.reason, r.prev_hash) then
      bad_seq := r.seq; problem := 'kayıt içeriği değiştirilmiş'; return next; return;
    end if;
    expected_prev := r.row_hash;
    expected_seq := expected_seq + 1;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Uygulama rolünün yetkileri: yalnızca okuma, ekleme ve sınırlı güncelleme.
-- ---------------------------------------------------------------------------

revoke all on all tables in schema public from public;
grant select, insert on all tables in schema public to kaf_app;
grant update on users, totp_factors, totp_enrollments, recovery_codes, trusted_devices, sessions,
  members, application_links, membership_applications, invitations, member_roles, member_permissions,
  notifications, email_outbox to kaf_app;
grant usage, select on all sequences in schema public to kaf_app;
revoke insert on permissions from kaf_app;
