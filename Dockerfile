# KAF uygulama imajı (deneme ve canlı ortam için aynı imaj). Aynı imaj iki rolde çalışır:
#   app    : web uygulaması (next start)
#   worker : arka plan işçisi (yedekleme, e-posta ve push gönderimi) -> npm run worker
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Masaüstü programının Electron'u sunucu imajında gerekmez.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 KAF_PG_BIN=/usr/lib/postgresql/17/bin
# Yedekleme için sunucu sürümüyle (17) aynı pg_dump/pg_restore gerekir: PostgreSQL'in resmi deposundan.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 restic \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
RUN useradd --system --uid 10001 kaf \
 && mkdir -p /data/files /data/backups && chown kaf /data/files /data/backups && chmod 700 /data/files /data/backups
COPY --from=build --chown=kaf /app/package.json /app/next.config.ts /app/tsconfig.json ./
COPY --from=build --chown=kaf /app/node_modules ./node_modules
COPY --from=build --chown=kaf /app/.next ./.next
COPY --from=build --chown=kaf /app/public ./public
COPY --from=build --chown=kaf /app/db ./db
COPY --from=build --chown=kaf /app/assets ./assets
COPY --from=build --chown=kaf /app/scripts ./scripts
COPY --from=build --chown=kaf /app/src ./src
USER kaf
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s CMD node -e "fetch('http://127.0.0.1:3000/saglik').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node_modules/.bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
