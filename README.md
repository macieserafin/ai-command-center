# AI Command Center

## Stan projektu

**Przed MVP.** Interfejs pozwala dodać lokalny projekt, rozmawiać z agentami w czatach, uruchamiać pojedyncze zadania i śledzić ich zdarzenia oraz użycie. Podłączeni są providerzy Ollama (lokalnie), Codex i Claude Code, oba w profilu tylko do odczytu katalogu projektu, oraz provider testowy. Pod spodem działają SQLite, lokalne API na loopback i trwała kolejka zadań.

AICC to narzędzie na własny użytek: działa lokalnie i nie jest hostowane. Kod jest publiczny do wglądu.

## Uruchomienie

- `pnpm app` uruchamia AICC i otwiera je we własnym oknie: Edge albo Chrome w trybie aplikacji, bez paska adresu i kart, z osobnym profilem obok bazy danych. Gdy AICC już działa, polecenie tylko otwiera okno. Bez Edge i Chrome AICC otwiera się w domyślnej przeglądarce.
- `pnpm start` uruchamia sam serwer; UI jest pod `http://127.0.0.1:4310` (port zmienisz zmienną `AICC_PORT`).
- Zamknięcie okna nie zatrzymuje serwera. Serwer kończy się razem z konsolą, w której działa (Ctrl+C).

## Czaty i zadania

- **Czat** należy do projektu. Agenta i model wybierasz przy każdej wiadomości. Gdy odpowiada ten sam agent co poprzednio, AICC wznawia jego własną sesję (Claude Code: `--resume`, Codex: `thread/resume`), więc agent pamięta swoje wcześniejsze kroki. Po zmianie agenta nowy agent dostaje całą dotychczasową rozmowę jako historię. Gdy sesji nie da się wznowić, AICC zaczyna nową z historią.
- **Zadanie** to jedno polecenie bez historii, w zakładce Zadania projektu.
- **Równoległość:** runy różnych agentów i projektów idą naraz. Limit na agenta: Ollama 1, Codex 2, Claude Code 2 (`AICC_OLLAMA_PARALLEL`, `AICC_CODEX_PARALLEL`, `AICC_CLAUDE_PARALLEL`, 1–16); nadmiar czeka w kolejce. Kolejna wiadomość czatu czeka na odpowiedź poprzedniej.
- **Anulowanie:** zadanie i odpowiedź w czacie można zatrzymać. Zadanie z kolejki jest anulowane od razu. Działające czeka na potwierdzenie agenta: potwierdzone daje status *Anulowany*, brak potwierdzenia w 15 s daje *Przerwany* (skutek niepewny, bez automatycznego ponowienia).
- Ustawienia pokazują stan agentów, instrukcje podłączenia i bieżącą konfigurację.

## Claude Code i Codex na własnych kontach

AICC uruchamia Claude Code i Codex zainstalowane przez użytkownika. **Logujesz się sam**, w samym narzędziu (`claude auth login`, logowanie w Codex). AICC nie obsługuje logowania, nie czyta, nie zapisuje i nie przekazuje danych logowania ani tokenów.

- Claude Code działa na subskrypcji Claude, gdy jesteś w nim zalogowany. Run zużywa limit subskrypcji, a koszt pokazany po runie to wartość referencyjna, nie rozliczenie. `ANTHROPIC_API_KEY` z otoczenia AICC nie trafia wtedy do Claude Code.
- Bez logowania, albo z `AICC_CLAUDE_AUTH=api-key`, Claude Code używa klucza `ANTHROPIC_API_KEY` i limitu kosztu `AICC_CLAUDE_MAX_BUDGET_USD` (domyślnie 1 USD).
- W obu trybach run nie ładuje hooków, wtyczek, serwerów MCP, skilli ani CLAUDE.md z Twoich ustawień. Jeśli Claude Code zgłosi którekolwiek z nich, AICC zatrzymuje run.

## O projekcie

AI Command Center (AICC) ma być lokalnym centrum do uruchamiania i nadzorowania pracy agentów AI od różnych dostawców. Użytkownik ma móc powiązać pracę agentów z projektami, zarządzać ich uprawnieniami i sprawdzać dostępne dane o użyciu.
