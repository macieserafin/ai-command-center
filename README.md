# AI Command Center

AI Command Center (AICC) to projekt lokalnej aplikacji do uruchamiania i nadzorowania pracy agentów AI od różnych dostawców. Użytkownik ma móc powiązać uruchomienia z projektem, zobaczyć ich przebieg, zarządzać uprawnieniami i sprawdzić dostępne dane o użyciu.

## Stan projektu

Projekt jest w fazie Discovery. Pierwsze wydanie ma pokryć uruchomienie zadań na Ollama i Codex, podgląd zdarzeń, anulowanie, historię sesji i eksport dostępnych metryk. Dane niedostępne oznaczamy jako `unknown`. Plan techniczny przewiduje lokalny control plane i odizolowany proces wykonawczy.

## Praca na zgłoszeniach

Zgłoszenie jest źródłem zakresu i stanu zadania. Używamy stałych identyfikatorów `AICC-NNN`, żeby dało się powiązać zgłoszenie z branchem, dokumentacją i wynikiem pracy agenta.

### Opis zgłoszenia

- Cel, zakres i zależności.
- Agenta lub rolę prowadzącą, wymagany skill oraz potrzebne uprawnienia.
- Kryteria akceptacji, oczekiwane testy i przewidywane pliki do zmiany.
- Wymagany przegląd i ryzyka wpływające na wdrożenie.

### Przepływ pracy

Przepływ zadania to **Backlog → Gotowe → W toku → Przegląd → Zakończone**. Stan **Zablokowane** zawiera przyczynę i informację o potrzebnej decyzji. Jedno zadanie ma jednego prowadzącego i jeden branch, np. `aicc-001/mvp-scope`. Równoległe zadania pracują w osobnych worktrees. Zgłoszenie zamykamy po weryfikacji kryteriów i połączeniu zmian, jeśli zadanie obejmuje commit.

### Widoczność kodu i zgłoszeń

Repozytorium kodu AICC ma być publiczne. GitHub Issues w repozytorium kodu są miejscem na zgłoszenia błędów, propozycje funkcji i zadania przeznaczone do publicznej dyskusji. Dla wewnętrznego backlogu proponujemy osobne prywatne repozytorium `aicc-planning` z GitHub Issues. Identyfikator `AICC-NNN` pozwala powiązać pracę bez kopiowania prywatnego opisu do publicznych PR-ów i commitów. Klucze, poświadczenia i niezredagowane logi pozostają poza zgłoszeniami.

## Pierwsze zgłoszenia do założenia

| ID | Zadanie | Rola prowadząca |
| --- | --- | --- |
| `AICC-001` | Ustalić zakres MVP i scenariusz odbioru | Product Owner |
| `AICC-002` | Utrwalić audyt OSS, licencje i decyzje o ponownym użyciu | Researcher |
| `AICC-003` | Opisać granice architektury, izolację i model zagrożeń | Architect |
| `AICC-004` | Zweryfikować możliwości, logowanie i zasady integracji providerów | Integration Engineer |
| `AICC-005` | Przygotować główne przepływy UI i plan testów | Product Designer |
