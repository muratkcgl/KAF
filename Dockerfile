# KAF uygulama imajı (deneme ve canlı ortam için aynı imaj).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN useradd --system --uid 10001 kaf && mkdir -p /data/files && chown kaf /data/files && chmod 700 /data/files
COPY --from=build --chown=kaf /app/package.json /app/next.config.ts ./
COPY --from=build --chown=kaf /app/node_modules ./node_modules
COPY --from=build --chown=kaf /app/.next ./.next
COPY --from=build --chown=kaf /app/public ./public
COPY --from=build --chown=kaf /app/db ./db
COPY --from=build --chown=kaf /app/src/lib/server/data ./src/lib/server/data
USER kaf
EXPOSE 3000
CMD ["node_modules/.bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
