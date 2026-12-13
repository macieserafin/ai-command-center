import { expect, test } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.describe.configure({ mode: 'serial' });

let projectDirectory;

test.beforeAll(async () => {
  projectDirectory = await mkdtemp(join(tmpdir(), 'aicc-e2e-project-'));
});

test.afterAll(async () => {
  await rm(projectDirectory, { recursive: true, force: true });
});

test('overview lists providers and shows the empty state', async ({ page }) => {
  await page.goto('/');
  const providers = page.getByRole('region', { name: 'Providerzy' });
  await expect(providers.getByRole('listitem', { name: 'Provider testowy' })).toContainText('Demo');
  await expect(providers.getByRole('listitem', { name: 'Ollama' })).toContainText('Dostępny');
  await expect(providers.getByRole('listitem', { name: 'Ollama' })).toContainText('demo-model:latest');
  const codex = providers.getByRole('listitem', { name: 'Codex' });
  await expect(codex).toContainText('Dostępny');
  await expect(codex).toContainText('Tryb: ChatGPT (plus)');
  await expect(codex).toContainText('Profil: P1 · tylko odczyt');
  const claude = providers.getByRole('listitem', { name: 'Claude Code' });
  await expect(claude).toContainText('Dostępny');
  await expect(claude).toContainText('Tryb: Klucz API');
  await expect(claude).toContainText('Limit kosztu runu: 0.5 USD');
  await expect(page.getByText('sk-ant-e2e-fixture')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Przegląd' })).toBeVisible();
  await expect(page.getByText('Połączono z lokalnym serwerem')).toBeVisible();
  await expect(page.getByText('Nie ma jeszcze projektów.')).toBeVisible();
});

test('keyboard user registers a project, starts a run and reads its log after refresh', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Przejdź do treści' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Projekty' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Projekty' })).toBeFocused();

  const name = page.getByLabel('Nazwa');
  const directory = page.getByLabel('Katalog roboczy (ścieżka bezwzględna)');
  await name.focus();
  await page.keyboard.type('Projekt E2E');
  await page.keyboard.press('Tab');
  await page.keyboard.type(join(projectDirectory, 'missing'));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('istniejącego katalogu');
  await expect(directory).toHaveAttribute('aria-invalid', 'true');

  await directory.fill(projectDirectory);
  await directory.press('Enter');
  await expect(page.getByRole('heading', { level: 2, name: 'Projekt E2E' })).toBeVisible();
  await expect(page.getByText('Ten projekt nie ma jeszcze uruchomień.')).toBeVisible();

  await expect(page.getByRole('note')).toContainText('Tryb demonstracyjny');
  await page.getByLabel('Zadanie').focus();
  await page.keyboard.type('Pokaż demo');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Uruchom' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/#\/runy\//);
  const events = page.getByRole('list', { name: 'Oś zdarzeń' }).getByRole('listitem');
  await expect(events).toHaveCount(4);
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(events.last()).toContainText('Zakończony');

  await page.reload();
  await expect(events).toHaveCount(4);
  await expect(events.nth(2)).toContainText('Provider testowy odebrał polecenie.');

  await page.goto('/');
  const row = page.getByRole('row', { name: /Projekt E2E/ });
  await expect(row).toContainText('Zakończony');
});

test('a run on Ollama streams the model answer and reports measured usage', async ({ page }) => {
  await page.goto('/#/projekty');
  await page.getByRole('link', { name: 'Projekt E2E' }).click();
  await page.getByLabel('Provider').selectOption('ollama');
  await expect(page.getByLabel('Model')).toHaveValue('demo-model:latest');
  await expect(page.getByRole('note')).toHaveCount(0);
  await page.getByLabel('Zadanie').fill('cześć');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('Echo: cześć.');
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Ollama · demo-model:latest').first()).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: /^12$/ })).toBeVisible();
  await expect(page.getByText('42 ms')).toBeVisible();
  const events = page.getByRole('list', { name: 'Oś zdarzeń' });
  await expect(events).not.toContainText('Echo');
});

test('a run on Codex works read-only in the project and shows commands and usage', async ({ page }) => {
  await page.goto('/#/projekty');
  await page.getByRole('link', { name: 'Projekt E2E' }).click();
  await page.getByLabel('Provider').selectOption('codex');
  await expect(page.getByLabel('Model')).toHaveValue('');
  await expect(page.getByText('sandboxie tylko do odczytu')).toBeVisible();
  await page.getByLabel('Zadanie').fill('opisz projekt');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('Plik README zawiera opis projektu.');
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Codex · model domyślny').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).toContainText('Komenda w sandboxie: cat README.md');
  await expect(page.getByText('1234 ms')).toBeVisible();
  await expect(page.getByText('Codex (pomiar)')).toBeVisible();
});

test('a run on Claude Code reads the project and shows the cost as an estimate', async ({ page }) => {
  await page.goto('/#/projekty');
  await page.getByRole('link', { name: 'Projekt E2E' }).click();
  await page.getByLabel('Provider').selectOption('claude');
  await page.getByLabel('Model').selectOption('sonnet');
  await expect(page.getByText('Rozlicza się z klucza API')).toBeVisible();
  await page.getByLabel('Zadanie').fill('opisz projekt');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('README opisuje projekt.');
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Claude Code · sonnet').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).toContainText('Narzędzie Read: README.md');
  await expect(page.getByText('0.0042 USD · estymacja providera, nie rozliczenie')).toBeVisible();
});

test('Claude Code runs on the subscription the owner signed in to, with the cost as a reference', async ({ page }) => {
  // The fake CLI now reports a claude.ai login; the API key stays in AICC's environment.
  const flags = join(process.env.AICC_E2E_CLAUDE_CONFIG, 'flags.json');
  await writeFile(flags, JSON.stringify({ login: true, leaky: true }));
  try {
    await page.goto('/');
    const claude = page.getByRole('region', { name: 'Providerzy' }).getByRole('listitem', { name: 'Claude Code' });
    await expect(claude).toContainText('Tryb: Subskrypcja Claude');
    await expect(claude).toContainText('Logujesz się sam w Claude Code, na własny użytek');
    await expect(claude).toContainText('zużywają limit subskrypcji Claude');

    await page.goto('/#/projekty');
    await page.getByRole('link', { name: 'Projekt E2E' }).click();
    await page.getByLabel('Provider').selectOption('claude');
    await expect(page.getByText('zużywa jej limit')).toBeVisible();
    await page.getByLabel('Zadanie').fill('opisz projekt');
    await page.getByRole('button', { name: 'Uruchom' }).click();
    await expect(page).toHaveURL(/#\/runy\//);
    await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).toContainText('Tryb: Subskrypcja Claude');
    await expect(page.getByText('0.0042 USD · wartość referencyjna, nie koszt: run zużył limit subskrypcji')).toBeVisible();
    await expect(page.getByText('owner@example.com')).toHaveCount(0);
  } finally {
    await rm(flags, { force: true });
  }
});

test('overview shows errors with a retry and unknown run states', async ({ page }) => {
  let failing = true;
  await page.route('**/api/v1/workspaces', (route) => (failing ? route.abort() : route.fallback()));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Lokalny serwer jest niedostępny.');

  failing = false;
  await page.route('**/api/v1/runs?*', async (route) => {
    const response = await route.fetch();
    const runs = await response.json();
    await route.fulfill({ response, json: runs.map((run) => ({ ...run, status: 'mystery' })) });
  });
  await page.getByRole('button', { name: 'Spróbuj ponownie' }).click();
  await expect(page.getByRole('row', { name: /Projekt E2E/ })).toContainText('Nieznany');
});

test('narrow screen keeps navigation and content within the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/#/projekty');
  await expect(page.getByRole('navigation', { name: 'Główna nawigacja' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Projekt E2E' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
