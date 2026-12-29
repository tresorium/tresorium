# Tresorium Self-Hosting & Data-Recovery Guide

Tresorium is an open-source AGPLv3 personal and household wealth ledger built to run completely autonomously on your own hardware. In self-hosted mode it operates with **zero external Control Plane dependencies** (`0` license check-ins, telemetry, or SaaS lock-in), **two containers** (`app` + `postgres:18.7-alpine`), and deterministic multi-year accounting you can verify offline from your own backups.

---

## 1. Architecture & 2-Container Deployment

The reference deployment in `compose.yaml` uses two containers:

1. **`app`**: Built from `Dockerfile` (Node 26 runtime serving the Fastify REST API, bundled React SPA, and background worker loops).
2. **`postgres`**: Stock **`postgres:18.7-alpine`** with `FORCE ROW LEVEL SECURITY` (`RLS`) enabled on every tenant-scoped table.

There is **no Redis**, **no external message broker**, and **no hosted Control Plane** required. Jobs, idempotency leases, FX/quote caches, and rate limits execute cleanly inside PostgreSQL.

### Readiness & Health Check

- `GET /health/ready` verifies database connectivity and migration integrity (`001` through `060`, including the `001`–`028` M1–M3 foundation and `029`–`060` M3v2 Waves A–E).
- `GET /api/v1/openapi.json` exposes the live OpenAPI 3.0.3 schema contract matching `packages/contracts/openapi.json`.

---

## 2. Clean Installation & Environment Configuration

### Required Secrets & Environment Variables

Mount secrets cleanly as Docker secrets or restricted environment variables (never commit `.env` or secret files to Git):

- `DATABASE_URL` — PostgreSQL connection string for the least-privilege application pool (`tresorium_app`), or `PGHOST`/`PGPORT`/`PGUSER`/`PGDATABASE` + `POSTGRES_PASSWORD_FILE` as configured in `compose.yaml`.
- `MIGRATION_DATABASE_URL` — PostgreSQL connection string with DDL privileges used for schema migrations (`001`–`028`).
- `KEY_ADMIN_DATABASE_URL` — Privileged PostgreSQL connection (`SUPERUSER` or `BYPASSRLS`) used **only** out-of-band when running Vault master key rotation (`rewrap`).
- `TRESORIUM_KEK_JSON` (or `TRESORIUM_KEK_FILE`) — Required by `apps/api/src/vault.ts` (`loadKeyringFromEnv()`) for Vault DEK wrapping/unwrapping, encrypted documents/exports, and `rewrap` rotation. Contains the active Key Encryption Key (`activeVersion`), 256-bit base64/hex `keys` map, and optional `authKey` (or `TRESORIUM_AUTH_KEY` / `TRESORIUM_AUTH_KEY_FILE`).
- `MASTER_ENCRYPTION_KEY_FILE` — Mounted by `compose.yaml` (`./secrets/master_encryption_key`); used as fallback secret for session/audit helpers and document ticket signing, **not** as a substitute for `TRESORIUM_KEK_FILE` / `TRESORIUM_KEK_JSON`.
- `TRESORIUM_BASE_URL` / `TRESORIUM_TRUSTED_ORIGINS` — Public origin URL for CSRF and session cookie verification.

Example minimal `TRESORIUM_KEK_JSON` (generate 32 random bytes per key using `openssl rand -hex 32`):

```json
{
  "activeVersion": 1,
  "keys": {
    "1": "<64-hex-char-or-base64-32-byte-secret>"
  },
  "authKey": "<64-hex-char-hmac-secret>"
}
```

### Schema Migrations (`001`–`028` and `029`–`060`)

Database schemas are strictly forward-only in `packages/db/migrations/`:

- `001`–`019`: Core workspace, RLS policies, Vault key envelopes, auth, preferences, cash ledger, FX, budgets, household sharing, job runtime, bank sync, documents, receipts, and local AI foundations (Milestones M1 & M2).
- `020`–`028`: Investments & Wealth extension — portfolios/trades (`020`), FIFO lots & matches (`021`), dividends (`022`), market quotes & macro series (`023`), observed & manual crypto (`024`), physical precious metals (`025`), properties, appraisals, loans & installments (`026`), daily wealth snapshots & valuation runs (`027`), and Polish Treasury bonds & issue terms (`028`).
- `029`–`060`: Tresorium M3v2 Waves A–E — opt-in modules & Day 0 starter (`029`–`035`), OKI PL & daily valuation (`036`–`037`), Inbox, recurring flows, contracts, personal loans & projects (`038`–`045`), asset TCO, rental tax & personal inflation (`046`–`050`), portfolio planning & read-only broker sync (`051`–`055`), Emergency Vault (`056`), family allowances (`057`), and separate Business workspaces, reserves, vehicle costs & Accountant Pack (`058`–`060`).

`migrate()` acquires a PostgreSQL session advisory lock, verifies SHA-256 checksums of all previously applied migrations before applying new versions, and wraps every migration file in an atomic transaction.

### Starting with Docker Compose

`compose.yaml` mounts three baseline secrets (`./secrets/postgres_password`, `./secrets/session_secret`, `./secrets/master_encryption_key`). To enable Vault DEK operations (encrypted document ingestion/export and `rewrap` key rotation), also provide `TRESORIUM_KEK_FILE` (or `TRESORIUM_KEK_JSON`) via a Compose override or environment configuration:

```yaml
# compose.override.yaml (example enabling Vault KEK keyring + public origin)
services:
  app:
    environment:
      TRESORIUM_KEK_FILE: /run/secrets/tresorium_kek
      TRESORIUM_BASE_URL: https://tresorium.example.com
      TRESORIUM_TRUSTED_ORIGINS: https://tresorium.example.com
    secrets:
      - tresorium_kek

secrets:
  tresorium_kek:
    file: ./secrets/tresorium_kek.json
```

```bash
# 1. Create secret files in ./secrets/: postgres_password, session_secret, master_encryption_key, tresorium_kek.json
# 2. Launch postgres + app containers
docker compose -f compose.yaml -f compose.override.yaml up -d
```

---

## 3. Upgrading Safely from M1/M2 (`001`–`019`) to M3 (`020`–`028`)

Upgrading an existing M1/M2 database to M3 preserves all accounts, transactions, documents, preferences, and Vault-sealed envelopes:

1. **Back up before upgrading:**
   - Export a full archive via `GET /api/v1/export?view=all` for each workspace.
   - Take a physical database snapshot with `pg_dump` before stopping containers.
2. **Deploy the M3 build:**
   - Start migrations (`020`–`028`) cleanly using `MIGRATION_DATABASE_URL`.
   - `migrate()` verifies every checksum for `001`–`019` and applies `020`–`028` sequentially.
   - Startup automatically synchronizes open bond `issue_terms` and verified macro snapshots when configured.
3. **Toggle the `investments_net_worth` module without data erasure:**
   - Enable wealth features per workspace via `PUT /api/v1/modules` (`{ "enabledModules": ["investments_net_worth", ...] }`) or workspace Settings.
   - Disabling `investments_net_worth` immediately enforces `403 MODULE_DISABLED` on investment/wealth endpoints and hides wealth UI widgets **without deleting or mutating any portfolio, trade, lot, bond, crypto, metal, loan, or `wealth_days` row**. Re-enabling restores full history immediately.

### Upgrading Safely from M3 (`001`–`028`) to M3v2 (`029`–`060`)

Upgrading an existing M3 (`001`–`028`) database to M3v2 (`029`–`060`) applies the 32 forward-only migrations (`029` through `060`) with zero schema drift against a fresh `001`–`060` installation:

1. **Pre-upgrade backup:** Export a full archive (`GET /api/v1/export?view=all`) and capture a physical `pg_dump` snapshot.
2. **Apply migrations `029`–`060`:** `migrate()` verifies every SHA-256 checksum for `001`–`028`, applies `029`–`060` atomically, and is strictly idempotent (running `migrate()` a second time applies `0` migrations).
3. **Opt-in preservation & Vault continuity:** Existing M3 accounts, transactions (including leap days such as `2024-02-29`), Vault DEK envelopes, documents, and disabled-module preferences remain intact and readable. New M3v2 optional modules stay disabled by default until explicitly enabled per workspace.
4. **Offline replay parity:** Existing M3 `wealth.v1` exports remain readable by `replayWealthDaysFromExport` without modification.

---

## 4. Vault Master Key (KEK) Rotation (`rewrap`)

Scope Data Encryption Keys (`public.key_versions`) are wrapped under the active Key Encryption Key (`kek_version`) using AES-256-GCM with canonical AAD binding and per-scope nonces.

To rotate your master key safely from version `1` to version `2`:

1. **Add the new key alongside the existing key** in `TRESORIUM_KEK_JSON` (or `TRESORIUM_KEK_FILE`), keeping `1` present while upgrading `activeVersion` to `2`:

```json
{
  "activeVersion": 2,
  "keys": {
    "1": "<existing-v1-32-byte-key>",
    "2": "<new-v2-32-byte-key>"
  },
  "authKey": "<auth-key>"
}
```

2. **Execute `rewrap(2, ...)` against `KEY_ADMIN_DATABASE_URL`:**
   - Because `public.key_versions` is protected by PostgreSQL `FORCE ROW LEVEL SECURITY`, `rewrap` validates that the connected database role holds `SUPERUSER` or `BYPASSRLS` privileges (failing closed with `403 RLS_BYPASS_REQUIRED` otherwise).
   - `rewrap` unwraps each historical DEK using KEK `v1`, enforces duplicate-nonce prevention, and atomically re-wraps it under KEK `v2` (`kek_version = 2`).
3. **Retire KEK `v1` and restart cleanly:**
   - Once `SELECT COUNT(*) FROM public.key_versions WHERE kek_version < 2` returns `0`, remove key `1` from `TRESORIUM_KEK_JSON` (keeping only `activeVersion: 2` and key `"2"`) and perform a clean restart of the `app` container.
   - Verify pre-rotation sealed documents and envelopes open cleanly under the rotated keyring.

---

## 5. Full Data Export (`wealth.v1`), Offline Replay & Data Recovery

### Tenant-Scoped ZIP Export (`GET /api/v1/export`)

Calling `GET /api/v1/export?view=all` (or `view=ours` / `view=mine`) streams a deterministic ZIP archive strictly bounded to PostgreSQL `RLS`-visible rows for the authenticated user:

- Workspace owners never receive other household members' private rows (`visibility = 'private'`), and vice versa.
- Cross-workspace isolation guarantees another workspace's data, identifiers, or BYOK quotes never appear in your archive.
- Every M3 wealth table (`portfolios`, `trades`, `lots`, `lot_matches`, `dividends`, `contributions`, `crypto_addresses`, `crypto_balance_observations`, `crypto_manual_positions`, `metal_lots`, `properties`, `appraisals`, `loans`, `installments`, `bond_positions`, `valuation_runs`, `wealth_days`, and permitted `byok_market_quotes`) is exported in both `.csv` (with CSV formula injection neutralization) and `.json` formats.

### The `wealth.v1` Manifest Section & `extensions.m3v2` (`manifest.json`)

Each archive's `manifest.json` embeds a validated `wealth` object (`version: "wealth.v1"`) with `extensions.m3v2` (`version: 1`) containing:

- **Versioned M3v2 extension (`wealth.extensions.m3v2`):** `version: 1`, exhaustive ordered `sections` list covering Waves A–E domain tables, `ruleVersions`, archive size/entry `limits`, and explicit `limitations`.
- **Workspace configuration:** `view`, `baseCurrency`, `country`, `timezone`, `enabledModules`, and `uiPreferences` (`locale`, `theme`, `colorMode`, `layout`, `preset`, `onboardingCompleted`).
- **Active snapshot span:** `wealthPeriod` (`from`, `to`, `dayCount`).
- **Permitted & open-data `referenceCatalog`:**
  - `instruments`: Only public instrument metadata referenced by the exported workspace's trades/dividends.
  - `issueTerms`: Treasury bond issue terms referenced by the workspace's bond positions.
  - `contributionLimits`: Statutory retirement wrapper limits for the workspace's country.
  - `macroObservations`: Open official macro series (`gus:*`, `nbp:*`, `ecb:*`).
  - `permittedQuotes` & `permittedFxQuotes`: Redistributable public/user-owned quotes (`nbp:*`, `ecb:*`, `gus:*`, `manual_csv`, `user_csv`, `manual:*`, `csv:*`).
- **`nonRedistributableSeries` (Metadata Only):** Identifiers for commercial series without raw prices (`instrumentKey`, `source`, `currency`, `exchange`, `interval`, `licenseTier`, `fromDay`, `toDay`, `sampleCount`, `redistributable: false`).
- **`recoveryInstructions`:** Actionable instructions (`docPath`, `csvImportEndpoint`, `csvHeader`, `steps`).

### Deterministic Full Archive Restore (`POST /api/v1/restore/preview` & `/api/v1/restore/commit`)

Owners with a freshly re-authenticated browser session can restore a verified Tresorium ZIP archive into an empty target workspace of matching `kind` (`personal`, `household`, or `business`):

1. **Preview (`POST /api/v1/restore/preview`):** Validates ZIP integrity, SHA-256 hashes for every file, strict topological FK integrity (including self-referential chains such as parent categories, superseding trades/OKI statements, and correction invoices), scope/view parity, and target emptiness (including non-exported scoped tables such as `broker_credentials`, `broker_checkpoints`, `emergency_items`, and `allowance_guardians`), returning a confirmation `digest`, record counts, modules to enable, and reported `missing` / `non_redistributable:*` items.
2. **Commit (`POST /api/v1/restore/commit`):** Requires the preview `digest` and executes atomically inside a single PostgreSQL transaction:
   - Generates fresh UUIDs for all restored records, remaps foreign keys, reconciliation fingerprints, and untouched `import_effects` digests, and recalculates derived `wealth_days` projections.
   - **Document DEK rotation:** Re-encrypts every restored document under a newly generated file DEK wrapped with the target scope's active DEK and current KEK version (works cleanly after KEK rotation via `rewrap`).
   - **Zero automatic reactivation:** Personal Access Tokens, AI settings/BYOK keys, bank connections, broker credentials/checkpoints (broker connections stay `revoked`), and M2 private share links / shared settlements are never exported or automatically reactivated (M2 links require explicit re-sharing).
   - **Emergency Vault separate channel:** Emergency Vault items (`emergency_items`) are never included in standard ZIP exports; transfer them exclusively via the separate re-authenticated `age`-encrypted Emergency Vault bundle (`POST /api/v1/emergency/bundle`; `POST /api/v1/emergency/export` generates the printable HTML sheet).
   - **Guardian-only family allowances:** Family allowance programs (`allowance_programs`, `allowance_jars`, `allowance_entries`) export strictly for authorized guardians (never non-guardian household members) and automatically bind the restoring owner as active guardian.

### Offline Deterministic Replay & Reconciliation

Using `replayWealthDaysFromExport(archiveEntries, options)` (from `apps/api/src/export.ts`), you can parse any exported ZIP archive plus optional local quote/FX/macro supplements and execute the exact M3 valuation engine (`reconstructDailyNetWorth` + `aggregateWealthDaysAcrossScopes`) offline, reproducing daily net worth series (`wealth_days`) identically across multi-year spans including leap days (`2024-02-29`).

### Recovering Non-Redistributable Commercial Market Data

Commercial market data sources (`twelve_data`, `twelvedata`, `coingecko`, `metalpriceapi`, and non-allowlisted BYOK vendor feeds) prohibit redistribution of raw third-party price ticks. Tresorium **never exports raw commercial price rows** into ZIP archives.

To restore missing commercial series on a new self-hosted instance under your own data rights:

1. Inspect `manifest.json` -> `wealth.nonRedistributableSeries` to see every commercial `(instrumentKey, source, currency, exchange, fromDay, toDay)` range.
2. **Option A — Re-fetch with your own BYOK API keys:** Configure your own provider API credentials on the restored instance and invoke `POST /api/v1/net-worth/backfill` (`publish: true`) for those instruments and date spans.
3. **Option B — Import your own historical EOD CSV quotes:** Prepare a CSV file under your own license rights with the canonical 5-column header:
   ```csv
   day,instrument,currency,price,basis
   2025-01-02,equity:XWAR:CDR,PLN,184.55,raw
   ```
   Upload it via `POST /api/v1/quotes/import-csv` (or the UI quote import tool). Imported quotes are stored as tenant-scoped `manual_csv` rows (`source = 'manual_csv'`), which are user-owned and redistributable in future backups.
4. Trigger `POST /api/v1/net-worth/backfill` (`{ "publish": true }`) to reconstruct complete `wealth_days` and `TWR`/`XIRR` performance metrics.

---

## 6. Running Without Third-Party Provider Secrets

Tresorium starts, passes `/health/ready`, accepts manual cash/investment/property/loan/metal/bond records, computes PIT-38 tax drafts and PL bond valuations, imports CSV EOD quotes (`POST /api/v1/quotes/import-csv`), runs `POST /api/v1/net-worth/backfill`, serves `/api/v1/net-worth/history` & `/api/v1/net-worth/performance`, and exports full `wealth.v1` archives with **zero third-party commercial provider API keys configured** (`TWELVE_DATA_API_KEY`, `COINGECKO_API_KEY`, `METALPRICEAPI_KEY`, and bank sync secrets all unset).

---

## 7. Security Boundaries

- **PostgreSQL `FORCE RLS`:** Every tenant-scoped and private table enforces `app_rls.ctx_workspace_id()`, `app_rls.ctx_user_id()`, and `app_rls.ctx_membership_epoch()` in PostgreSQL row-level security policies. Even application bugs cannot cross workspace or private-member boundaries.
- **Read-Only AI & MCP Tools:** Assistant/MCP adapters strictly execute read-only scoped queries with zero SQL write privileges and zero secret access.
- **Zero Card Secrets Stored:** Primary Account Numbers (PAN), CVV/CVC codes, and card PINs are actively detected and rejected (`422`) across transactions, loans, notes, AI prompts, and imports; static column assertions block secret columns from export.
- **Zero Crypto Private Keys Stored:** Crypto tracking is strictly watch-only (public blockchain addresses plus observed snapshots and manual position quantities). Seed phrases, mnemonics, WIFs, and `xprv` extended private keys are rejected at ingress and never persisted.
- **Zero Financial Browser Persistence & Budgeted Shell:** PWA precaching stores only static app shell assets (`tresorium-shell-*`), never `/api/*` or `/export/*` responses, and keeps `localStorage`, `sessionStorage`, and `IndexedDB` free of financial data. The initial JS shell stays strictly within the `256,000 B` (`250 KiB`) gzip budget (enforced in CI via `node tests/m3v2/shell.mjs`). See `docs/m3v2-acceptance.md` for full Wave A–E acceptance evidence, separated external provider trial statuses (`file-only`), and the post-UI 12-language (`pt-BR`, CEE) localization roadmap.
