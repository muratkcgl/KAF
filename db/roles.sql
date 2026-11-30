-- Veritabanı rollerinin ilk kurulumu. PostgreSQL süper kullanıcısıyla, bir kez çalıştırılır:
--   psql -v owner_pw="'...'" -v app_pw="'...'" -v dbname=kaf -f db/roles.sql
-- kaf_owner: tabloların sahibi, yalnızca göçler için kullanılır.
-- kaf_app:   uygulamanın bağlandığı rol; DELETE/TRUNCATE/DDL yetkisi yoktur.
create role kaf_owner login password :owner_pw;
create role kaf_app login password :app_pw;
create database :dbname owner kaf_owner;
\connect :dbname
alter schema public owner to kaf_owner;
revoke create on schema public from public;
grant usage on schema public to kaf_app;
