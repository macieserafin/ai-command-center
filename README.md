# AI Command Center

AI Command Center (AICC) to projekt lokalnej aplikacji do zarządzania pracą agentów AI od różnych dostawców. Jej celem jest zapewnienie jednego miejsca, w którym użytkownik może uruchamiać agentów, śledzić ich pracę i wiązać wyniki z projektami.

AICC ma łączyć historię sesji i artefaktów z kontrolą uprawnień, zatwierdzaniem działań i informacjami o zużyciu modeli. Centrum ma współpracować zarówno z modelami działającymi lokalnie, jak i z usługami zewnętrznymi.

## Stan projektu

Repozytorium zawiera działający fundament aplikacji. Serwer udostępnia ekran stanu połączenia, `GET /api/health` oraz lokalne API rejestracji workspace. Projekty są przechowywane w SQLite. Osobne polecenie sprawdza gotowość workera.

## Uruchomienie lokalne

Wymagane są Node.js 24 LTS (od 24.16) i pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm start
```

Interfejs działa pod `http://127.0.0.1:4310`. `pnpm test` buduje workspace i sprawdza lokalne HTTP, serwowanie interfejsu oraz gotowość workera.

## Dane lokalne

Serwer zapisuje `aicc.sqlite` w katalogu `aicc` wewnątrz katalogu danych użytkownika. `AICC_DATA_DIR` pozwala wskazać inny bezwzględny katalog na dysku lokalnym. API rejestracji dostępne jest pod `/api/v1/workspaces` po otwarciu sesji na tym samym originie przez `POST /api/v1/session`.

Po pierwszym uruchomieniu można utworzyć migawkę poleceniem `pnpm database backup kopia.sqlite`. Aby odtworzyć migawkę, wskaż świeży katalog przez `AICC_DATA_DIR` i wykonaj `pnpm database restore kopia.sqlite`. Kopia i odtwarzanie wymagają nowego pliku docelowego.
