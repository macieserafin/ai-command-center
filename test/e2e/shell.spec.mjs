import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each case gets a real directory and workspace. Only its own project is visible
// in the shared test server's list, including after a page reload.
const directoryTest = test.extend({
  projectDirectory: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'aicc-e2e-project-'));
    try {
      await use(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
});

const projectTest = directoryTest.extend({
  project: [async ({ page, baseURL, projectDirectory }, use) => {
    const headers = { origin: baseURL };
    const session = await page.request.post('/api/v1/session', { headers });
    expect(session.status()).toBe(204);
    const created = await page.request.post('/api/v1/workspaces', {
      headers, data: { name: 'Projekt E2E', directory: projectDirectory },
    });
    expect(created.status()).toBe(201);
    const project = await created.json();
    await page.route('**/api/v1/workspaces', (route) =>
      route.request().method() === 'GET' ? route.fulfill({ json: [project] }) : route.fallback());
    await use(project);
  }, { auto: true }],
});

test('start page shows ready agents and the empty state; settings show connections', async ({ page }) => {
  await page.route('**/api/v1/workspaces', (route) => route.fulfill({ json: [] }));
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Start' })).toBeVisible();
  await expect(page.getByText('Gotowi agenci: Ollama, Codex, Claude Code')).toBeVisible();
  await expect(page.getByText('Połączono z lokalnym serwerem')).toBeVisible();
  await expect(page.getByText('Nie ma jeszcze projektów.', { exact: false })).toBeVisible();

  await page.getByRole('link', { name: 'Ustawienia' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Ustawienia' })).toBeVisible();
  const providers = page.getByRole('region', { name: 'Połączenia z agentami' });
  await expect(providers.getByRole('listitem', { name: 'Provider testowy' })).toContainText('Demo');
  await expect(providers.getByRole('listitem', { name: 'Ollama' })).toContainText('Dostępny');
  await expect(providers.getByRole('listitem', { name: 'Ollama' })).toContainText('demo-model:latest');
  const codex = providers.getByRole('listitem', { name: 'Codex' });
  await expect(codex).toContainText('Tryb: ChatGPT (plus)');
  await expect(codex).toContainText('Profil: P1 · tylko odczyt');
  await expect(codex.getByText('Jak podłączyć Codex')).toBeVisible();
  const claude = providers.getByRole('listitem', { name: 'Claude Code' });
  await expect(claude).toContainText('Tryb: Klucz API');
  await expect(claude).toContainText('Limit kosztu runu: 0.5 USD');
  await claude.getByText('Jak podłączyć Claude Code').click();
  await expect(claude).toContainText('claude auth login');
  const config = page.getByRole('region', { name: 'Konfiguracja' });
  await expect(config).toContainText('0.5 USD (estymacja)');
  await expect(config).toContainText('AICC_CLAUDE_AUTH');
  await expect(page.getByText('sk-ant-e2e-fixture')).toHaveCount(0);
});

directoryTest('keyboard user adds a project in the dialog, runs a task and reads its log after refresh', async ({ page, projectDirectory }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Przejdź do treści' })).toBeFocused();
  await page.getByRole('button', { name: 'Dodaj projekt' }).first().focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Dodaj projekt' });
  await expect(dialog).toBeVisible();

  await dialog.getByLabel('Nazwa').focus();
  await page.keyboard.type('Projekt klawiatury');
  await page.keyboard.press('Tab');
  await page.keyboard.type(join(projectDirectory, 'missing'));
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('istniejącego katalogu');
  await expect(dialog.getByLabel('Katalog roboczy (ścieżka bezwzględna)')).toHaveAttribute('aria-invalid', 'true');

  await dialog.getByLabel('Katalog roboczy (ścieżka bezwzględna)').fill(projectDirectory);
  await dialog.getByLabel('Katalog roboczy (ścieżka bezwzględna)').press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Projekt klawiatury' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('link', { name: 'Projekt klawiatury' })).toBeVisible();
  await page.goto(`${page.url().split('#')[0]}${new URL(page.url()).hash}/zadania`);
  await expect(page.getByText('Ten projekt nie ma jeszcze zadań.')).toBeVisible();

  await page.getByLabel('Agent', { exact: true }).selectOption('demo');
  await expect(page.getByRole('note')).toContainText('Tryb demonstracyjny');
  await page.getByLabel('Zadanie', { exact: true }).focus();
  await page.keyboard.type('Pokaż demo');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Uruchom' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/#\/runy\//);
  const events = page.getByRole('list', { name: 'Oś zdarzeń' }).getByRole('listitem');
  await expect(events).toHaveCount(4);
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(events.last()).toContainText('Zakończony');
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('Symulowana odpowiedź na: Pokaż demo');

  await page.reload();
  await expect(events).toHaveCount(4);
  await expect(events.nth(2)).toContainText('Provider testowy odebrał polecenie.');

  await page.goto('/');
  await expect(page.getByRole('list', { name: 'Lista projektów' }).getByRole('listitem', { name: 'Projekt klawiatury' })).toContainText('Zakończony');
});

async function openTasks(page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('link', { name: 'Projekt E2E' }).click();
  await page.getByRole('navigation', { name: 'Widoki projektu' }).getByRole('link', { name: 'Zadania' }).click();
  await expect(page.getByRole('heading', { name: 'Nowe zadanie' })).toBeVisible();
}

projectTest('a task on Ollama streams the model answer and reports measured usage', async ({ page }) => {
  await openTasks(page);
  await page.getByLabel('Agent', { exact: true }).selectOption('ollama');
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('demo-model:latest');
  await expect(page.getByRole('note')).toHaveCount(0);
  await page.getByLabel('Zadanie', { exact: true }).fill('cześć');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('Echo: cześć.');
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Ollama · demo-model:latest').first()).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: /^12$/ })).toBeVisible();
  await expect(page.getByText('42 ms')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).not.toContainText('Echo');
});

projectTest('a task on Codex works read-only in the project and shows commands and usage', async ({ page }) => {
  await openTasks(page);
  await page.getByLabel('Agent', { exact: true }).selectOption('codex');
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('');
  await expect(page.getByText('sandboxie tylko do odczytu')).toBeVisible();
  await page.getByLabel('Zadanie', { exact: true }).fill('opisz projekt');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('Plik README zawiera opis projektu.', { timeout: 10_000 });
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Codex · model domyślny').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).toContainText('Komenda w sandboxie: cat README.md');
  await expect(page.getByText('1234 ms')).toBeVisible();
  await expect(page.getByText('Codex (pomiar)')).toBeVisible();
  await expect(page.getByText(/^\d+ min · po nim run jest przerywany$/)).toBeVisible();
});

projectTest('a task on Claude Code reads the project and shows the cost as an estimate', async ({ page }) => {
  await openTasks(page);
  await page.getByLabel('Agent', { exact: true }).selectOption('claude');
  await page.getByLabel('Model', { exact: true }).selectOption('sonnet');
  await expect(page.getByText('Rozlicza się z klucza API')).toBeVisible();
  await page.getByLabel('Zadanie', { exact: true }).fill('opisz projekt');
  await page.getByRole('button', { name: 'Uruchom' }).click();

  await expect(page).toHaveURL(/#\/runy\//);
  await expect(page.getByRole('region', { name: 'Odpowiedź modelu' })).toContainText('README opisuje projekt.');
  await expect(page.getByText('Run zakończony. Historia jest kompletna.')).toBeVisible();
  await expect(page.getByText('Claude Code · sonnet').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Oś zdarzeń' })).toContainText('Narzędzie Read: README.md');
  await expect(page.getByText('0.0042 USD · estymacja providera, nie rozliczenie')).toBeVisible();
});

projectTest('Claude Code runs on the subscription the owner signed in to, with the cost as a reference', async ({ page }) => {
  // The fake CLI now reports a claude.ai login; the API key stays in AICC's environment.
  const flags = join(process.env.AICC_E2E_CLAUDE_CONFIG, 'flags.json');
  await writeFile(flags, JSON.stringify({ login: true, leaky: true }));
  try {
    await page.goto('/#/ustawienia');
    const claude = page.getByRole('region', { name: 'Połączenia z agentami' }).getByRole('listitem', { name: 'Claude Code' });
    await expect(claude).toContainText('Tryb: Subskrypcja Claude');
    await expect(page.getByText('owner@example.com')).toHaveCount(0);
    await expect(claude).toContainText('Logujesz się sam w Claude Code, na własny użytek');
    await expect(claude).toContainText('zużywają limit subskrypcji Claude');

    await openTasks(page);
    await page.getByLabel('Agent', { exact: true }).selectOption('claude');
    await expect(page.getByText('zużywa jej limit')).toBeVisible();
    await page.getByLabel('Zadanie', { exact: true }).fill('opisz projekt');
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

projectTest('a chat starts on the start page and keeps the conversation when the agent changes', async ({ page }) => {
  await page.goto('/');
  const start = page.getByRole('region', { name: 'Nowy czat' });
  await start.getByLabel('Agent', { exact: true }).selectOption('claude');
  await expect(start.getByLabel('Model', { exact: true })).toBeEnabled();
  await start.getByLabel('Pierwsza wiadomość').fill('Opisz projekt');
  await start.getByLabel('Pierwsza wiadomość').press('Enter');

  await expect(page).toHaveURL(/#\/czaty\//);
  await expect(page.getByRole('heading', { level: 1, name: 'Opisz projekt' })).toBeVisible();
  const thread = page.getByRole('list', { name: 'Wiadomości' });
  await expect(thread.getByRole('article', { name: 'Odpowiedź: Claude Code' })).toContainText('README opisuje projekt.');
  await expect(page.getByRole('list', { name: 'Czaty projektu Projekt E2E' }).getByRole('link', { name: 'Opisz projekt' })).toBeVisible();

  await page.getByLabel('Agent', { exact: true }).selectOption('ollama');
  await expect(page.getByRole('note')).toContainText('Następną odpowiedź da Ollama. Dostanie całą dotychczasową rozmowę.');
  await page.getByLabel('Wiadomość', { exact: true }).fill('Streść');
  await page.getByLabel('Wiadomość', { exact: true }).press('Enter');
  await expect(thread.getByRole('article', { name: 'Odpowiedź: Ollama' })).toContainText('Echo: Streść.');
  await expect(thread.locator(':scope > li')).toHaveCount(2);
  const ollamaAnswer = thread.getByRole('article', { name: 'Odpowiedź: Ollama' });
  await ollamaAnswer.getByText('Kroki i użycie').click();
  await expect(ollamaAnswer.getByRole('list', { name: 'Oś zdarzeń' })).toBeVisible();
  await expect(ollamaAnswer.getByText('42 ms')).toBeVisible();

  await page.getByRole('button', { name: 'Zmień nazwę' }).click();
  await page.getByLabel('Nazwa czatu').fill('Przegląd README');
  await page.getByRole('button', { name: 'Zapisz' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Przegląd README' })).toBeVisible();

  await page.getByRole('link', { name: '← Projekt' }).click();
  await expect(page.getByRole('list', { name: 'Lista czatów' })).toContainText('Przegląd README');
  await page.getByRole('navigation', { name: 'Widoki projektu' }).getByRole('link', { name: 'Zadania' }).click();
  await expect(page.getByRole('list', { name: 'Lista czatów' })).toHaveCount(0);
});

projectTest('the owner cancels a chat answer', async ({ page }) => {
  await page.goto('/');
  const start = page.getByRole('region', { name: 'Nowy czat' });
  await start.getByLabel('Agent', { exact: true }).selectOption('demo');
  await start.getByLabel('Pierwsza wiadomość').fill('pisz wolno');
  await start.getByLabel('Pierwsza wiadomość').press('Enter');
  await expect(page).toHaveURL(/#\/czaty\//);
  await expect(page.getByText('Provider testowy odebrał polecenie.')).toBeVisible();
  await page.getByRole('button', { name: 'Zatrzymaj odpowiedź' }).click();
  const answer = page.getByRole('list', { name: 'Wiadomości' }).getByRole('article', { name: 'Odpowiedź: Provider testowy' });
  await expect(answer).toContainText('Anulowany');
  await expect(page.getByLabel('Wiadomość', { exact: true })).toBeEnabled();
});

projectTest('a thinking model shows the stage with a running timer, then the answer', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const start = page.getByRole('region', { name: 'Nowy czat' });
  await start.getByLabel('Agent', { exact: true }).selectOption('demo');
  await start.getByLabel('Pierwsza wiadomość').fill('pomyśl i odpowiedz');
  await start.getByLabel('Pierwsza wiadomość').press('Enter');
  await expect(page).toHaveURL(/#\/czaty\//);
  const answer = page.getByRole('list', { name: 'Wiadomości' }).getByRole('article', { name: 'Odpowiedź: Provider testowy' });
  await expect(answer.locator('details.thought[open]')).toContainText('Symulowane rozumowanie');
  await page.clock.fastForward(1100);
  const timer = answer.getByText(/^Model myśli… · \d+ s$/);
  await expect(timer).toBeVisible();
  const elapsed = async () => Number((await timer.innerText()).match(/(\d+) s$/)[1]);
  const first = await elapsed();
  await page.clock.fastForward(1100);
  await expect.poll(elapsed).toBeGreaterThan(first);
  await expect(answer).toContainText('Symulowana odpowiedź na: pomyśl i odpowiedz');
  await expect(answer).not.toContainText('Model myśli');
  const thought = answer.locator('details.thought');
  await expect(thought.locator('summary')).toHaveText(/^Proces myślowy · \d+ s$/);
  await expect(thought).not.toHaveAttribute('open', '');
  await thought.locator('summary').click();
  await expect(thought).toContainText('Symulowane rozumowanie: rozważam polecenie.');
  await answer.getByText('Kroki i użycie').click();
  await expect(answer).toContainText(/Model myślał \d+(\.\d+)? s, teraz pisze odpowiedź\./);
  await expect(answer.getByLabel('Oś zdarzeń')).not.toContainText('Symulowane rozumowanie');
  await page.reload();
  const again = page.getByRole('list', { name: 'Wiadomości' }).getByRole('article', { name: 'Odpowiedź: Provider testowy' });
  await again.locator('details.thought summary').click();
  await expect(again.locator('details.thought')).toContainText('Symulowane rozumowanie: rozważam polecenie.');
});

projectTest('start page shows errors with a retry and unknown run states', async ({ page, project }) => {
  let failing = true;
  await page.route('**/api/v1/workspaces', (route) => (failing ? route.abort() : route.fallback()));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Lokalny serwer jest niedostępny.');

  failing = false;
  await page.route('**/api/v1/runs?workspaceId=' + project.id, (route) =>
    route.fulfill({ json: [{ workspaceId: project.id, status: 'mystery' }] }));
  await page.getByRole('button', { name: 'Spróbuj ponownie' }).click();
  await expect(page.getByRole('list', { name: 'Lista projektów' }).getByRole('listitem', { name: 'Projekt E2E' })).toContainText('Nieznany');
});

projectTest('narrow screen keeps navigation and content within the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Główna nawigacja' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('link', { name: 'Projekt E2E' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

projectTest('a run that is thinking still shows its status and can be cancelled', async ({ page }) => {
  await openTasks(page);
  // The test provider knows "pomyśl" and "wolno"; without a pick the first ready agent would get the task.
  await page.getByLabel('Agent', { exact: true }).selectOption('demo');
  await page.getByLabel('Zadanie', { exact: true }).fill('pomyśl wolno');
  await page.getByRole('button', { name: 'Uruchom' }).click();
  await expect(page).toHaveURL(/#\/runy\//);
  const head = page.getByRole('region', { name: /^Run / }).locator('.card-head');
  const steps = page.getByRole('list', { name: 'Oś zdarzeń' });
  await expect(steps).toContainText('Model myśli…', { timeout: 10000 });
  await expect(head.getByText('W toku', { exact: true })).toBeVisible();
  await expect(steps).toContainText('Model myślał');
  await expect(head.getByText('W toku', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Anuluj' }).click();
  await expect(head.getByText('Anulowany', { exact: true })).toBeVisible();
  await expect(steps).toContainText('Provider testowy zatrzymał się przed odpowiedzią.');
});

projectTest('the Uncensored page lists the catalogue with install state and fit, and the chat groups those models', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Uncensored' }).click();
  await expect(page).toHaveURL(/#\/uncensored$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Uncensored' })).toBeVisible();
  const catalogue = page.getByRole('list', { name: 'Katalog modeli' });
  await expect(catalogue.getByRole('listitem')).toHaveCount(8);
  const light = catalogue.getByRole('listitem').filter({ hasText: 'Qwen 3.5 9B Abliterated' });
  await expect(light).toContainText('Zainstalowany');
  await expect(light).toContainText('myśli');
  await expect(catalogue.getByRole('listitem').filter({ hasText: 'Mistral Small 24B Abliterated' })).toContainText('Do pobrania');
  await expect(page.getByRole('region', { name: 'Inne zainstalowane modele' })).toContainText('demo-model:latest');

  await page.goto('/#/');
  const start = page.getByRole('region', { name: 'Nowy czat' });
  await start.getByLabel('Agent', { exact: true }).selectOption('ollama');
  const group = start.getByLabel('Model', { exact: true }).locator('optgroup[label="Uncensored"]');
  await expect(group.locator('option')).toHaveText(['Qwen 3.5 9B Abliterated']);
});

test('a catalogue model downloads with progress, then deletes after a confirmation', async ({ page }) => {
  await page.goto('/#/uncensored');
  const catalogue = page.getByRole('list', { name: 'Katalog modeli' });
  const card = catalogue.getByRole('listitem').filter({ hasText: 'Qwen 3 14B Abliterated' });
  await expect(card).toContainText('Do pobrania');
  await card.getByRole('button', { name: 'Pobierz' }).click();
  await expect(card).toContainText('Zainstalowany', { timeout: 15000 });

  await card.getByRole('button', { name: 'Usuń' }).click();
  const confirm = page.getByRole('dialog', { name: 'Usunąć model?' });
  await expect(confirm).toContainText('huihui_ai/qwen3-abliterated:14b');
  await expect(confirm).toContainText('Nie da się tego cofnąć');
  await confirm.getByRole('button', { name: 'Anuluj' }).click();
  await expect(card).toContainText('Zainstalowany');
  await card.getByRole('button', { name: 'Usuń' }).click();
  await confirm.getByRole('button', { name: 'Usuń model' }).click();
  await expect(card).toContainText('Do pobrania');
});

test('a slow download shows its progress and can be stopped', async ({ page }) => {
  await page.goto('/#/uncensored');
  const card = page.getByRole('list', { name: 'Katalog modeli' }).getByRole('listitem').filter({ hasText: 'Mistral Small 24B Abliterated' });
  await card.getByRole('button', { name: 'Pobierz' }).click();
  await expect(card.getByRole('progressbar')).toBeVisible();
  await expect(card).toContainText(/Pobieranie \d+ %/);
  await card.getByRole('button', { name: 'Przerwij' }).click();
  await expect(card).toContainText('Pobieranie przerwane');
  await expect(card.getByRole('button', { name: 'Pobierz' })).toBeEnabled();
});

projectTest('terminal buttons ask AICC for a terminal in the project or for a catalogue command, and show the command when none is found', async ({ page, project }) => {
  const requests = [];
  await page.route('**/api/v1/terminal', async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    await route.fulfill({ json: body.commandId ? { state: 'copy', command: 'ollama run huihui_ai/qwen3.5-abliterated:9b', directory: '/home/test' } : { state: 'opened', terminal: 'wt.exe' } });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('link', { name: 'Projekt E2E' }).click();
  await page.getByRole('button', { name: '⌨ Otwórz terminal' }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({ workspaceId: project.id });

  await page.goto('/#/uncensored');
  const card = page.getByRole('list', { name: 'Katalog modeli' }).getByRole('listitem').filter({ hasText: 'Qwen 3.5 9B Abliterated' });
  await card.getByRole('button', { name: '▶ Uruchom w terminalu' }).click();
  await expect(card.getByRole('status').filter({ hasText: 'Nie znaleziono terminala' })).toContainText('ollama run huihui_ai/qwen3.5-abliterated:9b');
  expect(requests[1]).toEqual({ commandId: 'ollama-run', model: 'huihui_ai/qwen3.5-abliterated:9b' });
});

test('setup guides show commands for this system with checks, and a remote install script runs only after a confirmation', async ({ page }) => {
  const requests = [];
  await page.route('**/api/v1/terminal', async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ json: { state: 'opened', terminal: 'test' } });
  });
  await page.goto('/#/ustawienia');
  const providers = page.getByRole('region', { name: 'Połączenia z agentami' });
  const codex = providers.getByRole('listitem', { name: 'Codex' });
  await expect(codex).toContainText('npm install -g @openai/codex');
  await codex.getByText('Jak podłączyć Codex').click();
  await expect(codex.getByRole('status').first()).toContainText('gotowe');

  const claude = providers.getByRole('listitem', { name: 'Claude Code' });
  await claude.getByText('Jak podłączyć Claude Code').click();
  const install = claude.getByRole('listitem').filter({ hasText: 'natywnym instalatorem' });
  await install.getByRole('button', { name: '▶ Uruchom w terminalu' }).click();
  const confirm = page.getByRole('dialog', { name: 'Uruchomić to polecenie?' });
  await expect(confirm).toContainText('https://claude.ai');
  await confirm.getByRole('button', { name: 'Anuluj' }).click();
  expect(requests).toHaveLength(0);
  await install.getByRole('button', { name: '▶ Uruchom w terminalu' }).click();
  await confirm.getByRole('button', { name: 'Uruchom w terminalu' }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual({ commandId: 'claude-install', confirmed: true });

  const environment = page.getByRole('region', { name: 'Środowisko' });
  await expect(environment).toContainText('OLLAMA_KV_CACHE_TYPE');
  await expect(page.getByRole('region', { name: 'Konfiguracja' })).toContainText('Potem uruchom AICC ponownie.');
});

test('model settings save per model with checked ranges and go back to the defaults', async ({ page }) => {
  await page.goto('/#/uncensored');
  const card = page.getByRole('list', { name: 'Katalog modeli' }).getByRole('listitem').filter({ hasText: 'Qwen 3.5 9B Abliterated' });
  await card.getByText('Ustawienia modelu').click();
  const form = card.getByRole('form', { name: 'Ustawienia huihui_ai/qwen3.5-abliterated:9b' });
  await form.getByLabel('Długość kontekstu (tokeny)').fill('100');
  await expect(form.getByText('Podaj liczbę całkowitą od 512 do 131072.')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Zapisz' })).toBeDisabled();
  await form.getByLabel('Długość kontekstu (tokeny)').fill('16384');
  await expect(form).toContainText('VRAM');
  await form.getByLabel('Temperatura').fill('0,6');
  await form.getByLabel('Czas w pamięci po runie').fill('10m');
  await form.getByLabel('Prompt systemowy').fill('Odpowiadaj krótko.');
  await form.getByRole('button', { name: 'Zapisz' }).click();
  await expect(form.getByRole('status')).toContainText('Zapisano');
  await expect(card.getByText('Ustawienia modelu · własne')).toBeVisible();

  await page.reload();
  const again = page.getByRole('list', { name: 'Katalog modeli' }).getByRole('listitem').filter({ hasText: 'Qwen 3.5 9B Abliterated' });
  await again.getByText('Ustawienia modelu · własne').click();
  await expect(again.getByLabel('Długość kontekstu (tokeny)')).toHaveValue('16384');
  await expect(again.getByLabel('Temperatura')).toHaveValue('0.6');
  await again.getByRole('button', { name: 'Przywróć domyślne' }).click();
  await expect(again.getByRole('status')).toContainText('Przywrócono');
  await expect(again.getByLabel('Długość kontekstu (tokeny)')).toHaveValue('');

  const others = page.getByRole('region', { name: 'Inne zainstalowane modele' });
  await expect(others.getByText('Ustawienia modelu').first()).toBeVisible();
});

projectTest('the project shows its files read-only with secrets locked, and its changes as a diff', async ({ page, projectDirectory }) => {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=AICC e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: projectDirectory, stdio: 'pipe' });
  await page.clock.install();
  let changesRequests = 0;
  page.on('request', (request) => { if (/\/api\/v1\/workspaces\/[^/]+\/changes$/.test(request.url())) changesRequests += 1; });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Główna nawigacja' }).getByRole('link', { name: 'Projekt E2E' }).click();
  const changeTab = page.getByRole('navigation', { name: 'Widoki projektu' }).getByRole('link', { name: /^Zmiany/ });
  await expect(changeTab).toBeVisible();
  expect(changesRequests, 'opening a project must not request the diff').toBe(0);
  await changeTab.click();
  await expect(page.getByText('Projekt nie jest repozytorium Git')).toBeVisible();
  expect(changesRequests).toBeGreaterThan(0);

  await writeFile(join(projectDirectory, 'notatki.md'), 'jeden\ndwa\n');
  await writeFile(join(projectDirectory, '.env'), 'TOKEN=e2e-tajne\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  await writeFile(join(projectDirectory, 'notatki.md'), 'jeden\nDWA\ntrzy\n');

  await page.getByRole('navigation', { name: 'Widoki projektu' }).getByRole('link', { name: 'Pliki' }).click();
  const files = page.getByRole('navigation', { name: 'Pliki projektu' });
  await expect(files.getByText('🔒 .env')).toBeVisible();
  await files.getByRole('button', { name: 'notatki.md' }).click();
  await expect(page.getByRole('region', { name: 'Podgląd notatki.md' })).toContainText('trzy');

  await changeTab.click();
  const changes = page.getByRole('region', { name: 'Zmiany w projekcie' });
  await expect(page.getByRole('navigation', { name: 'Widoki projektu' }).getByRole('link', { name: 'Zmiany (1)' })).toBeVisible();
  const change = changes.getByRole('listitem').filter({ hasText: 'notatki.md' });
  await expect(change).toContainText('zmieniony');
  await expect(change).toContainText('+2');
  await expect(change).toContainText('−1');
  await expect(change.getByRole('row', { name: '+DWA' })).toBeVisible();
  await expect(change.getByRole('row', { name: '-dwa' })).toBeVisible();
  await expect(page.getByText('e2e-tajne')).toHaveCount(0);
  await writeFile(join(projectDirectory, 'notatki.md'), 'dalsza zmiana\n');
  const beforeRefresh = changesRequests;
  await page.clock.fastForward(5100);
  await expect(change.getByRole('row', { name: '+dalsza zmiana' })).toBeVisible();
  expect(changesRequests).toBeGreaterThan(beforeRefresh);
});
