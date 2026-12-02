# AI Command Center

AI Command Center (AICC) to projekt lokalnej aplikacji do zarządzania pracą agentów AI od różnych dostawców. Jej celem jest zapewnienie jednego miejsca, w którym użytkownik może uruchamiać agentów, śledzić ich pracę i wiązać wyniki z projektami.

AICC ma łączyć historię sesji i artefaktów z kontrolą uprawnień, zatwierdzaniem działań i informacjami o zużyciu modeli. Centrum ma współpracować zarówno z modelami działającymi lokalnie, jak i z usługami zewnętrznymi.

## Stan projektu

Repozytorium zawiera działający fundament aplikacji. Lokalny serwer udostępnia ekran stanu połączenia i endpoint `GET /api/health`. Osobne polecenie sprawdza start procesu workera i jego kontrakt gotowości.

## Uruchomienie lokalne

Wymagane są Node.js 24 LTS (od 24.16) i pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm start
```

Interfejs działa pod `http://127.0.0.1:4310`. `pnpm test` buduje workspace i sprawdza lokalne HTTP, serwowanie interfejsu oraz gotowość workera.
