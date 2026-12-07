# TODO: sheets-api — cache / recache / prewarm

Cel: API działa 24/7 (70+ dni bez restartu) bez zbędnych downloadów z Google,
bez rosnącej pamięci/logów i z przewidywalnym zachowaniem na przełomie roku.

Stan kodu na: 2026-12-07 (`main`, po dodaniu `getActiveYears()`).
Numery linii odnoszą się do tego stanu.

---

## 0. Model docelowy (do niego prowadzą zadania z sekcji Major)

Dziś jednostką cache jest **pojedynczy tab**, ale jednostką pobierania z Google
jest **cały dokument** (`downloadAsXLSX()` zawsze ściąga cały skoroszyt —
`src/services/GoogleSheetsRepository.ts:33`). Z tego rozjazdu biorą się prawie
wszystkie problemy poniżej (pełny download dla jednego tabu, brak wiedzy, czy
tab istnieje, sieroty po usuniętych tabach, wiele równoległych downloadów).

Docelowo: **snapshot dokumentu** (`sheetType + year`) jako jednostka.

```ts
// src/services/DocumentStore.ts (nowy) — szkic
interface DocumentSnapshot {
  key: string            // 'static' | `dynamic_${year}`
  tabs: Set<string>      // znormalizowane nazwy tabów z ostatniego pełnego pobrania
  loadedAt: number       // timestamp ostatniego udanego pobrania
  lastAccessAt: number   // do eviction nieaktywnych lat
  failedAt?: number      // cooldown po błędzie
}
// + Map<key, Promise<void>> inFlight — max 1 pobranie dokumentu naraz
```

Zasady:

| Sytuacja | Zachowanie |
|---|---|
| Tab w cache, świeży | `cache` (bez zmian) |
| Tab w cache, `age > TTL` | oddaj od razu (`cache-stale`), odśwież **dokument** w tle |
| Tab nie w cache, snapshot dokumentu istnieje | **404 od razu**, zero requestów do Google |
| Tab nie w cache, brak snapshotu (np. stary rok po restarcie) | jedno pobranie **całego dokumentu** (deduplikowane), potem odpowiedź z cache albo 404 |
| `/:sheet_tab/force-refresh` | pobranie całego dokumentu, sync wszystkich tabów; jeśli tab nie istnieje → 404 + usunięcie klucza |
| Tick refreshera | `recache('everything')` dla `globalTranslations` + `getActiveYears()` |

Sync dokumentu = `set` wszystkich tabów z XLSX **+ `del` kluczy tego dokumentu,
których nie ma w XLSX** + aktualizacja `tabs` / `loadedAt`.

Konsekwencja dla użytkownika: nowy tab dodany w arkuszu jest widoczny po
najbliższym ticku (≤ `workerInterval` = 10 min) albo od razu po
`force-refresh`. Figma plugin ma już przycisk **Recache Sheet**, który woła
`/:year/:tab/force-refresh` (`apps/docs/content/figma/plugins.mdx:61`) — to jest
właściwa ścieżka „chcę teraz”.

---

## 🔴 Major

Kolejność wdrażania: **1 → 2 → 3 → 4**. 1–3 to jeden refaktor (model z sekcji 0),
4 jest niezależne i można je zrobić od razu.

### [ ] 1. `DocumentStore`: snapshot + deduplikacja pobrań dokumentu

**Problem:**
- Miss w `getTab` (`src/utils/Sheet.ts:121-126`) pobiera cały XLSX dla
  jednego tabu i cache'uje tylko ten tab.
- Brak deduplikacji: `cache.renew()` (`src/services/Cache.ts:145-166`) dedupuje
  per **klucz tabu**, a ścieżka miss wcale. N równoległych requestów / N stale
  tabów tego samego roku = N downloadów tego samego dokumentu.
- Request o nieistniejący tab (literówka, bot, stary link) = pełny download +
  parse w workerze przy **każdym** requeście.

**Zmiana:**
- Nowy `src/services/DocumentStore.ts` z `sync(sheetType, year)`:
  deduplikowany (`inFlight` per dokument), zawsze `'everything'`, aktualizuje
  snapshot.
- `Sheet.populateCache()` (`Sheet.ts:158-202`) staje się cienką nakładką na
  `DocumentStore.sync()`; `prewarm` / `recache` zostają jako publiczne API.
- `Sheet.getTab()` wg tabeli z sekcji 0 (miss + snapshot → 404 bez downloadu).
- `Sheet.forceRefresh()` (`Sheet.ts:142-156`) → `DocumentStore.sync()`; potem
  sprawdzenie, czy tab jest w snapshocie.
- `cache.renew()` → deleguje do `DocumentStore.sync()` (albo usunąć, jeśli nie
  będzie innych wywołań).

**Akceptacja:**
- 20 równoległych `GET /dynamic/2026/<nowy_tab>` → w logach 1× download.
- `GET /dynamic/2026/nie_istnieje` przy istniejącym snapshocie → 404, 0
  requestów do Google.
- `GET /dynamic/2025/<tab>` po restarcie → 1 download całego 2025, kolejne
  taby 2025 z cache.

### [ ] 2. Sync usuwa sieroty (usunięte / przemianowane taby)

**Problem:** `populateCache()` tylko robi `set` (`Sheet.ts:176-187`), nigdy
nie usuwa. Usunięty tab: po TTL `getTab` → `renew` → `forceRefresh` dostaje 404
→ błąd połknięty w `Cache.renew` → `getTab` zwraca **stary wpis** z etykietą
`dataOrigin: 'googleAPI'` (`Sheet.ts:96-106`). Każdy kolejny request = znowu
pełny download, w nieskończoność.

**Zmiana:** w `DocumentStore.sync()` po udanym pobraniu `cache.del()` dla
kluczy z prefiksem dokumentu (`dynamic_${year}_` / `static_`), których nie ma
w wyniku. Zależy od #1.

**Uwaga:** usuwać **tylko po udanym** pobraniu i sparsowaniu. Pusty/nieudany
wynik nie może wyczyścić cache (worker zwraca `null` przy błędzie —
`src/workers/xlsx.worker.ts`).

**Akceptacja:** usunięcie tabu w arkuszu → po najbliższym ticku
`GET /dynamic/<rok>/<tab>` = 404, klucza nie ma w `cache.keys()`.

### [ ] 3. Stale-while-revalidate + cooldown po błędzie

**Problem:** `age > TTL` (`Sheet.ts:92-96`) → request **czeka** na Google.
Najgorszy przypadek per request:
`loadInfo` 30 s (`googleAuth.ts:24`) + 3 × 60 s download
(`GoogleSheetsRepository.ts:5,13`) + backoff 2 s + 4 s ≈ **3,6 min**.
Po porażce nie ma cooldownu, więc każdy następny request znowu czeka.
Dla lat aktywnych to rzadkie (tick co 10 min < TTL 30 min), ale dotyczy
lat nieaktywnych i każdej dłuższej awarii Google.

**Zmiana:**
- `age > TTL` → zwróć dane od razu, `DocumentStore.sync()` odpal w tle
  (bez `await`).
- Po błędzie sync ustaw `failedAt`; kolejne próby w tle nie częściej niż co
  np. 60 s (`settings.syncFailureCooldown`).
- Nowa wartość `dataOrigin: 'cache-stale'` → dopisać do enumu w
  `src/types/api-response.ts:18` i `src/types/cache/Result.ts:8`. Sprawdzić,
  czy Figma plugin nie wali się na nieznanej wartości.

**Akceptacja:** przy odciętym Google (np. złe ID w `spreadsheets.json` na
lokalu) request o stary tab odpowiada < 100 ms ze stale danymi; w logach
max 1 próba sync na minutę.

### [ ] 4. Logi: token w logach, tryb dev na produkcji, brak rotacji

**Problem:**
- `Hermes.error('Error in getNewData:', err)` (`src/utils/Sheet.ts:63`) zrzuca
  cały `HTTPError` z ky, łącznie z nagłówkiem
  `authorization: Bearer ya29...` — to jest ten log z 403. Przy błędzie w
  refresherze: co 10 min.
- `apps/sheets/package.json` → `"start": "NODE_ENV=development bun run ..."`
  — produkcja działa w trybie development, więc `Hermes.log` / `Hermes.debug`
  (`src/utils/Logger.ts`) logują każdy cache HIT. `env_production` z
  `ecosystem.config.js` tego nie nadpisze (skrypt ustawia zmienną sam).
- `ecosystem.config.js` pisze do `logs/turbo-monorepo.{out,err}.log` bez
  rotacji.

**Zmiana:**
- Helper `formatError(err)` w `src/utils/Logger.ts`: `message`,
  `response?.status`, `request?.url` — bez nagłówków. Użyć we wszystkich
  `Hermes.error(..., err)`.
- `start` → `NODE_ENV=production`, `dev` zostaje `development`.
- Serwer: `pm2 install pm2-logrotate` + `pm2 set pm2-logrotate:max_size 50M`,
  `pm2 set pm2-logrotate:retain 14`.

**Akceptacja:** `grep -c "ya29" logs/*.log` = 0 po deployu; w logach brak
linii `✓ Cache HIT`.

---

## 🟡 Minor

### [ ] 5. Lista tabów z Google nigdy nie traci usuniętych tabów (70 dni uptime)

**Problem:** `GoogleSpreadsheet` jest tworzony raz na start
(`src/googleAuth.ts:12-22`). `loadInfo()` w `google-spreadsheet@5.2.0` tylko
dodaje/aktualizuje taby w `_rawSheets` (`_updateOrCreateSheet`), **nigdy nie
usuwa**. Usunięty tab zostaje w `sheetsByIndex` / `sheetsById` do restartu →
`/misc/getCachedTabs/:year` i `/misc/resolveTabName` zwracają taby, których już
nie ma.

**Zmiana:** `doc.resetLocalCache()` przed `loadInfo()` w
`loadInfoWithTimeout()` (`googleAuth.ts:26-48`).

**Akceptacja:** usunięcie tabu w arkuszu → `getCachedTabs/<rok>` nie zwraca go
bez restartu.

### [ ] 6. `getCachedTabs` / `resolveTabName` robią request do Google przy każdym wywołaniu

**Problem:** `src/utils/getCachedTabs.ts:33`, `src/utils/getTabNameById.ts:4`
→ `getDynamicTranslations()` → `loadInfo()` za każdym razem. Ryzyko quota
Sheets API (limit per minute). Endpoint nazywa się „getCachedTabs”, a nie
czyta z cache.

**Zmiana:**
- `getCachedTabs` → `DocumentStore` snapshot (`tabs`, `loadedAt`) — zero
  requestów.
- `resolveTabName` potrzebuje mapowania `gid → title` (XLSX go nie ma) →
  `loadInfo()` i tak jest wołane w każdym sync (`fetchDocumentBuffer`), więc
  zapamiętać `sheetsById` przy sync i używać, jeśli `loadedAt` < `workerInterval`;
  inaczej `loadInfo()`. Zależy od #1 i #5.

### [ ] 7. Twardy limit ticka i timeouty nie przerywają pracy

**Problem:**
- `Promise.race` w `CacheRefresher.ts:68-76` po 10 min odpuszcza i ustawia
  `isRenewing = false` (`:80`), ale `tickWork()` dalej działa → kolejny tick
  może iść równolegle.
- To samo w `GoogleSheetsRepository.ts:34-40` i `googleAuth.ts:32-40`:
  po timeoucie request dalej leci w tle. ky w `google-spreadsheet` ma
  `timeout: 180000` i domyślny `retry.limit: 2` (ky 1.14.3, retry dla
  408/413/429/5xx) → jeden „zatimeoutowany” download może żyć ~9 min.
- Timery z `race` nie są czyszczone (`clearTimeout`).

**Zmiana:**
- `isRenewing = false` dopiero gdy `tickWork()` faktycznie się skończy
  (`tickWork().finally(...)`); timeout tylko loguje ostrzeżenie.
- Przy #1 dedup w `DocumentStore` i tak blokuje równoległe pobranie tego
  samego dokumentu.
- `clearTimeout` w `finally` we wszystkich trzech miejscach.
- Opcjonalnie: `new GoogleSpreadsheet(id, auth, { retryConfig: { limit: 0 } })`
  — retry robimy sami w `fetchDocumentBuffer`, podwójny retry nie ma sensu.

### [ ] 8. Przejście roku: poprzedni rok wypada z odświeżania 1 stycznia

**Problem:** `getActiveYears()` (`src/utils/activeYears.ts`) od 1.01 zwraca
tylko nowy rok. Newslettery na przełomie roku mogą czytać grudniowe taby
z poprzedniego roku.

**Zmiana:** `settings.prevYearLagDays` (np. 21) w `src/config/index.ts`,
symetrycznie do `nextYearLeadDays`. Z #3 to tylko optymalizacja (stale
i tak nie blokuje), więc niski priorytet.

### [ ] 9. `recacheIn` kłamie dla lat nieaktywnych

**Problem:** `calcRecacheIn()` (`Sheet.ts:9-28`, zduplikowane w
`getCachedTabs.ts:7-26`) zakłada, że każdy klucz odświeży najbliższy tick.
Refresher odświeża tylko `getActiveYears()`, więc dla 2025 wartość w
odpowiedzi jest fałszywa.

**Zmiana:** jedna funkcja (usunąć duplikat), `recacheIn: null` gdy rok nie jest
w `getActiveYears()`.

---

## 🟢 Nice-to-have / obserwacja

### [ ] 10. Eviction nieaktywnych lat

Klucze starych lat siedzą w `Map` do restartu. To kilka MB, nie overflow.
Z #1: przy ticku usuwać snapshot + klucze dokumentu spoza `getActiveYears()`,
jeśli `lastAccessAt` > 7 dni (doładują się na żądanie).

### [ ] 11. Nowy `Worker` per parse

`ExcelParser.ts:10` tworzy i terminuje workera przy każdym parse
(~3 / 10 min ≈ 30k na 70 dni). Bun 1.3.x — **niezweryfikowane**, czy to cieknie.
Najpierw pomiar: RSS procesu `bun run src/index.ts` (patrz #13) raz dziennie
przez tydzień. Jeśli rośnie liniowo → jeden stały worker z kolejką.

### [ ] 12. Statyczny dokument nie jest odtwarzany po timeoucie `loadInfo()`

`getDynamicTranslations()` podmienia obiekt po timeoucie
(`googleAuth.ts:81-86`), `getStaticTranslations()` (`:59-66`) nie. Ujednolicić.
Przy #5 (`resetLocalCache`) może być zbędne — sprawdzić.

### [ ] 13. `max_memory_restart` prawdopodobnie nie pilnuje sheets-api

`ecosystem.config.js`: pm2 uruchamia `bun run start` → `turbo` → `bun run
src/index.ts` (+ docs). pm2 mierzy pamięć swojego PID-u, nie dzieci —
**do weryfikacji na serwerze**: porównać `pm2 monit` z
`ps -o rss,cmd -p $(pgrep -f "src/index.ts")`. Jeśli się nie zgadza →
osobny wpis pm2 dla sheets-api (wtedy też restart sheets-api nie restartuje
docs).

---

## ⚠️ Ops (poza kodem)

- [ ] Udostępnić arkusz 2027 (`1eEEk9SMFi9leI5WyKn_cTz0s6U2SDzri2UDclEJ-dcI`)
      kontu serwisowemu (`client_email` z `data/google-credentials.json`), rola
      Viewer. Do tego czasu refresher loguje 403 co 10 min.
- [ ] `pm2-logrotate` (patrz #4).
- [ ] Po wdrożeniu #1: zaktualizować `apps/docs/content/figma/plugins.mdx`
      (nowy tab widoczny po ≤ 10 min albo po **Recache Sheet**).

## ✅ Zrobione

- [x] Arkusz kolejnego roku prewarm/recache `nextYearLeadDays` (31) dni przed
      Nowym Rokiem — `src/utils/activeYears.ts`, `src/AppBootstrapper.ts`,
      `src/services/CacheRefresher.ts`, `src/config/index.ts`. Każdy rok w
      osobnym `try` (403 na 2027 nie blokuje 2026). Refresher liczy lata co tick,
      więc restart nie jest potrzebny.

---

## Weryfikacja (projekt nie ma testów — `"test": "exit 1"`)

- Czyste funkcje (`getActiveYears`, logika snapshot/sieroty): `bun test`
  w `apps/sheets/src/**/*.test.ts` — bun ma runner wbudowany, zero zależności.
- Reszta ręcznie: `bun run dev` + `curl` + logi; scenariusze z sekcji
  „Akceptacja” przy każdym punkcie.
- Commity w stylu repo: `fix(sheets): ...`, `feat(sheets): ...`,
  `refactor(sheets): ...`.
