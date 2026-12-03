import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AICC_E2E_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'aicc-e2e-'));
const port = 4321;
const ollamaPort = 11439;

export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: `node test/fixtures/fake-ollama.mjs ${ollamaPort}`,
      url: `http://127.0.0.1:${ollamaPort}/api/version`,
      reuseExistingServer: false,
    },
    {
      command: 'node apps/control-plane/dist/server.js',
      url: `http://127.0.0.1:${port}/api/health`,
      reuseExistingServer: false,
      env: {
        AICC_PORT: String(port),
        AICC_DATA_DIR: process.env.AICC_E2E_DATA_DIR,
        AICC_OLLAMA_HOST: `http://127.0.0.1:${ollamaPort}`,
      },
    },
  ],
});
