import { defineConfig, devices } from '@playwright/test';
import { randomBytes } from 'crypto';

/**
 * Browser end-to-end tests for the mission-control UI against the real API.
 *
 * Everything runs isolated from a developer's own servers and data:
 *   - its own ports (API 3100, web 3101) and a throwaway Postgres database (`chronos_e2e`, recreated on each run)
 *   - its own Redis (port 6390), started here unless E2E_EXTERNAL_REDIS=1 (CI provides one)
 *   - its own compiled API (`dist-e2e`) and Next build dir (`.next-e2e`), so a running `nest start --watch` or
 *     `next dev` is never disturbed
 * Requires a reachable Postgres superuser (DATABASE_URL or E2E_DB_ADMIN_URL) and `redis-server` on PATH.
 *
 * Locally, use an installed browser instead of downloading one:  E2E_CHANNEL=chrome npm run e2e
 */
export const API_PORT = 3100;
export const WEB_PORT = 3101;
const REDIS_PORT = process.env.E2E_REDIS_PORT ?? '6390';
const REDIS_PASSWORD = process.env.E2E_REDIS_PASSWORD ?? 'e2e_redis_secret';
const externalRedis = process.env.E2E_EXTERNAL_REDIS === '1';

const apiEnv = {
  PORT: String(API_PORT),
  // 'test' disables the per-request session cache and background sweepers, which keeps assertions deterministic
  NODE_ENV: 'test',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT,
  REDIS_PASSWORD,
  JWT_SECRET: randomBytes(48).toString('hex'),
  AUTH_DEV_LOGIN: 'true', // the UI persona switcher signs in through /auth/dev-token
  CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
  ENABLE_CHAOS_ENDPOINTS: 'true',
};

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // tests share one database and mutate Acme's tickets, so they run one at a time
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], channel: process.env.E2E_CHANNEL || undefined },
    },
  ],
  webServer: [
    ...(externalRedis
      ? []
      : [
          {
            // --dbfilename points at a file that never exists: by default redis-server loads a dump.rdb from the working
            // directory, which silently seeded the test Redis with stale keys from a developer's own session
            command: `redis-server --port ${REDIS_PORT} --requirepass ${REDIS_PASSWORD} --save "" --dbfilename e2e-never-loaded.rdb`,
            port: Number(REDIS_PORT),
            reuseExistingServer: false,
            timeout: 30_000,
          },
        ]),
    {
      // compile to a private dir, recreate the e2e database (schema + seed), then run the API
      command: 'npx tsc -p tsconfig.build.json --outDir dist-e2e && node e2e/start-api.js',
      url: `http://localhost:${API_PORT}/health`,
      env: apiEnv,
      reuseExistingServer: false,
      timeout: 240_000,
    },
    {
      command: `npm run build && npm run start -- -p ${WEB_PORT}`,
      cwd: 'chronos-web',
      url: `http://localhost:${WEB_PORT}`,
      env: {
        NEXT_PUBLIC_API_URL: `http://localhost:${API_PORT}`,
        NEXT_DIST_DIR: '.next-e2e',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      reuseExistingServer: false,
      timeout: 600_000,
    },
  ],
});
