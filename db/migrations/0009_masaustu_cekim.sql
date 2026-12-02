-- Masaüstü (tek kullanıcı): çekim isteğini üye adına giren kişi onu onaylayabilir.
-- "Onaylayan, talebi girenden farklı olmalı" tablo kısıtı tetikleyiciye taşınır; çok kullanıcılı biçimde aynen geçerlidir.
do $$
declare c text;
begin
  select conname into c from pg_constraint
   where conrelid = 'withdrawal_requests'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%approved_by <> created_by%';
  if c is null then
    raise exception 'withdrawal_requests: onaylayan/giren kısıtı bulunamadı';
  end if;
  execute format('alter table withdrawal_requests drop constraint %I', c);
end;
$$;

create or replace function kaf_withdrawal_no_self() returns trigger
language plpgsql as $$
begin
  if kaf_tek_kullanici() then
    return new;
  end if;
  if new.approved_by is not null and new.approved_by = new.created_by then
    raise exception 'KAF: çekim talebini giren kişi onaylayamaz' using errcode = 'P0001';
  end if;
  if new.approved_by is not null and exists (select 1 from members m where m.id = new.member_id and m.user_id = new.approved_by) then
    raise exception 'KAF: kişi kendi çekim talebini onaylayamaz' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
