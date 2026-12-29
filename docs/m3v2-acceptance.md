# Tresorium M3v2 — Acceptance & Benchmark Report

This document records the §18.4 Definition-of-Done acceptance evidence, performance measurements, initial JS shell budgets, legal/docs verification dates, and controlled external-provider trial status for each M3v2 delivery wave (Waves A–E).

---

## Wave Status Summary

| Wave | Scope | Acceptance Task | Target Migration | Status | Date |
|---|---|---|---|---|---|
| **Wave A** | First Value (Day-0, starter packs, opening balance, rollback, Data Health, OKI foundations) | `M3v2-17` (Task 17) | `039` (`001..028 -> 039`) | **ACCEPTED** | 2026-12-17 |
| **Wave B** | Daily Finance (Inbox, webhooks, projects, IOU, contracts, reminders) | `M3v2-26` (Task 26) | `046` (`001..028 -> 046`) | **ACCEPTED** | 2026-12-20 |
| **Wave C** | Wealth & Taxes (TCO, real estate, rentals, personal inflation, shrinkflation) | `M3v2-35` (Task 35) | `052` (`001..028 -> 052`) | **ACCEPTED** | 2026-12-21 |
| **Wave D** | Automation & Decisions (BrokerSyncProvider, rebalancing, FIRE, simulator, broker coverage) | `M3v2-49` (Task 49) | `055` (`001..028 -> 055`) | **ACCEPTED** | 2026-12-22 |
| **Wave E** | Family, Business, AI/MCP & Final M3v2 Release Gate (Emergency vault, guardian allowances, `pl-business`, readonly AI/MCP & Open Skills, full upgrade/round-trip, release acceptance) | `M3v2-63` (Task 63) | `060` (`001..028 -> 060`) | **ACCEPTED** | 2026-12-23 |

---

## Wave A — First Value (`M3v2-01`..`M3v2-17`)

- **Status:** ACCEPTED (2026-12-17, hardened through Pass 1 + Pass 2 + Pass 3)
- **Branch:** `feat/m3v2-tresorium-plus`
- **Migrations covered:** `001`–`039` (in-place upgrade verified from `001`–`028` snapshot to `039`; zero edits to `001`–`036` or `039` across Pass 1–3; Pass 3 refined only `037_oki_accounts.sql` SQL 3VL CHECK and `038_oki_days.sql` bidirectional receivable CHECK in sync with `packages/db/src/schema.ts`).

### 1. Measurement Environment vs Plan Reference

| Parameter | Plan Reference Environment (§18) | Host Hardware | Constrained Browser Benchmark Scope (`m3v2-day0-benchmark.mjs`) |
|---|---|---|---|
| **CPU** | 2 vCPU | 4 vCPU ARM `Neoverse-N1` (`aarch64`) | **2 vCPU enforced** (`enforced: true`, `systemd-run --user --scope -p CPUQuota=200%`, `cpu.max = 200000 100000`, `taskset -c 0,1`, `availableParallelism = 2`; Postgres Docker container pinned to exact same `--cpuset-cpus=0,1` verified via `docker inspect`) |
| **Memory** | 4 GiB RAM | 23 GiB RAM (8 GiB swap) | **4 GiB aggregate hard ceiling enforced** (`-p MemoryMax=3G` host scope `3,221,225,472 B` + Postgres `--memory=1g --memory-swap=1g` verified via `docker inspect` with strict positive integer `pgMemorySwapBytes === pgMemoryBytes === 1,073,741,824 B` — `-1` unlimited, `0`, missing/`undefined`, or mismatched swap all fail hard in enforced mode = **`4,294,967,296 B`** total across ALL processes; unconstrained runs rejected unless `--allow-unconstrained`) |
| **OS / Kernel** | Linux | Linux `7.0.0-1017-oracle` (`aarch64`) | Same kernel cgroups v2 |
| **Runtime** | Node 26 LTS / pnpm 12 | Node `v26.15.0`, pnpm `12.29.0` | Node `v26.15.0` + headless Chromium (`Playwright 1.66.0`) |
| **Database** | PostgreSQL 18.7 (`postgres:18.7-alpine`) | PostgreSQL `18.7-alpine` via Docker `29.1.3` | Isolated PostgreSQL `18.7-alpine` container (`--cpuset-cpus=0,1 --memory=1g --memory-swap=1g`) |
| **Bundler / Test Runners** | Vite 8 / Vitest 5 / Playwright | Vite `8.4.2`, Vitest `5.1.2`, Playwright `1.66.0` | Compiled production `apps/api/dist` + `apps/web/dist` |
| **External Network & AI** | Blocked / disabled | Blocked (global `undici` dispatcher + `globalThis.fetch` blocker + throwing `PriceProvider`), AI disabled | Blocked on **both** server (`undici` + `fetch` + throwing FX providers) and browser (`page.route` aborts non-localhost origins), AI disabled |

### 2A. Browser End-to-End 10-Trial Benchmark — File Selection -> HTTP Preview -> Sankey Paint (Enforced Aggregate 2 vCPU / 4 GiB, `tests/e2e/m3v2-day0-benchmark.mjs`)

**Command:**
```bash
systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=3G -- \
  taskset -c 0,1 node tests/e2e/m3v2-day0-benchmark.mjs
```

**Dataset & Measured Path:**
- Exact 3,000-row full-year Polish bank CSV (`pl-mbank`, `248,880 B` on disk): **1,126 qualified expenses** (**842 matched** by `pl-merchants`, **284 unmatched**), 24 salary/bonus inflows, 1,650 own transfers, 100 refunds, and 100 technical bank entries.
- Each of the **10 trials** reloads `/import` cleanly in headless Chromium (`1440×900`) and times wall-clock latency from `fileInput.setInputFiles(csvPath)` -> `import-preview-button` click -> real HTTP `POST /api/v1/imports/preview` against PostgreSQL 18.7 -> React dry-run starter-pack classification & Sankey layout -> `[data-testid="import-dryrun-sankey-svg"]` visible + 2× `requestAnimationFrame` paint.
- **Raw 10 trials (ms):** `1950.7, 1468.5, 1450.4, 1534.6, 1451.5, 1482.3, 1419.8, 1436.5, 1509.0, 1406.3`.
- **Docker swap-ceiling enforcement probe (`applyInspectedPgConstraints` + `assertEnforcedResourceConstraints`):** verified `-1` (unlimited swap), `0`, `undefined`/missing, `null`, non-integer, and `2 GiB !== 1 GiB` all throw in enforced mode; live container inspected `pgMemorySwapRaw = pgMemorySwapBytes = pgMemoryBytes = 1,073,741,824 B`.

| Metric | Measured Value | Target / Budget | Result |
|---|---:|---:|---|
| **Browser E2E 10-trial median** (file selection -> HTTP preview -> Sankey SVG paint, enforced 2 vCPU / 4 GiB aggregate) | **1,460.0 ms** (~1.46 s) | ~3,000 ms | **PASS** |
| **Browser E2E 10-trial p95** | **1,950.7 ms** (~1.95 s) | ~3,000 ms | **PASS** |
| **Browser E2E 10-trial min / max** | **1,406.3 ms / 1,950.7 ms** | — | Recorded |
| **Enforced aggregate resource ceiling** | **`2 vCPU` (`cpus 0-1`) / `4 GiB` (`3 GiB` host + `1 GiB` PG, `pgSwap === pgMem === 1,073,741,824 B`)** | `<= 2 vCPU / <= 4 GiB` | **PASS** |
| **Matched / unmatched merchant verification (every trial)** | **842 of 1,126** (`284 to review`) | `842 / 1,126` (`284` unmatched) | **PASS** |
| **Zero-insert proof (`pg_stat_get_tuples_inserted` delta / `transactions` / committed `import_batches`)** | **`deltaTuplesInserted = 0` (`0 -> 0`) / `0` / `0`** | `0 / 0 / 0` | **PASS** |
| **External HTTP requests (server / browser)** | **0 / 0** | `0 / 0` | **PASS** |
| **CSP / console / page errors** | **0 / 0 / 0** | `0 / 0 / 0` | **PASS** |

### 2B. Backend In-Process Benchmark (Retained Separately, `tests/m3v2/measure_first_import.test.ts`)

> **Hardware Disclosure:** The Vitest in-process benchmark runs on the host (4 vCPU / 23 GiB) with `--maxWorkers=1` to measure server preview SQL efficiency (`46` bulk queries for 3,000 rows, ruling out per-row N+1 regressions), local NBP Table A FX lookups, atomic commit latency, and full export/restore/module off-on parity.

**Dataset:** Identical 3,000-row yearly `pl-mbank` CSV (`1,126` qualified expenses: `842` matched, `284` unmatched; `24` inflows; `1,650` own transfers; `100` refunds; `100` technical entries).
- **0 external HTTP requests** (enforced by a global throwing `undici` dispatcher via `setGlobalDispatcher`, a `globalThis.fetch` blocker, and throwing `nbpProvider`/`ecbProvider` passed into `buildServer({ fxOptions })` and `fix()`).
- **0 rows written to `public.transactions`** across all 10 dry-run trials.

| Metric | Measured Value | Target / Budget | Result |
|---|---:|---:|---|
| **Dry-run 10-trial median** (file parse -> preview API -> starter-pack classification -> First Sankey & annual summary) | **1,533.9 ms** (~1.53 s) | ~3,000 ms | **PASS** |
| **Dry-run 10-trial p95** | **1,714.9 ms** (~1.71 s) | ~3,000 ms | **PASS** |
| **Dry-run 10-trial min / max** | **1,472.6 ms / 1,714.9 ms** | — | Recorded |
| **Dry-run preview SQL statements (3,000 rows)** | **46 SQL queries** (`0.015 SQL/row`) | Bulk reads (no per-row SQL) | **PASS** |
| **Local FX lookup (261 business days, `EUR/PLN` NBP Table A cache)** | **210.1 ms** (`~0.80 ms/day`) | Local cache, 0 HTTP calls | **PASS** |
| **Full 3,000-row atomic commit + categorization (measured separately)** | **39,126.2 ms** (39.13 s) | Measured separately | **PASS** |
| **External HTTP requests during benchmark & `checkWave('A')`** | **0** | `0` | **PASS** |
| **DB `transactions` rows written during dry-run** | **0** | `0` | **PASS** |

**Export -> Restore -> Module Off/On Parity (inside `measure_first_import.test.ts`):**
- Committed 3,000 rows with `pl-merchants` installed + confirmed OKI-IN 2027 statement (`meanS = 2,500,000` minor, `meanI = 7,700,000` minor -> `usedSavings = 2,500,000`, `usedInvestment = 7,500,000`, `base = 200,000`, `tax = 1,700`).
- Exported via `exportAll`, planned via `planRestore`, restored into clean state via `restoreArchive`, toggled `country_packs`, `investments_net_worth`, and `data_health` modules **off and back on** via `setEnabledModules` (confirming `403` module gating while off and zero data loss on re-enable).
- Verified **exact byte/bigint equality** of account balances, category assignments (842 categorized rows), and OKI annual summary (`usedSavings`, `usedInvestment`, `base`, `tax`, `differences`).

### 3. Initial JS Shell Size (`tests/m3v2/shell.mjs` + Vite Manifest)

Measured from `apps/web/dist/.vite/manifest.json` (`build.manifest: true` in `apps/web/vite.config.ts`), summing gzip bytes of all unique entry files (`isEntry === true`) and recursively reachable static `imports` while strictly excluding `dynamicImports` (lazy route/feature chunks):

| Kind | Asset | Raw Size | Gzip Size |
|---|---|---:|---:|
| `[entry]` | `assets/index-DuZ6MCud.js` | 721,563 B | 212,582 B |
| `[static]` | `assets/rolldown-runtime-BLXQ4ufn.js` | 779 B | 448 B |
| **TOTAL** | **2 unique initial JS files** | **722,342 B** | **213,030 B** |

- **Budget:** `256,000 B` gzip
- **Usage:** `213,030 B / 256,000 B` (**83.2%**, headroom `42,970 B`) -> **PASS**
- Lazy chunks verified excluded from initial shell: `Dashboard`, `Import`, `DataHealth`, `Oki`, `Portfolio`, `Forecast`, `Cashflow`, `echarts`/`lightweight-charts`.

### 4. Wave A Acceptance Harness (`tests/m3v2/wave.ts` · `checkWave('A')`)

Executed inside `measure_first_import.test.ts` (7.25 s):
1. **Isolated `001..028 -> 039` upgrade:** Copied only `001`–`028` into an ephemeral `mkdtempSync` directory, migrated fresh PG 18.7 database, seeded M3 baseline rows (household, accounts, transactions, modules), then upgraded in-place against `packages/db/migrations` up to `039`.
2. **Legacy data preservation:** Confirmed `enabled_modules`, `revision`, `opening_state = 'known'`, and `posting_kind = 'ordinary'` preserved cleanly without data loss.
3. **View isolation & Data Health:** Exercised `mine`, `ours`, and `all` views across accounts, transactions, `getDataHealth(tx, view, period)`, and private OKI accounts/statements; confirmed `view === 'ours'` never exposes private statements or private accounts and Partner cannot read Owner's OKI data under FORCE RLS.
4. **Active membership `epoch` revocation:** Revoked partner membership (`changeRole(..., null)`), verified `epoch` increment rejects stale-epoch `withScope` calls and blocks stale backfill `publish`.
5. **Double round-trip (`exportAll` -> `planRestore` -> `restoreArchive` -> re-export -> re-restore):** Confirmed identical balances, categories, and OKI tax bases across both restore cycles.
6. **Cleanup:** Ephemeral temp migration directory and PG database removed in `finally`.

### 5. §18.4 Verification Gate Results (Post-Pass-1 + Pass-2 + Pass-3 Hardening)

| Check | Command | Result | Details |
|---|---|---|---|
| Browser E2E 10-Trial Benchmark (Enforced 2 vCPU / 4 GiB Aggregate) | `systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=3G -- taskset -c 0,1 node tests/e2e/m3v2-day0-benchmark.mjs` | **PASS** | Median **1,460.0 ms**, p95 **1,950.7 ms**, min **1,406.3 ms**, max **1,950.7 ms** (`enforced=true`, `cpus=0-1`, `pgCpus=0,1`, `cpu.max=200000 100000`, `hostMem=3 GiB` + `pgMem=pgSwap=1,073,741,824 B` = `4 GiB` aggregate; `-1`/`0`/`undefined` swap fail hard), `deltaTuplesInserted=0` (`0 -> 0`), `dbTx=0`, `committedBatches=0`, `0` external HTTP |
| Web Build & Initial JS Shell | `pnpm --filter @tresorium/web build && node tests/m3v2/shell.mjs` | **PASS** | **213,030 B** / 256,000 B gzip (83.2%, headroom 42,970 B) |
| Typecheck | `pnpm typecheck` | **PASS** | All workspace packages + root `tsc --noEmit` (0 errors) |
| Full Repository Verify (Pass 1–3) | `pnpm verify` | **PASS** | `typecheck` + `build` + `vitest run` (**75/75 files, 687/687 tests**, 480.99 s) + `playwright test` (**13/13 E2E specs**, 1.0 m) |
| PostgreSQL FORCE RLS Matrix | `pnpm test:rls` | **PASS** | **4/4 files, 31/31 tests** (38.48 s), incl. `tests/rls/m3v2.test.ts` clean `001..039` + `001..028 -> 039` upgrade (incl. `037` SQL 3VL CHECK & `038` bidirectional receivable CHECK) |
| Two-Container Clean Boot & Restart | `node --test tests/m1/boot_two_services.test.mjs` | **PASS** | **1/1** (203.4 s): only `app` + `postgres`, `/health/ready`, Postgres volume persistence across restart |
| M3v2 E2E (EN/PL, Mobile 390×844, C1 `ours`/`mine` Isolation on TaxReport & Portfolio/OkiPanel, C4-UI & I7 Guards) | `pnpm exec playwright test tests/e2e/m3v2.spec.ts` | **PASS** | **2/2** (24.3 s): EN & PL locales, `390x844` mobile & `1440x900` desktop, `scrollWidth <= clientWidth`, 0 CSP/console/page errors, Day-0 dry-run First Sankey with 0 DB commits, Data Health `OPENING_BALANCE_UNKNOWN`, neutral public titles (zero `"OKI Tracker"`, zero bare `"OKI"` headings/wrappers), strict zero-mount of `OkiAnnualSummary` & 0 `/api/v1/oki/:year` requests in `ours` view on BOTH TaxReport and Portfolio/OkiPanel, `mine` restore, ledger settlement tx locking & `transactionId` linking, I7 cash-group & `fundException` UI guards |
| Migration Boundary (Pass 3) | `git diff --name-only ba11864..HEAD -- packages/db/migrations/` | **PASS** | Touches ONLY `037_oki_accounts.sql` and `038_oki_days.sql` (`001`–`036` and `039` untouched) |

### 6. Official Docs, Regulatory Parameters & Controlled Trials Log (§18.4)

| Area | Primary Source | Verified Date | Status / Scope Notes |
|---|---|---|---|
| **Vite Build Manifest (`dist/.vite/manifest.json`)** | `https://vite.dev/guide/backend-integration` | 2026-12-17 | Verified Vite 8.4.2 emits `dist/.vite/manifest.json` with `isEntry`, `imports`, and `dynamicImports`. |
| **Polish OKI Act & Statutory Limits** | Ustawa z 3 lipca 2026 r. o osobistych kontach inwestycyjnych (`Dz.U. 2026 poz. 1098`, `https://eli.gov.pl/api/acts/DU/2026/1098/text/O/D20261098.pdf`) & Regulation `Dz.U. 2026 poz. 1569` | 2026-12-17 | 2027 statutory values encoded in `packages/country-packs/pl/okiRules.json` (`2027.1`: 25,000 PLN savings, 100,000 PLN total, 0.85% rate). Years `<= 2026` explicitly marked as simulation; years `>= 2028` require verified published parameters (no silent carryover). Neutral public labels enforced (`Asset value tax` / `Podatek od wartości aktywów`, zero `"OKI Tracker"`, zero contribution-limit bars). |
| **External Live Providers / Controlled Accounts** | N/A for Wave A | 2026-12-17 | Wave A adds **zero live external connectors**. Bank imports operate on local files (CSV/XLSX/MT940/CAMT.053/OFX) and FX uses local cached NBP/ECB tables. Live broker/bank connectors remain disabled until Wave D controlled account trials (recorded fixtures are never treated as production sign-off). |

---

## Wave B — Daily Finance (`M3v2-18`..`M3v2-26`)

- **Status:** ACCEPTED (2026-12-20, hardened through 3 independent architecture & security audits at Block 1, Block 2, and full-branch Block 3)
- **Branch:** `feat/m3v2-wave-b`
- **Migrations covered:** `001`–`046` (`040_inbox_tokens.sql`, `041_inbox_events.sql`, `042_inbox_bookings.sql`, `043_projects.sql`, `044_personal_loans.sql`, `045_loan_settlements.sql`, `046_contracts.sql`; in-place upgrade verified directly from `001`–`028` snapshot to `046`, with **zero edits to Wave A / M1–M3 migrations `001`–`039`**).

### 1. Scope Verified Across Daily Finance Modules

- **Financial Inbox, Webhooks & Two-Way Bank Reconciliation (`inbox`, `M3v2-18`..`M3v2-21`):** Dedicated `write:inbox` Personal Access Token isolation (`auth.personal_access_tokens.inbox_source`), private-only `inbox_aliases`, minimal 7-field `POST /api/v1/inbox` webhook (`<= 8 KiB`, 30-day idempotency, PG-backed token/user/IP rate limits, card-secret/URL/OTP rejection), instant ledger posting (`status='posted'`, `source='inbox'`), bipartite 1-to-1 CSV/PSD2 matching preserving repeated purchase multiplicity (`preserve_purchase_multiplicity`, Review Focus #4) including active pagination pass tracking and legacy pre-042 cursor restart, append-only `booking_confirmations` reviews, and `inbox.expire` worker.
- **Projects & One-Off Expenses (`projects`, `M3v2-22`):** Three-currency project & trip budgets (actual + planned parts, category limits, typical-spend exclusion, `CalculationReport` provenance, unified single-currency project/base conservation & explicit-refund deduplication across mixed splits and multi-currency shared repayments).
- **Personal Loans / IOU & Settlements (`personal_loans`, `M3v2-23`..`M3v2-24`):** Private/shared local parties, equal/percentage/weight/exact shared-expense splits, partial/full bank/cash/offset/write-off settlements, directional bank cashflow vs economic own-share analytics, M2 selective sharing, `wealth_days` `receivables_minor`/`payables_minor` with neutral TWR/XIRR performance, and cautious valuation overlays.
- **Contracts, Policies, Payments & Reminders (`contracts`, `M3v2-25`..`M3v2-26`):** Leap-year-safe calendar notice math (`2028-03-31` minus 1 calendar month = `2028-02-29`), OCR/AI confirmation guard (unverified contracts excluded from reminders, projections, and linked cutoffs), pure `reminderDays(d, { open, last })` civil UTC subtraction with sorting & deduplication, idempotent `contracts.remind` pg-boss worker (`(workspace_id, scope_id, contract_id, window_key, remind_on)` active-alert uniqueness), `PUT /api/v1/contracts/:id/reminders` & `POST /api/v1/contracts/:id/reminders/:reminderId/dismiss`, stale-revision cancellation fence, disabled-module & live role/epoch-revocation guards (with restore schedule recreation and non-owner fallback recovery), shared `flow_occurrences` deduplication between subscriptions and contract policies (`-9900n` -> 1 expense, `0` after match, zero duplicate `scheduled_flows`), explicit `inherit_contract_subscription` provenance, contractual obligation end cutoffs across both projected and persisted `'planned'` occurrences, and lazy-loaded Dashboard `expiring_contracts` widget (strictly 0 `/api/v1/contracts*` requests when disabled).

### 2. Initial JS Shell Size (`tests/m3v2/shell.mjs` + Vite Manifest)

Measured from `apps/web/dist/.vite/manifest.json` after full `pnpm verify` build on commit `b3cdca3`:

| Kind | Asset | Raw Size | Gzip Size |
|---|---|---:|---:|
| `[entry]` | `assets/index-IRV8_kzD.js` | 750,974 B | 217,643 B |
| `[static]` | `assets/rolldown-runtime-BLXQ4ufn.js` | 779 B | 448 B |
| **TOTAL** | **2 unique initial JS files** | **751,753 B** | **218,091 B** |

- **Budget:** `256,000 B` gzip
- **Usage:** `218,091 B / 256,000 B` (**85.2%**, headroom `37,909 B`) -> **PASS**
- Wave B lazy-split chunks verified excluded from initial shell: `Inbox-D5U_DPXh.js` (6.99 kB gz), `Projects-Cw5C7A5l.js` (6.22 kB gz), `PersonalLoans-DhhVdXve.js` (10.31 kB gz), `Contracts-Cqw-J8CX.js` (11.34 kB gz), `Dashboard-BKKgw9mf.js` (7.99 kB gz).

### 3. Wave B Acceptance Harness (`tests/m3v2/wave.ts` · `checkWave('B')`)

Executed inside `tests/m3v2/send_one_contract_reminder.test.ts`:
1. **Isolated `001..028 -> 046` in-place upgrade:** Migrated fresh PG 18.7 database on `001..028`, seeded M3 household baseline rows, upgraded in-place to `046` with zero checksum drift, confirming `enabled_modules`, `revision`, `opening_state = 'known'`, and `posting_kind = 'ordinary'` preserved untouched.
2. **Full Wave B domain seeding:** Minted an isolated `write:inbox` PAT in `auth.personal_access_tokens`, configured private `inbox_aliases`, ingested 2 events via `receiveInbox` and posted booking #1 via `acceptInbox`, created private & shared Projects + actual expense part, created local party + shared-expense IOU claim + partial bank settlement (`20,000 -> 8,000` remaining), created private policy + `contract_payments` + shared contract + custom reminder offsets, and executed `contracts.remind` under `tresorium_worker` producing 1 `sent` alert.
3. **Active membership `epoch` revocation:** Revoked Partner membership (`changeRole(..., null)`), verifying `epoch` increment rejects stale-epoch `withScope`, rejects stale backfill `publish`, AND cancels Partner's pre-enqueued `contracts.remind` job with 0 alerts published.
4. **Strict view isolation (`mine` / `ours` / `all`):** Verified Owner's `ours` hides private Inbox, private Project, private IOU, and private Contract/Reminders while exposing shared Project & shared Contract; `mine` exposes only private; Partner cannot read Owner's private Wave A or Wave B rows under FORCE RLS.
5. **Double round-trip + zero-PAT-in-ZIP proof + post-restore reminder scheduling:** Executed `exportAll` -> `planRestore` -> `restoreArchive` -> re-export -> re-restore. Inspected raw ZIP bytes AND every entry name & decompressed file inside **both** ZIP archives via `@zip.js/zip.js`, proving **0 `personal_access_tokens` / `auth.*` entries, 0 plaintext PAT secrets, 0 PAT `token_hash` values, and 0 `write:inbox` token strings**, verified exact snapshot equality of account balances, categories, OKI annual totals, Inbox events/bookings, Project statuses, IOU balances/settlements, and Contracts/payments/reminders across both restore cycles, AND verified `restoreArchive` recreates active `contracts.remind` schedules in `public.job_schedules` and executes a future restored reminder producing exactly 1 `sent` alert.

### 4. §18.4 Verification Gate Results (Wave B · Post-Audit Commit `b3cdca3`)

| Check | Command | Result | Details |
|---|---|---|---|
| Task 26 Reminders, Shared Occurrences & `checkWave('B')` | `pnpm exec vitest run tests/m3v2/send_one_contract_reminder.test.ts` | **PASS** | **8/8 tests** (23.7 s in full verify): `reminderDays` pure math & deduplication, duplicate `contracts.remind` -> 1 alert, `PUT /contracts/:id/reminders` + `POST /dismiss`, stale-revision cancellation, unverified OCR guard (reminders + projections + cutoffs), module-disable 403 & materialized `'planned'` suppression, role/epoch revocation & live non-owner schedule recovery, live pg-boss runtime, shared subscription+contract `-9900n -> 1 -> 0` flow occurrence & natural/finite/detached obligation cutoffs, full `checkWave('B')` incl. restored schedule firing |
| OpenAPI Specification Sync | `pnpm --filter @tresorium/contracts generate:openapi && git diff --exit-code -- packages/contracts/openapi.json` | **PASS** | Zero diff (`sha256: 4ecb68619647fa261286ca747fef1979946ea5e8a774a19c7de7b0dbbe9ccee5`), incl. `PUT /api/v1/contracts/{id}/reminders`, `POST /api/v1/contracts/{id}/reminders/{reminderId}/dismiss`, and 240-char subscription payee alignment |
| Typecheck | `pnpm typecheck` | **PASS** | All workspace packages + root `tsc --noEmit` (**0 errors**, 35.8 s) |
| Full Repository Verify | `pnpm verify` | **PASS** | `typecheck` + `build` + `vitest run` (**84/84 files, 759/759 tests**, 599.39 s; incl. **68 Wave B tests** across 9 suites) + `playwright test` (**14/14 E2E specs**, 1.1 m) |
| PostgreSQL FORCE RLS Matrix | `pnpm test:rls` | **PASS** | **4/4 files, 31/31 tests** (28.35 s), incl. `tests/rls/m3v2.test.ts` clean `001..046` & in-place `001..028 -> 046` upgrade |
| Two-Container Clean Boot & Restart | `node --test tests/m1/boot_two_services.test.mjs` | **PASS** | **1/1** (188.5 s): only `app` + `postgres`, `/health/ready`, Postgres volume persistence across restart |
| Initial JS Shell Budget | `node tests/m3v2/shell.mjs` | **PASS** | **218,091 B** / 256,000 B gzip (**85.2%**, headroom 37,909 B) |
| Wave A + Wave B UI E2E (EN/PL, 390×844 & 1440×900) | `pnpm exec playwright test tests/e2e/m3v2.spec.ts` | **PASS** | **3/3 specs** inside `pnpm verify` (14/14 total): Wave A Day-0/DataHealth/OKI + C1/C4-UI/I7 + Wave B Inbox (PAT webhook + accept), Projects, Personal Loans/IOU, Contracts (`2028-02-29` leap clamp + custom reminder offsets `20` & `14, 3` preview/save), Dashboard `expiring_contracts` widget & zero `/api/v1/contracts` requests when disabled, 0 overflow, 0 raw keys, 0 CSP/console/page errors |
| Migration Boundary Check | `git diff --name-only a8014c9..HEAD -- packages/db/migrations/` | **PASS** | Touches ONLY `040_inbox_tokens.sql`..`046_contracts.sql` (**zero edits to `001`–`039`**) |
| Independent Security & Architecture Audits | Block 1 (`18`–`21`), Block 2 (`22`–`24`), Block 3 + full branch (`18`–`26`) | **PASS** | All Critical/Important findings closed and independently verified (final re-check confirmed 7,575/7,575 production comparisons PASS; EUR-base zero-piece regression added in `b3cdca3`) |

### 5. Official Docs & Controlled Trials Log (Wave B · §18.4)

| Area | Primary Source (`docs/inbox-recipes.md`) | Verified Date | Status / Scope Notes |
|---|---|---|---|
| **Android — MacroDroid** | `https://macrodroid.com/`, `https://macrodroidforum.com/wiki/index.php/Trigger:_Notification`, `https://macrodroidforum.com/wiki/index.php/Action:_HTTP_Request` | 2026-12-17 | Local regex extraction only; explicit OTP/BLIK exclusion; minimal 7-field JSON `POST /api/v1/inbox` via isolated `write:inbox` PAT. |
| **Android — Tasker** | `https://tasker.joaoapps.com/userguide/en/help/eh_new_notification.html`, `https://tasker.joaoapps.com/userguide/en/help/ah_http_request.html` | 2026-12-17 | Uses current `HTTP Request` action (not deprecated `HTTP Post`), `New Only` notification event, local variable scrubbing before send. |
| **iOS — Apple Shortcuts** | `https://support.apple.com/en-ie/guide/shortcuts/welcome/ios`, `.../apd690170742/ios`, `.../apd58d46713f/ios`, `.../apd65c67538a/ios` | 2026-12-17 | Wallet Transaction automation with explicit manual-amount fallback and device-specific/issuer availability caveats documented transparently. |
| **Self-Hosted Telegram Bot** | `https://core.telegram.org/bots/api` | 2026-12-17 | Strict numeric sender allowlist, `getUpdates`/`setWebhook` exclusivity, rejects media/URLs/OTP/`bank_card_number` entities. |
| **External Live Providers / AI** | N/A for Wave B | 2026-12-20 | Wave B adds **zero live third-party bank/broker connectors** and runs fully offline with AI disabled. All Inbox webhooks are user-controlled push integrations into the user's private waiting room. |

---

## Wave C — Wealth & Taxes (`M3v2-27`..`M3v2-35`)

- **Status:** ACCEPTED (2026-12-21; hardened through independent security & architecture audits across Block 1, Block 2, and full-branch Block 3 + full §18.4 gate green on commit `892e826`)
- **Branch:** `feat/m3v2-wave-c`
- **Migrations covered:** `001`–`052` (`047_asset_links.sql`, `048_vehicle_energy.sql`, `049_property_usage.sql`, `050_rental_ledger.sql`, `051_rental_tax.sql`, `052_inflation_baskets.sql`; in-place upgrade verified directly from `001`–`028` snapshot to `052`, with **zero edits to M1–M3 / Wave A / Wave B migrations `001`–`046`**).

### 1. Scope Verified Across Wealth & Taxes Modules

- **Asset Cost Attribution, Energy & Vehicle TCO (`asset_costs`, `M3v2-27`..`M3v2-29`):** Split-level and transaction-level `asset_cost_parts` attribution with principal-repayment exclusion from `operating` and `financing` TCO (`cash = 150,000`, `operating = 50,000`, `financing = 20,000`, `principal = 80,000` excluded), `vehicle_energy` fuel/kWh tracking with odometer delta & partial-fill carryover (`l/100km`, `kWh/100km`, cost per 100 km), and lazy-loaded `VehicleTco` UI.
- **Real Estate Profile, Usage Periods, Ownership & CAPEX Separation (`asset_costs`, `M3v2-30`):** `property_profiles`, `property_usage`, and `property_ownership` temporal ranges, strict exclusion of `capex` from typical household spend and `perM2` running cost (`getPropertyCosts`), and lazy-loaded `PropertyCosts` UI.
- **Rental Ledger & Refundable Deposits (`asset_costs`, `M3v2-31`):** `rent_dues`, `rent_receipts`, and `rental_deposits` lifecycle (`received` -> `refunded` / `forfeited`) proving Net Worth remains unchanged when a refundable tenant deposit is received or refunded (asset cash increase offset by equal deposit liability).
- **Polish Private Rental Lump-Sum Tax (`country_packs` + `asset_costs`, `M3v2-32`):** Private owner-only `rental_tax_profiles`, `rental_tax_inputs`, and `rental_tax_classifications` under PostgreSQL FORCE RLS (`visibility = 'private'`), 2026 rules (`8.5%` up to 100,000 PLN / 200,000 PLN spousal community election with explicit confirmation; `12.5%` excess) and 2027 statutory amendment (`Dz.U. 2026 poz. 1585`: `15%` above 100,000 PLN for related-party rental), strict zero-leak in `ours` view (0 `/api/v1/rental-tax/*` requests and zero private tax UI mount).
- **Rental Economic Performance (`asset_costs`, `M3v2-33`):** `getRentalPerformance` computing NOI, Cash Flow (`cf`), ROI, Cash-on-Cash (`coc`), and XIRR with `ours` view strictly hiding private tax fields.
- **Personal Inflation Level 1 (`personal_inflation`, `M3v2-34`) & Receipt Basket, Shrinkflation & Wave C Acceptance (`personal_inflation`, `M3v2-35`):**
  - Pure `bigint`/`Ratio` Laspeyres `priceIndex` + `normalizeLine` (`packages/core/src/receiptBasket.ts`) verifying exact shrinkflation vector (`500n` gr for `500 g` -> `500n` gr for `400 g` => `priceDelta = 125n`, `quantityDelta = -125n`, `rate = 1/4` = `+25%`, `spendDelta = 0n`, `1 kg === 1000 g`, `1 l === 1000 ml`, incompatible units `ml` vs `g` rejected).
  - Level 1 runs 100% offline with zero OCR/AI and zero Level 2 consent required (fixed recurring basket + quantity-weighted vehicle energy + Forecast scenario-only inflation).
  - Level 2 private-only `inflation_baskets` & `basket_items` (`052_inflation_baskets.sql`, FORCE RLS owner-only, `ON DELETE RESTRICT` on `receipt_items`, document type `'receipt' | 'invoice'` guard): `GET /api/v1/personal-inflation?level=2` returns `403 PERSONAL_INFLATION_LEVEL2_CONSENT_REQUIRED` without explicit consent; `PUT /api/v1/personal-inflation/basket` requires `expectedRevision` (`409 REVISION_CONFLICT` on stale revision) & `Idempotency-Key`; `DELETE /api/v1/personal-inflation/basket/consent` revokes consent under `consent_revocation` capability; Level 1 transaction deduplication (`already_in_level_1`), unit mismatch (`different_unit`), assortment change (`different_assortment`), `unconfirmed`, and `missing_data` exclusions; `view === 'ours'` never leaks private SKUs or `receipt_item_id`s (`private_basket_hidden_in_shared_view` by default, or minimal anonymized aggregate copy when `sharedSummaryOptIn === true`).

### 2. Initial JS Shell Size (`tests/m3v2/shell.mjs` + Vite Manifest)

Measured from `apps/web/dist/.vite/manifest.json` after full `pnpm verify` build on commit `892e826`:

| Kind | Asset | Raw Size | Gzip Size |
|---|---|---:|---:|
| `[entry]` | `assets/index-mMOJA9yn.js` | 756,611 B | 218,670 B |
| `[static]` | `assets/rolldown-runtime-BLXQ4ufn.js` | 779 B | 448 B |
| **TOTAL** | **2 unique initial JS files** | **757,390 B** | **219,118 B** |

- **Budget:** `256,000 B` gzip
- **Usage:** `219,118 B / 256,000 B` (**85.6%**, headroom `36,882 B`) -> **PASS**
- Wave C lazy-split chunks verified excluded from initial shell: `PersonalInflation-CKvYRXDH.js` (5.49 kB gz), `VehicleTco-BUYgDnak.js` (5.05 kB gz), `PropertyCosts-NjaM6eJ1.js` (5.18 kB gz), `Rental-CyV2LkpI.js` (9.20 kB gz), `Receipt-DaSImCNs.js` (10.60 kB gz), `Property-BCbHNTUE.js` (11.26 kB gz).

### 3. Wave C Acceptance Harness (`tests/m3v2/wave.ts` · `checkWave('C')`)

Executed inside `tests/m3v2/detect_shrinkflation.test.ts` (11.96 s):
1. **Isolated `001..028 -> 052` in-place upgrade:** Migrated fresh PG 18.7 database on `001..028`, seeded M3 household baseline rows, upgraded in-place to `052` with zero checksum drift, confirming `enabled_modules`, `revision`, `opening_state = 'known'`, and `posting_kind = 'ordinary'` preserved untouched.
2. **Full Wave C domain seeding & verification:** Seeded and verified Vehicle TCO + `vehicle_energy` (principal excluded from operating/financing), Real Estate `property_profiles`/`property_usage`/`property_ownership` + `getPropertyCosts` (CAPEX excluded from typical spend & `perM2`), `rent_dues`/`rent_receipts`/`rental_deposits` (Net Worth neutral on deposit receive & refund), Polish private `rentalTax` (2026 & 2027 `15%` related-party, zero leak in `ours`), `getRentalPerformance` (`all` vs `ours` hiding tax), and `personal_inflation` Level 1 + Level 2 (`403` without consent, shrinkflation `[125n, -125n]` with consent, `already_in_level_1` dedup, `ours` zero private SKU leak).
3. **Partner FORCE RLS isolation & active membership `epoch` revocation:** Verified Partner cannot read Owner's private `rental_tax_*` or `inflation_baskets`/`basket_items` rows, revoked Partner membership (`changeRole(..., null)`), and confirmed `epoch` increment rejects stale-epoch `withScope` calls.
4. **Module off -> on preservation:** Toggled `asset_costs` and `personal_inflation` off (verifying `403` gating) and back on, confirming exact parity of TCO, Property Costs, Rental Performance, Rental Tax, and Personal Inflation Level 1 & Level 2 results.
5. **Double round-trip (`exportAll` -> `planRestore` -> `restoreArchive` -> re-export -> re-restore):** Verified exact parity of every Wave C table, encrypted PDF receipt attachments, and every computed Wave C report across two consecutive export/restore cycles.

### 4. §18.4 Verification Gate Results (Wave C · Final Commit `892e826`)

| Check | Command | Result | Details |
|---|---|---|---|
| OpenAPI Specification Sync & Zero-Diff | `pnpm --filter @tresorium/contracts generate:openapi && git diff --exit-code -- packages/contracts/openapi.json` | **PASS** | Zero diff (`sha256: 7519254fd5d15d9e8319aea9e45b469aebd97e8db915a43427f127f81f5acf3e`); 100% live Fastify `/api/v1/*` route parity + `EXPORTABLE_TABLES` coverage across all 6 Wave C migrations (`047`–`052`) |
| Typecheck | `pnpm typecheck` | **PASS** | All workspace packages + root `tsc --noEmit` (**0 errors**, 41 s) |
| Full Repository Verify | `pnpm verify` | **PASS** | `typecheck` + `build` + `vitest run` (**93/93 files, 828/828 tests**, 690.64 s; incl. `checkWave('A')`, `checkWave('B')`, `checkWave('C')`, and all Wave C suites `M3v2-27`–`M3v2-35`) + `playwright test` (**15/15 E2E specs**, 1.2 m) |
| PostgreSQL FORCE RLS Matrix | `pnpm test:rls` | **PASS** | **4/4 files, 31/31 tests** (35.54 s), incl. `tests/rls/m3v2.test.ts` clean `001..052` (16.27 s) & in-place `001..028 -> 052` upgrade (13.26 s) |
| Two-Container Clean Boot & Restart | `node --test tests/m1/boot_two_services.test.mjs` | **PASS** | **1/1** (199.3 s): only `app` + `postgres`, `/health/ready`, Postgres volume persistence across restart |
| Initial JS Shell Budget | `node tests/m3v2/shell.mjs` | **PASS** | **219,118 B** / 256,000 B gzip (**85.6%**, headroom 36,882 B) |
| Wave A + Wave B + Wave C UI E2E (EN/PL, 390×844 & 1440×900) | `pnpm exec playwright test tests/e2e/m3v2.spec.ts` | **PASS** | **4/4 specs** inside `pnpm verify` (15/15 total): Wave A + Wave B + Wave C `/assets` (`ours` zero `/api/v1/rental-tax/*` requests, zero private tax leak) & `/personal-inflation` Level 1 + Level 2 consent workflow + shared Level 2 opt-in/opt-out privacy isolation (HTTP 200, null basket, zero basket requests, zero sentinel leakage) in EN & PL at `390x844` mobile & `1440x900` desktop, 0 overflow, 0 raw keys (incl. `assetCosts\|personalInflation`), 0 CSP/console/page errors |
| Migration Boundary Check | `git diff --name-only 85e05e5..HEAD -- packages/db/migrations/` | **PASS** | Touches ONLY `047_asset_links.sql`..`052_inflation_baskets.sql` (**zero edits to `001`–`046`**) |
| Independent Security & Architecture Audits | Block 1 (`27`–`29`), Block 2 (`30`–`33`), Block 3 + full branch (`27`–`35`) | **PASS (APPROVED)** | Block 1 & Block 2 audits closed through re-checks; Block 3 + full-branch audit closed all Criticals (`0` Criticals on Re-Check #2 `51a2c1d`), the final 3 micro-fixes (`atomic MVCC FX CTE`, `savingTax` reset, `Receipt` CSRF abort cleanup) landed in `2db0130`, full §18.4 gate passed on `892e826`, and Final Re-Check #3 (`fabfdcf`) returned **APPROVED** (`0` Critical, `0` Important, all findings CLOSED) |

### 5. Official Legal Sources & Regulatory Verification Log (Wave C · §18.4)

| Area | Primary Source | Published / Updated | Verified Date | Status / Scope Notes |
|---|---|---|---|---|
| **Polish Private Rental Lump-Sum Tax (Ryczałt od najmu prywatnego — 2026 rules)** | Ministry of Finance (`podatki.gov.pl`): `https://www.podatki.gov.pl/podatki-osobiste/pit/informacje-podstawowe/co-jest-opodatkowane/dochody-z-najmu/` | Published `2025-12-15`, updated `2026-12-04` | `2026-12-21` | Confirms 2026 private rental lump-sum rates (`8.5%` up to 100,000 PLN, `12.5%` excess; 200,000 PLN spousal community threshold with explicit statement). Encoded in `packages/country-packs/pl/rentalTaxRules.json`. |
| **Polish 2027 Related-Party Rental Tax Amendment (15% Excess Rate)** | Ustawa z dnia 5 listopada 2026 r. (`Dz.U. 2026 poz. 1585`, `https://eli.gov.pl/api/acts/DU/2026/1585`, amending `DU/1998/930`) | Promulgated `2026-11-30`, effective `2027-01-01` | `2026-12-21` | Introduces `15%` lump-sum rate on excess above 100,000 PLN for rental to related parties starting `2027-01-01`. Verified via unit tests, RLS suite, and `checkWave('C')` (`120,000 PLN` related-party revenue -> `11,500 PLN` tax). |
| **External Live Providers / OCR / AI** | N/A for Wave C | — | `2026-12-21` | Wave C adds **zero live third-party bank/broker connectors** and runs 100% offline with OCR/AI disabled. Personal Inflation Level 1 requires no receipts/OCR/AI; Level 2 requires explicit user consent and confirmed line items. |

---

## Upcoming Waves Acceptance Checklist (Waves B–E)

### Wave B — Daily Finance (`M3v2-26`)
- [x] Unit tests for daily finance, IOU, project exclusions, contract reminders
- [x] Clean install & `001..028 -> 046` in-place upgrade (`checkWave('B')`)
- [x] Active membership revocation & view isolation (`mine` / `ours` / `all`)
- [x] Module off/on + full export/restore round-trip (with zero PAT secrets in ZIP)
- [x] UI E2E in EN/PL at `390x844` mobile & desktop (`tests/e2e/m3v2.spec.ts`)
- [x] Offline / zero-AI execution + `shell.mjs <= 256000 B` + `boot_two_services.test.mjs` + `pnpm verify` + `pnpm test:rls`

### Wave C — Wealth & Taxes (`M3v2-35`)
- [x] Unit tests for TCO, real estate/rentals, personal inflation, shrinkflation
- [x] Clean install & `001..028 -> 052` in-place upgrade (`checkWave('C')`)
- [x] Active membership revocation & view isolation
- [x] Module off/on + full export/restore round-trip
- [x] UI E2E in EN/PL at `390x844` mobile & desktop (`tests/e2e/m3v2.spec.ts`)
- [x] Offline / zero-AI execution + `shell.mjs <= 256000 B` (`219,118 B`) + `pnpm test:rls` (`31/31`)
- [x] Final §18.4 full-repo `pnpm verify` (`93/93` Vitest files, `828/828` tests, `15/15` Playwright specs) + `boot_two_services.test.mjs` (`1/1`)

### Wave D — Automation & Decisions (`M3v2-49`)
- [x] Unit tests for BrokerSyncProvider, rebalancing, FIRE, simulator, broker coverage
- [x] Clean install & `001..028 -> 055` in-place upgrade (`checkWave('D')`)
- [x] Controlled test-account trials gate enforced: all 6 connectors without live trials remain `file-only` in public registry
- [x] Active membership revocation, read-only API key enforcement, view isolation
- [x] Module off/on + full export/restore round-trip
- [x] UI E2E in EN/PL at `390x844` mobile & desktop
- [x] Offline / zero-AI execution + `shell.mjs <= 256000 B` (`219,170 B`) + `pnpm test:rls`

### Wave E — Family, Business, AI/MCP & Full Release Gate (`M3v2-63`)
- [x] Full §18.3 & §18.4 release matrix (`verifyRelease` + `checkWave('E')`, `001..028 -> 060`)
- [x] Two-adult + `viewer` + closed `child`-login gate + `pl-business` isolation & emergency vault boundaries
- [x] OpenAPI spec up-to-date (`pnpm --filter @tresorium/contracts generate:openapi && git diff --exit-code -- packages/contracts/openapi.json`)
- [x] Logout, mid-job role revocation, job retry, server restart, connection drop handling, offline resilience, zero financial persistence in Cache Storage / localStorage / IndexedDB
- [x] UI E2E in EN/PL at `390x844` mobile & desktop (`tests/e2e/m3v2-acceptance.spec.ts` & `tests/e2e/m3v2.spec.ts`)
- [x] CI integration for `node tests/m3v2/shell.mjs` (`<= 256000 B`) and mobile E2E + `boot_two_services.test.mjs` + `pnpm verify` + `pnpm test:rls`

## Wave D — Automation, Portfolio Decisions & Broker Sync (`M3v2-36`..`M3v2-49`)

- **Status:** ACCEPTED (2026-12-22; hardened through 3 independent security & architecture audits across Block 1, Block 2, and final Block 3 + full-branch review; all Critical findings C1–C5 and key Important/Minor findings closed and re-verified)
- **Branch:** `feat/m3v2-wave-d`
- **Migrations covered:** `001`–`055` (`053_portfolio_plans.sql`, `054_broker_connections.sql`, `055_broker_events.sql`; in-place upgrade verified directly from `001`–`028` snapshot to `055`, with **zero edits to migrations `001`–`052`**).

### 1. Scope Verified Across Wave D Modules

- **Contribution-Only Rebalancing (`portfolio_planning`, `M3v2-36`, `053_portfolio_plans.sql`):** Pure `bigint` `rebalance` (`squared` & `proportional` objectives, lazy branch-and-bound with strict 100,000-state budget & deterministic target-ID tie-breaking, exact discrete extra-contribution search, deferred SQL target-sum = `10,000 bp` invariant rejecting empty plans), actual portfolio holdings resolution for saved `planId`, ZIP export/restore reference-catalog coverage for `plan_targets.instrument_id`, and lazy-loaded `Rebalance` UI with CSRF protection.
- **FIRE, Retirement & Liquidity Bridge (`portfolio_planning`, `M3v2-37`):** Pure `bigint` `simulateFire` respecting IKE/IKZE/PPK/OKI access dates, cumulative inflation deflation, integer bisection of extra contribution to 1 grosz, explicit user assumptions (no silent defaults), and lazy-loaded `Fire` UI on `/net-worth`.
- **9-Strategy Equal-Budget Instrument Simulator (`portfolio_planning`, `M3v2-38`):** Equal-budget comparison of 9 strategies (`shorten`, `reduce`, `EDO`, `COI`, `TOS`, `taxable_etf`, `ike`, `ikze`, `oki`) evaluated on the same horizon balance sheet, conservative provisional tax on unknown OKI qualification (`partial`), sound `breakEven` monotonicity/plateau/multi-root detection on `[-9999n, 100000n]` bp, and lazy-loaded `InstrumentSimulator` UI on `/portfolios`.
- **Broker Sync Port, Private Connections, Reconciliation & Incremental Jobs (`broker_sync`, `M3v2-39`..`M3v2-42`, `054`–`055`):**
  - Neutral `BrokerSyncProvider` port + `assertReadOnly` fail-closed policy + HTTPS allowlist transport (`brokerTransport.ts`: DNS resolved-IP SSRF guard, canonicalized path check, redirect rejection, streaming 16 MiB byte cap, allowlisted operation logging with 0 secrets/URLs/queries).
  - Strictly owner-private DEK/KEK credential sealing (`broker_credentials`, `broker_checkpoints` excluded from ZIP; exported `broker_connections`/`broker_accounts` sanitized to `revoked`/`active=false`/`redacted:*`), fresh session reauthentication (`requireFreshSession`), and always-available `DELETE /brokers/:id` (`consent_revocation` outside `moduleKey`) cancelling `pending`/`dispatched`/`retry` jobs and preserving ledger history.
  - Execution reconciliation (`brokerMatch.ts`, `brokerEvents.ts`): deterministic CSV `brk:...` linking, cross-page claimed-trade tracking, full financial `source_digest` mismatch detection, corrections via `supersedeTrade` without bypassing `enforce_trade_immutability`, third-asset fee unit preservation, scale-normalized `detectMissingBasisFromObservations`, and real digest-verified `GET /brokers/:id/preview` + `POST /brokers/:id/commit`.
  - Incremental sync (`brokerJobs.ts`): real `job_outbox` enqueue (`broker_sync.pull`), live membership `epoch` & connection `revision` exclusivity, per-page permission re-check (`paused_drift`), selected-account isolation, job-wide 100-page budget, cursor-loop detection before checkpoint write, watermark advancement only on stream completion.
- **6 Broker Connectors (`M3v2-43`..`M3v2-48`):** `ibkr` (Flex Web Service v3, `parseCsvGridSync` from `@tresorium/imports/grid`), `trading212` (v0 Beta), `kraken` (REST v0), `coinbase` (Advanced Trade v3), `binance` (Spot v3 + SAPI v1), `bybit` (V5). All 6 passed `checkBroker` (positive read-only, pagination, replay, 401/403/429, timeout, malformed payload, 0-secret logging). Per §18.4, without a controlled live/sandbox test-account trial, all 6 remain **inactive in public `brokerProviders` with explicit `file-only` status**.
- **Broker Coverage, Data Health & Wave D Acceptance (`M3v2-49`):** `coverageGaps`, `completeFrom`, RLS-scoped `broker_coverage` & unresolved `broker_events` reporting in `GET /api/v1/data-health` (`ours` hides private broker sources), and full `checkWave('D')`.

### 2. Initial JS Shell Size (`tests/m3v2/shell.mjs`)

- **Total unique initial JS:** `219,170 B / 256,000 B` gzip (**85.6%**, headroom `36,830 B`, +52 B over Wave C) -> **PASS**

### 3. §18.4 Verification Gate Results (Wave D)

| Check | Command | Result | Details |
|---|---|---|---|
| Wave D Unit & Integration Suites (`M3v2-36`–`49` + `keep_upgrade_opt_in`) | `pnpm exec vitest run tests/m3v2/{rebalance_without_sales,respect_retirement_access,compare_equal_budgets,require_proven_read_only,seal_broker_credentials,replay_partial_fills,stop_sync_on_permission_drift,reject_unselected_flex_accounts,gate_trading212_permissions,reconcile_kraken_ledger,separate_coinbase_fills,block_binance_trade_grant,restrict_bybit_to_spot,explain_broker_coverage,keep_upgrade_opt_in}.test.ts` | **PASS** | **15/15 files, 49/49 tests** (39.0 s), incl. full `checkWave('D')` (`001..028 -> 055`, double round-trip ZIP with 0 secrets/raw remote_refs) |
| OpenAPI Specification Sync | `pnpm --filter @tresorium/contracts generate:openapi` | **PASS** | Regenerated & verified in sync |
| Typecheck | `pnpm typecheck` | **PASS** | All workspace packages + root `tsc --noEmit` (**0 errors**) |
| PostgreSQL FORCE RLS Matrix | `pnpm test:rls` | **PASS** | **4/4 files, 31/31 tests** (37.8 s), incl. clean `001..055` & in-place `001..028 -> 055` |
| Initial JS Shell Budget | `node tests/m3v2/shell.mjs` | **PASS** | **219,170 B** / 256,000 B gzip (**85.6%**) |
| Wave D UI E2E (EN/PL, 390×844 & 1440×900) | `pnpm exec playwright test tests/e2e/m3v2.spec.ts -g "Wave D"` | **PASS** | **1/1 spec** (4.3 s): 3 calculators with real browser CSRF POST 200, 6 `file-only` broker gates, EN & PL, 390×844 & 1440×900, 0 overflow, 0 raw keys, 0 CSP/console/page errors, 0 requests when disabled |
| Migration Boundary Check | `git diff --name-only bfcf79c..HEAD -- packages/db/migrations/` | **PASS** | Touches ONLY `053_portfolio_plans.sql`, `054_broker_connections.sql`, `055_broker_events.sql` (**zero edits to `001`–`052`**) |

### 4. Official Broker API Docs Verification Log (Wave D · §18.4, Verified `2026-12-22`)

| Provider | API Version | Official Docs URL | Public Registry Gate |
|---|---|---|---|
| **IBKR Flex (`ibkr`)** | Flex Web Service v3 | `https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/enable-and-create-access-token` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |
| **Trading 212 (`trading212`)** | Public API v0 (Beta) | `https://docs.trading212.com/api/section/authentication` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |
| **Kraken (`kraken`)** | REST API v0 | `https://docs.kraken.com/api-reference/account-data/get-api-key-info` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |
| **Coinbase Advanced (`coinbase`)** | Advanced Trade v3 | `https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |
| **Binance Spot (`binance`)** | Spot v3 + SAPI v1 | `https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/account` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |
| **Bybit V5 (`bybit`)** | V5 REST API | `https://bybit-exchange.github.io/docs/v5/user/apikey-info` | `file-only` (fixture `checkBroker` PASS; no live/sandbox trial) |

---

## Wave E — Family, Security, Business, AI/MCP & Final M3v2 Release Acceptance (`M3v2-50`..`M3v2-63`)

- **Status:** ACCEPTED (`2026-12-23`; Blocks 1–4 independent cross-model audits PASS with `0` Critical / `0` Important at `1dfa19f`, `3dcbcd8`, `695cf8e`, `14a0dd0`, and full §18.4 `pnpm verify` + `test:rls` + `boot_two_services` + `shell.mjs` + `release.mjs --audit-repo` PASS)
- **Release Version:** `0.1.0` (`AGPL-3.0-only`, public product name strictly **Tresorium**)
- **Branch:** `feat/m3v2-wave-e`
- **Migrations covered:** `001`–`060` (`056_emergency_vault.sql`, `057_allowances.sql`, `058_business_workspaces.sql`, `059_business_reserves.sql`, `060_business_costs.sql`; in-place upgrade verified directly from `001`–`028` snapshot to `060` with **exact schema parity** — CHECK, FK, indexes, RLS policies, and checksums — against a fresh `001`–`060` install, with **zero edits to migrations `001`–`055`**).

### 1. Scope Verified Across Wave E & Full Release Acceptance

- **Emergency Vault / Czarna teczka (`emergency_vault`, `M3v2-50`..`M3v2-52`, `056_emergency_vault.sql`):** Strictly owner-private controlled records with fail-closed secret/credential rejection (`422` for PINs, card PAN/CVV, passwords, seed phrases, private keys, API keys), explicit inventory checkboxes, fresh-session re-authentication, standalone HTML and pinned `age v1.4.0` encrypted export channel (never included in standard `wealth.v1` ZIP exports), mid-stream membership revocation abort, and explicit non-legal/non-inheritance disclaimer.
- **Guardian-Only Child Allowances & Closed Child-Login Gate (`family_allowances`, `M3v2-53`..`M3v2-54`, `057_allowances.sql`):** Largest-remainder `bigint` split across Spend/Save/Share jars (e.g., `100.00 PLN -> 60.00 / 30.00 / 10.00 PLN`), idempotent monthly/weekly grants (`(program, occurrence, jar)`), reconciliation with real bank transactions without double-counting, strictly guardian-only export/RLS isolation (non-guardian partners & viewers see 0 rows), and **child-login gate CLOSED** (`role = 'child'` rejected at API `400`/`422`, PostgreSQL `CHECK` `23514`, and UI role selectors pending separate RLS & privacy sign-off per §23 Decision 6).
- **Separate Polish JDG Business Workspace, Reserves, Costs & Accountant Pack (`business`, `pl-business`, `M3v2-55`..`M3v2-59`, `058`–`060`):** Separate `kind = 'business'` workspace with strict household boundary, manual and verified `pl-business` (scale / linear / lump-sum) VAT/PIT/ZUS/health-contribution reserve calculators (`2026` statutory rules, explicit **partial-year** warnings when book data does not span the full fiscal year, and non-accounting disclaimer: zero KPiR, payroll, or KSeF), vehicle `50%` VAT / `75%` KUP (and `100%` business-only) cost allocations, original & correction invoice self-FK chains, and atomic `accountantPack` export containing strictly confirmed business documents (zero private/household documents).
- **Read-Only AI/MCP Views & 14 Open Skills (`ai_assistant`, `M3v2-60`..`M3v2-61`):** Exactly **21 readonly AI/MCP tools** (`READONLY_AI_TOOL_NAMES`) and **14 Open Skills** (`packages/skills`, `SKILL_NAMES`) enforcing strict view/module/country/workspace gating and argument-payload safety; Emergency Vault, valuables locations, broker/bank credentials, guardian-only child allowances, and private partner records remain strictly excluded from AI/MCP tools and prompts.
- **Full M3 (`001`–`028`) -> M3v2 (`029`–`060`) Upgrade & Round-Trip (`M3v2-62`):** Verified 32-version in-place upgrade (`29..60`), idempotent second `migrate()` (`0` new versions), exact schema parity vs fresh `001`–`060`, Vault KEK `v1 -> v2` rotation (`rewrap`), per-document DEK rotation on transfer, non-redistributable commercial quote scrubbing with `/api/v1/quotes/import-csv` recovery instructions, zero secret/PAT/AI/M2-share-link auto-reactivation, and exact ID-normalized graph + offline `replayWealthDaysFromExport` parity across Household & Business workspaces.
- **Final Release Acceptance (`M3v2-63`):** `verifyRelease()` + `checkWave('E')`, 2-container Compose (`app`, `postgres` ONLY, zero Redis/cloud, `0` Control-Plane calls), all **24 locale namespaces × EN/PL** (zero empty, duplicate, or untranslated keys) + **4 menu groups** (`daily`, `planning`, `wealth`, `system`), 6 visual themes + light/dark mode, keyboard navigation, accessible tables, logout, mid-work role revocation / epoch bump, job retry/idempotency, server restart on same DB, connection-drop resilience, export after module disable, and zero financial persistence in Cache Storage / `localStorage` / `sessionStorage` / `IndexedDB`.

### 2. Initial JS Shell Budget Comparison vs Task 17 Wave A Baseline (`tests/m3v2/shell.mjs`)

| Wave / Milestone | Unique Initial JS Files | Raw Size | Gzip Size | Delta vs Wave A (Task 17) | Budget (`256,000 B`) | Status |
|---|---:|---:|---:|---:|---:|---|
| **Wave A Baseline (`M3v2-17`)** | 2 (`index` + `rolldown-runtime`) | 722,342 B | **213,030 B** | `0 B` | 83.2% (`42,970 B` headroom) | **PASS** |
| **Wave B (`M3v2-26`)** | 2 | 751,753 B | **218,091 B** | `+5,061 B` | 85.2% (`37,909 B` headroom) | **PASS** |
| **Wave C (`M3v2-35`)** | 2 | 757,390 B | **219,118 B** | `+6,088 B` | 85.6% (`36,882 B` headroom) | **PASS** |
| **Wave D (`M3v2-49`)** | 2 | 757,565 B | **219,170 B** | `+6,140 B` | 85.6% (`36,830 B` headroom) | **PASS** |
| **Wave E Final (`M3v2-63`)** | 2 (`assets/index-*.js` + `rolldown-runtime`) | 762,976 B | **220,161 B** | **`+7,131 B`** | **86.0% (`35,839 B` headroom)** | **PASS** |

- All Wave E screens are lazy-split out of the initial shell (`EmergencyVault`: 5.10 kB gz, `Allowances`: 5.30 kB gz, `Business`: 9.52 kB gz, `Assistant`: 36.47 kB gz).
- Enforced continuously in CI (`.github/workflows/verify.yml`) via `node tests/m3v2/shell.mjs` (`--json` supported) alongside mobile `390x844` Playwright E2E acceptance (`tests/e2e/m3v2-acceptance.spec.ts` & `tests/e2e/m3v2.spec.ts`).

### 3. Separated Provider Trial Statuses, Regulatory Markings & Explicit Limitations (§18.4)

| Area | Verification Tier / Status | Explicit Markings & Limitations |
|---|---|---|
| **External Broker Connectors (`ibkr`, `trading212`, `kraken`, `coinbase`, `binance`, `bybit`)** | **Fixture-verified (`checkBroker` PASS) / Live controlled test-account trials: NOT RUN** | Per §18.4 & §23 Decision 5, **all 6 connectors remain `file-only` in the public registry** until controlled live/sandbox test-account trials pass. Recorded fixtures never constitute production sign-off. |
| **External Market Data & FX (`nbp:*`, `ecb:*`, `gus:*`, `manual_csv` vs `twelve_data`, `coingecko`, `metalpriceapi`)** | **Local cache + offline replay PASS (`0` Control Plane calls)** | Open official & user CSV series export/replay cleanly. Commercial series (`twelve_data`, `coingecko`, `metalpriceapi`) are strictly scrubbed from ZIP exports (`redistributable: false`) with `/api/v1/quotes/import-csv` recovery instructions. |
| **Polish OKI (`pl`, `country_packs`)** | **Statutory 2027 rules verified (`Dz.U. 2026 poz. 1098` & `poz. 1569`)** | Years `<= 2026` explicitly marked as **simulation**; years `>= 2028` require newly verified published parameters (no silent carryover); **partial-year** periods explicitly marked as estimates. Public UI uses neutral label (`Asset value tax` / `Podatek od wartości aktywów`, never `"OKI Tracker"`). |
| **Polish Private Rental Tax & JDG (`pl-business`)** | **2026/2027 statutory rules verified (`podatki.gov.pl`, `Dz.U. 2026 poz. 1585`, Polish VAT/PIT/ZUS 2026)** | **Partial-year** periods and unconfirmed invoices are explicitly marked; JDG module provides reserves, vehicle `50%`/`75%` allocations, and Accountant Pack only (no KPiR, payroll, tax filing, or KSeF). |
| **Child Login & Role (`child`)** | **Child-login gate CLOSED** | Only guardian-managed allowance programs and jars are active in M3v2 (`M3v2-53`..`54`). Separate `child` login/role remains blocked across API, DB (`CHECK`), and UI until a dedicated RLS & privacy acceptance pass (§23 Decision 6). |
| **Emergency Vault (`emergency_vault`)** | **Private RLS + `age v1.4.0` encrypted export PASS** | Strictly excludes credentials/PINs/seed phrases (`422`), never exported in standard ZIP backups, and does not constitute a legal will, power of attorney, or automatic post-mortem access transfer. |

### 4. §18.4 Final Release Verification Gate Results (Wave E · `M3v2-63`)

| Check | Command | Result | Details |
|---|---|---|---|
| Final Release Gate (`verifyRelease` + `checkWave('E')`) | `pnpm exec vitest run tests/m3v2/accept_tresorium_release.test.ts` | **PASS** | `001..028 -> 060`, 2-service Compose, shell `220,161 B <= 256,000 B`, 24 EN/PL locales & 4 menu groups, OpenAPI 0-diff, 21 AI tools & 14 skills, 2 adults + viewer + `pl-business`, logout, revocation, job retry, restart, connection drop, disabled-module export + bijective `verifyRoundTrip` (with unwrapped DEK rotation & 13-table no-secret-reactivation check), `0` Control-Plane calls |
| M3 -> M3v2 Upgrade & Full Round-Trip (`M3v2-62`) | `pnpm exec vitest run tests/m3v2/upgrade_and_restore_m3v2.test.ts` | **PASS** | `4/4` tests: exact `001..028 -> 060` schema parity vs fresh DB, broken FK/ZIP/scope/pure non-exported table (`emergency_items`, `bank_provider_credentials`, `broker_credentials`) non-empty rejection, Waves A–E Household + Business bijective round-trip with KEK `v1->v2` & unwrapped per-document DEK rotation (incl. duplicate-SHA256 docs, global source/target UUID disjointness across permutations, semantic remapped `transactions.fingerprint` + every `booking_confirmations.bank_row_payload.fingerprint`, negative `corrects_id`/permutation/fingerprint/payload tests), and cross-table UUID collision + opaque custom `flow_occurrences.occurrence_key` restore parity |
| OpenAPI Zero-Drift Contract Parity | `pnpm --filter @tresorium/contracts generate:openapi && git diff --exit-code -- packages/contracts/openapi.json` | **PASS** | Exit code 0 (zero drift) |
| Typecheck | `pnpm typecheck` | **PASS** | All workspace packages + root `tsc --noEmit` (**0 errors**) |
| Initial JS Shell Budget (`<= 250 KiB`) | `node tests/m3v2/shell.mjs` | **PASS** | **220,161 B** / 256,000 B gzip (**86.0%**, `+7,131 B` vs Wave A baseline `213,030 B`) |
| PostgreSQL FORCE RLS Matrix (`001..060`) | `pnpm test:rls` | **PASS** | **5/5 files, 35/35 tests** (clean `001..060` + in-place `001..028 -> 060`) |
| Full Repository Verify (Unit + Integration + E2E) | `pnpm verify` | **PASS** | `typecheck` + `build` + `vitest run` (**124/124 files, 924/924 tests**) + `playwright test` (**20/20 E2E specs**, incl. `m3v2-acceptance.spec.ts` offline-shell verification & `m3v2.spec.ts` 14-skill + reserves persistence) |
| Two-Container Clean Boot & Restart Smoke | `node --test tests/m1/boot_two_services.test.mjs` | **PASS** | Only `app` + `postgres`, `/health/ready` 200, migration `060`, fail-closed unauth API `401`, Postgres volume persistence across restart |
| Repository Supply-Chain & Release Trust Audit | `node tests/release.mjs --audit-repo` | **PASS** | Pinned digests, pinned actions, Trivy/TruffleHog/CodeQL/shell/mobile E2E CI gates verified |
| Migration Freeze & Boundary Check | `git diff --name-only main..HEAD -- packages/db/migrations/` | **PASS** | Strictly `056_emergency_vault.sql`..`060_business_costs.sql` added; `001`–`055` untouched |
| Independent Security & Architecture Audits | Block 1 (`50`–`52`), Block 2 (`53`–`54`), Block 3 (`55`–`59`), Block 4 (`60`–`63`) | **PASS (0 Critical / 0 Important)** | All 4 Wave E blocks independently signed off with `0` Critical / `0` Important: Block 1 (`1dfa19f`), Block 2 (`3dcbcd8`), Block 3 (`695cf8e`), and Block 4 (`14a0dd0`) |

### 5. Post-UI 12-Language Globalization Pass (§23.1) — COMPLETED

Per §23.1, the dedicated post-UI localization pass completed cleanly on top of M3v2 without changing the lazy-loading i18n architecture, frozen DB migrations (`001`–`060`), or initial JS shell budget:

- **14 supported UI locales × 24 modular namespaces = 336 JSON files (`5,386` verified leaf keys per locale, `75,404` total strings):** Base locales (`en`, `pl`) plus **`pt-BR`** (Brazilian Portuguese), **5 CEE locales** (`cs`, `sk`, `hu`, `ro`, `uk`), and **6 Western/Northern European locales** (`de`, `fr`, `es`, `it`, `nl`, `sv`).
- **Architecture & UX:** Single lazy loader in `apps/web/src/i18n.ts` (`en/core.json` remains the sole static entry bundle), unified 14-locale `LOCALE_IDS` contract in `packages/contracts/src/http.ts` & `packages/contracts/openapi.json`, native-autonym selectors in Onboarding (`onboarding-lang-select`) and Appearance (`appearance-locale-select`), and preserved quick header toggle (`header-locale-toggle`).
- **Verification & Budget:**
  - `tests/locales.ts` (`assertM3v2Namespaces`) & `tests/m1/preferences_and_format.test.ts`: **100% key and `{{interpolation}}` parity**, zero empty values, zero cross-namespace collisions, authentic language-specific diacritics/Cyrillic script, zero `"OKI Tracker"` strings (neutral `"Asset value tax"` translations in every language), and live `changeUiLocale` / `getFormattingLocale` switching across all 14 locales.
  - Initial JS shell (`node tests/m3v2/shell.mjs`): **`224,031 B / 256,000 B` gzip (`87.5%`, headroom `31,969 B`, `+3,870 B` vs Wave E 2-locale shell)** -> **PASS**.
  - Mobile `390x844` Playwright E2E (`tests/e2e/locales_14.spec.ts`): verified Onboarding & Appearance switching across all 14 locales with zero horizontal overflow (`scrollWidth - clientWidth <= 1`), zero raw keys, zero console/page errors, and reload persistence -> **PASS**.

### 6. Pre-Launch Global LTR Expansion (+8 Locales -> 22 Supported UI Locales) — COMPLETED

Ahead of the `v0.1.0` public release, the modular lazy-loaded i18n catalog was expanded by **8 additional global LTR languages** without touching frozen DB migrations (`001`–`060`) or exceeding the `250 KiB` initial JS shell budget:

- **22 supported UI locales × 24 modular namespaces = 528 JSON files (`5,386` verified leaf keys per locale, `118,492` total strings):** Previous 14 locales (`en`, `pl`, `pt-BR`, `cs`, `sk`, `hu`, `ro`, `uk`, `de`, `fr`, `es`, `it`, `nl`, `sv`) plus **`zh-CN`** (简体中文), **`zh-TW`** (繁體中文), **`ja`** (日本語), **`ko`** (한국어), **`tr`** (Türkçe), **`hi`** (हिन्दी), **`id`** (Bahasa Indonesia), and **`vi`** (Tiếng Việt). RTL locales (`ar`, `he`) remain explicitly deferred to a dedicated post-`v0.1.0` RTL layout milestone.
- **Script & Typography Hardening:** Added zero-CDN native/system CJK & Devanagari font precedence rules keyed by `html:lang(...)` in `packages/ui/src/tokens.css` (with comfortable `1.55` Devanagari line-height for `hi`), defensive `document.documentElement.lang` synchronization in `changeUiLocale` (ensuring Turkish `i`/`İ` CSS `uppercase` and Han unification), and unified 22-locale `LOCALE_IDS` contracts in `packages/contracts/src/http.ts` & `packages/contracts/openapi.json`.
- **Verification & Budget:**
  - `tests/locales.ts` (`assertM3v2Namespaces`) & `tests/m1/preferences_and_format.test.ts`: **100% key and `{{interpolation}}` parity** across all 22 locales × 24 namespaces, zero empty values, zero cross-namespace collisions, authentic CJK/Hangul/Devanagari/Turkish/Vietnamese/Indonesian script validation, zero `"OKI Tracker"` occurrences, and live `changeUiLocale` / `getFormattingLocale` switching across all 22 locales -> **PASS**.
  - Initial JS shell (`node tests/m3v2/shell.mjs`): **`226,386 B / 256,000 B` gzip (`88.4%`, headroom `29,614 B`, `+2,355 B` vs 14-locale shell)** -> **PASS**.
  - Mobile `390x844` Playwright E2E (`tests/e2e/locales_14.spec.ts`): verified Onboarding & Appearance switching across all 22 locales (including `zh-CN`, `zh-TW`, `ja`, `ko`, `tr`, `hi`, `id`, `vi`) with `<html lang="...">` sync, zero horizontal overflow (`scrollWidth - clientWidth <= 1`), zero raw keys, zero console/page errors, and reload persistence -> **PASS**.
