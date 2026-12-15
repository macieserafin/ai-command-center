import { SETUP_PATH, TERMINAL_COMMANDS, terminalCommandText } from '@aicc/contracts';
import type { SetupCheckId, SetupState, TerminalCommand, TerminalCommandId, TerminalPlatform } from '@aicc/contracts';
import type { ReactNode } from 'react';
import { api } from './api';
import { useResource } from './resource';
import { Command } from './settings';
import { TerminalButton } from './terminal';

export function useSetup() {
  return useResource(() => api<SetupState>(SETUP_PATH), 'setup');
}

interface Step {
  text: ReactNode;
  commandId?: TerminalCommandId;
  check?: SetupCheckId;
  /** Systems the step is for; all when omitted. */
  only?: TerminalPlatform[];
}

export type GuideId = 'ollama' | 'codex' | 'claude' | 'ollama-env' | 'shortcut';

const link = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer">{text}</a>;

/** Install and set-up steps, 1:1 for the system AICC runs on. Commands come from the AICC catalogue only. */
export const GUIDES: Record<GuideId, { title: string; steps: Step[] }> = {
  ollama: {
    title: 'Jak podłączyć Ollama',
    steps: [
      { text: <>Zainstaluj Ollama przez winget (albo instalatorem z {link('https://ollama.com/download', 'ollama.com/download')}).</>, commandId: 'ollama-install', check: 'ollama-installed', only: ['win32'] },
      { text: <>Pobierz aplikację Ollama z {link('https://ollama.com/download', 'ollama.com/download')}, przenieś ją do Programów i uruchom.</>, check: 'ollama-installed', only: ['darwin'] },
      { text: <>Zainstaluj Ollama oficjalnym skryptem z ollama.com.</>, commandId: 'ollama-install', check: 'ollama-installed', only: ['linux'] },
      { text: <>Uruchom Ollama: aplikację (ikona w zasobniku) albo serwer w terminalu.</>, commandId: 'ollama-serve', check: 'ollama-running' },
      { text: <>Sprawdź wersję.</>, commandId: 'ollama-version' },
      { text: <>Modele pobierzesz na stronie <a href="#/uncensored">Uncensored</a>. Inny adres serwera ustawisz zmienną <code>AICC_OLLAMA_HOST</code> (tylko adres lokalny).</> },
    ],
  },
  codex: {
    title: 'Jak podłączyć Codex',
    steps: [
      { text: <>Zainstaluj Codex CLI (potrzebny {link('https://nodejs.org', 'Node.js')}).</>, commandId: 'codex-install', check: 'codex-found' },
      { text: <>Zaloguj się sam kontem ChatGPT. AICC nie obsługuje logowania.</>, commandId: 'codex-login' },
      { text: <>Jeśli AICC nie znajduje Codex, ustaw <code>AICC_CODEX_PATH</code> na bezwzględną ścieżkę do pliku.</> },
    ],
  },
  claude: {
    title: 'Jak podłączyć Claude Code',
    steps: [
      { text: <>Zainstaluj Claude Code natywnym instalatorem Anthropic ({link('https://code.claude.com/docs/en/setup', 'instrukcja')}).</>, commandId: 'claude-install', check: 'claude-found' },
      { text: <>Zaloguj się sam subskrypcją Claude. AICC nie widzi danych logowania; runy zużywają limit subskrypcji.</>, commandId: 'claude-login' },
      { text: <>Zamiast subskrypcji możesz użyć klucza: <code>ANTHROPIC_API_KEY</code> oraz <code>AICC_CLAUDE_AUTH=api-key</code>. Limit kosztu runu: <code>AICC_CLAUDE_MAX_BUDGET_USD</code>.</> },
      { text: <>Jeśli AICC nie znajduje CLI, ustaw <code>AICC_CLAUDE_PATH</code>.</> },
    ],
  },
  'ollama-env': {
    title: 'Zmienne Ollama dla VRAM',
    steps: [
      { text: <>Ustaw <code>OLLAMA_FLASH_ATTENTION=1</code> i <code>OLLAMA_KV_CACHE_TYPE=q8_0</code> dla swojego konta.</>, commandId: 'ollama-env', check: 'ollama-env', only: ['win32'] },
      { text: <>Zamknij Ollamę w zasobniku (prawy klik na ikonie → Quit) i uruchom ją ponownie, żeby przyjęła zmienne.</>, only: ['win32'] },
      { text: <>Ustaw zmienne dla aplikacji Ollama, potem zamknij ją i uruchom ponownie.</>, commandId: 'ollama-env', check: 'ollama-env', only: ['darwin'] },
      { text: <>Zapisz zmienne w nadpisaniu usługi <code>ollama</code> i uruchom ją ponownie (wymaga <code>sudo</code>).</>, commandId: 'ollama-env', check: 'ollama-env', only: ['linux'] },
    ],
  },
  shortcut: {
    title: 'Skrót AICC na pulpicie',
    steps: [
      { text: <>Utwórz na pulpicie skrót „AI Command Center”, który otwiera AICC we własnym oknie (jak <code>pnpm app</code>), bez szukania terminala.</>, commandId: 'desktop-shortcut', check: 'desktop-shortcut', only: ['win32'] },
      { text: <>Na tym systemie uruchamiaj AICC poleceniem <code>pnpm app</code> w katalogu AICC.</>, only: ['darwin', 'linux'] },
    ],
  },
};

const checkMark = { ok: '✅', missing: '❌', unknown: '❔' } as const;
const checkText = { ok: 'gotowe', missing: 'nie znaleziono', unknown: 'AICC nie może tego sprawdzić' } as const;

/** One guide for the system AICC runs on, with commands, terminal buttons and checks. */
export function SetupSteps({ guide, setup }: { guide: GuideId; setup: SetupState | null }) {
  const platform = setup?.platform;
  const steps = GUIDES[guide].steps.filter((step) => !step.only || (platform && step.only.includes(platform)));
  return (
    <ol className="steps">
      {steps.map((step, index) => {
        const command = step.commandId && platform ? terminalCommandText(step.commandId, platform, undefined, setup?.aiccDirectory, setup?.node) : null;
        const entry: TerminalCommand | null = step.commandId ? TERMINAL_COMMANDS[step.commandId] : null;
        const check = step.check && setup ? setup.checks[step.check] : null;
        return (
          <li key={index}>
            <span>{step.text}</span>
            {command && step.commandId && (
              <span className="step-command">
                <Command>{command}</Command>
                <TerminalButton commandId={step.commandId} className="small" confirmCommand={entry?.confirm ? command : undefined} />
              </span>
            )}
            {check && (
              <span className={`small check check-${check.state}`} role="status">
                {checkMark[check.state]} {checkText[check.state]}{check.detail && check.state === 'ok' ? `: ${check.detail}` : ''}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** The guides that are not about one agent: Ollama variables and the desktop shortcut. */
export function SetupCard() {
  const { resource, reload } = useSetup();
  const setup = resource.state === 'ready' ? resource.data : null;
  return (
    <section className="card" aria-labelledby="setup-heading">
      <div className="card-head">
        <h2 id="setup-heading">Środowisko</h2>
        <button type="button" onClick={reload}>Sprawdź ponownie</button>
      </div>
      <p className="muted small">
        Kroki dla systemu, na którym działa AICC{setup ? ` (${{ win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[setup.platform]})` : ''}.
        {setup?.platform === 'win32' ? ' AICC czyta zmienne na nowo przy każdym sprawdzeniu i każdym terminalu.' : ' Po zmianie zmiennych uruchom AICC ponownie, aby je zobaczyło.'}
      </p>
      <h3>{GUIDES['ollama-env'].title}</h3>
      <SetupSteps guide="ollama-env" setup={setup} />
      <h3>{GUIDES.shortcut.title}</h3>
      <SetupSteps guide="shortcut" setup={setup} />
    </section>
  );
}
