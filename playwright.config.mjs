import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.AICC_E2E_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'aicc-e2e-'));
// The fake Codex reads flags from and writes observations to its CODEX_HOME.
process.env.AICC_E2E_CODEX_HOME ??= mkdtempSync(join(tmpdir(), 'aicc-e2e-codex-'));
const fakeCodex = fileURLToPath(new URL('./test/fixtures/fake-codex.mjs', import.meta.url));
process.env.AICC_E2E_CLAUDE_CONFIG ??= mkdtempSync(join(tmpdir(), 'aicc-e2e-claude-'));
const fakeClaude = fileURLToPath(new URL('./test/fixtures/fake-claude.mjs', import.meta.url));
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
        AICC_CODEX_PATH: fakeCodex,
        CODEX_HOME: process.env.AICC_E2E_CODEX_HOME,
        AICC_CLAUDE_PATH: fakeClaude,
        CLAUDE_CONFIG_DIR: process.env.AICC_E2E_CLAUDE_CONFIG,
        AICC_CLAUDE_AUTH: '',
        ANTHROPIC_API_KEY: 'sk-ant-e2e-fixture',
        AICC_CLAUDE_MAX_BUDGET_USD: '0.5',
      },
    },
  ],
});
