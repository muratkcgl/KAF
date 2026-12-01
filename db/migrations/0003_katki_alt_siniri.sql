-- Katkı alt sınırı (Kullanıcı kararı, 2026-12-01): her katkı için alt sınır; başlangıçta 5.000 TL.
-- Ana yönetici değiştirebilir. Her değişiklik yeni bir satırdır (geçmiş korunur) ve yalnızca
-- değişiklikten sonra oluşturulan bildirimlere uygulanır.
create table contribution_limits (
  id              uuid primary key default gen_random_uuid(),
  min_amount      numeric(24, 8) not null check (min_amount > 0),
  valid_from      timestamptz not null default now(),
  set_by          uuid references users(id),
  reason          text not null check (length(btrim(reason)) >= 3),
  created_at      timestamptz not null default now()
);
create unique index contribution_limits_valid_from on contribution_limits (valid_from);
create trigger contribution_limits_immutable before update or delete on contribution_limits
  for each row execute function kaf_forbid_change();
create trigger contribution_limits_no_truncate before truncate on contribution_limits execute function kaf_forbid_change();

insert into contribution_limits (min_amount, valid_from, set_by, reason)
values (5000, '2026-01-01T00:00:00+03:00', null, 'Kurucu karar: her katkı için alt sınır 5.000 TL (2026-12-01)');

grant select, insert on contribution_limits to kaf_app;
