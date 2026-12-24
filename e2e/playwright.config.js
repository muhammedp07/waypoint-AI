import { defineConfig, devices } from '@playwright/test';

// Own ports, so a dev server running on 3001/5173 with real providers is never reused by mistake.
const API_PORT = 3101;
const WEB_PORT = 4174;
const isCI = Boolean(process.env.CI);

// Fake maps and model: no Google or Gemini calls. Only Postgres is real (DATABASE_URL from env,
// else the server falls back to the root .env, i.e. the docker compose db).
const serverEnv = {
  ...process.env,
  PORT: String(API_PORT),
  MAPS_PROVIDER: 'fake',
  AI_PROVIDER: 'fake',
  DEMO_INJECTION: 'false',
  CLIENT_ORIGIN: `http://localhost:${WEB_PORT}`,
  // Required by config.js but never used with MAPS_PROVIDER=fake. Set here so a real key is not loaded.
  GOOGLE_MAPS_API_KEY: 'e2e-unused',
};

const clientEnv = {
  ...process.env,
  API_PROXY_TARGET: `http://localhost:${API_PORT}`,
  // Empty on purpose: the app must work without a browser key (the map area shows a notice).
  VITE_GOOGLE_MAPS_BROWSER_KEY: '',
};

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm start',
      cwd: '../server',
      url: `http://localhost:${API_PORT}/api/health`,
      env: serverEnv,
      reuseExistingServer: !isCI,
      timeout: 60_000,
      stdout: 'pipe',
    },
    {
      command: `npm run dev -- --port ${WEB_PORT} --strictPort`,
      cwd: '../client',
      url: `http://localhost:${WEB_PORT}`,
      env: clientEnv,
      reuseExistingServer: !isCI,
      timeout: 60_000,
    },
  ],
});
