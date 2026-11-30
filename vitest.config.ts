import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    include: ["tests/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      KAF_ENV: "test",
      KAF_BASE_URL: "http://localhost:3000",
      KAF_ENCRYPTION_KEY: "a2FmLXRlc3QtYW5haHRhcmkteWFsbml6Y2EtdGVzdCE=",
      TEST_DB_NAME: "kaf_test",
      DATABASE_URL: process.env.TEST_APP_DATABASE_URL ?? "postgres://kaf_app:app_dev@localhost:5432/kaf_test",
      TEST_OWNER_DATABASE_URL: process.env.TEST_OWNER_DATABASE_URL ?? "postgres://kaf_owner:owner_dev@localhost:5432/kaf_test",
      TEST_SUPERUSER_URL: process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:5432/postgres",
    },
  },
});
