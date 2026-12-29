# Tresorium

**Tresorium** is an open-source, self-hosted personal finance and wealth operating system built on Node.js 26, PostgreSQL 18, Fastify, React 19, Vite 8, and Tailwind CSS v4.

## Architecture Overview

A production self-hosted deployment runs **two containers** via Docker Compose:

- `app` — Multi-stage non-root Node.js 26 (`node:26.15.1-alpine`) server hosting the Fastify API (`/health/ready`) and the built static SPA from the same origin, bound to `127.0.0.1` only.
- `postgres` — PostgreSQL 18.7 (`postgres:18.7-alpine`) reachable **only on the internal Docker network** (no host port published), persisting database state to the named volume `postgres_data` (`/var/lib/postgresql`).

Encrypted uploaded documents are stored in the named volume `documents_data` (`/var/lib/tresorium/documents`), separate from container layers.

## Quick Start (Self-Hosted on `localhost`)

### 1. Generate Runtime Secrets Outside the Image

Never bake secrets into the Docker image or commit them to Git. Create a private `./secrets` directory on the host before starting Compose:

```bash
umask 077
mkdir -p ./secrets
chmod 700 ./secrets

openssl rand -hex 24 > ./secrets/postgres_password
openssl rand -hex 32 > ./secrets/session_secret
openssl rand -hex 32 > ./secrets/master_encryption_key

# Restrict host access via directory mode 700 while allowing non-root containers to read mounted /run/secrets/*
chmod 444 ./secrets/postgres_password ./secrets/session_secret ./secrets/master_encryption_key
```

> Store an offline encrypted copy of `master_encryption_key` and `postgres_password` in your password manager. Without `master_encryption_key`, encrypted document backups cannot be decrypted.

### 2. Start the Stack

```bash
docker compose up -d --build
```

Verify readiness on `localhost`:

```bash
curl -fsS http://127.0.0.1:3000/health/ready
```

Expected response:

```json
{"status":"ready","database":"ok"}
```

By default, `app` binds strictly to `127.0.0.1:3000` (configurable via `APP_PORT`) and `postgres` exposes port `5432` **only inside the internal Compose network**.

### 3. Terminate HTTPS with a Reverse Proxy

Do not expose the unencrypted HTTP port directly to the public internet. Place an HTTPS reverse proxy (such as Caddy, nginx, or Traefik) in front of `http://127.0.0.1:3000` with TLS 1.2+/1.3 certificates and HSTS.

Example `Caddyfile`:

```caddy
finance.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

When running behind a reverse proxy (Caddy, nginx, or Traefik), pass your public origin and trusted proxy configuration to Compose (for example via `.env` or environment variables):

```bash
TRESORIUM_BASE_URL=https://finance.example.com \
TRUSTED_PROXIES=127.0.0.1 \
docker compose up -d
```

Optional overrides: `TRESORIUM_TRUSTED_ORIGINS` (comma-separated additional allowed origins) and `TRESORIUM_RP_ID` (explicit WebAuthn relying-party ID; defaults to the hostname from `TRESORIUM_BASE_URL`).

For local-only use on a single workstation, access `http://localhost:3000` or `http://127.0.0.1:3000` directly (both loopback origins are accepted by default when `TRESORIUM_BASE_URL` is unset), or use local TLS (`caddy reverse-proxy --from https://localhost:8443 --to 127.0.0.1:3000` with `TRESORIUM_BASE_URL=https://localhost:8443` and `TRUSTED_PROXIES=127.0.0.1`) when testing WebAuthn/passkeys and secure cookies.

## Backup and Restore

### Create a Consistent Backup

Back up both the PostgreSQL database dump, the `documents_data` volume, and your `./secrets` directory (encrypted at rest):

```bash
mkdir -p ./backups
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

# 1. Logical PostgreSQL dump
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-tresorium}" -Fc "${POSTGRES_DB:-tresorium}" \
  > "./backups/tresorium-db-${STAMP}.dump"

# 2. Encrypted documents volume archive
docker compose run --rm --no-deps --user 0 --entrypoint sh \
  -v "$PWD/backups:/backup" \
  app -c "tar -czf \"/backup/tresorium-documents-${STAMP}.tar.gz\" -C /var/lib/tresorium/documents ."
```

### Restore onto a Fresh Host

1. Restore `./secrets/*` (especially `postgres_password`, `session_secret`, and `master_encryption_key`) with the same permissions shown above.
2. Start PostgreSQL and wait for it to become healthy:
   ```bash
   docker compose up -d --wait postgres
   ```
3. Restore the PostgreSQL dump:
   ```bash
   cat ./backups/tresorium-db-<STAMP>.dump | \
     docker compose exec -T postgres pg_restore -U "${POSTGRES_USER:-tresorium}" -d "${POSTGRES_DB:-tresorium}" --clean --if-exists --no-owner
   ```
4. Let Compose build and create the `app` service (initializing the Compose-managed `documents_data` volume), then restore the encrypted documents archive with `tresorium:tresorium` ownership:
   ```bash
   docker compose create --build app
   docker compose run --rm --no-deps --user 0 --entrypoint sh \
     -v "$PWD/backups:/backup:ro" \
     app -c 'find /var/lib/tresorium/documents -mindepth 1 -delete && tar -xzf /backup/tresorium-documents-<STAMP>.tar.gz -C /var/lib/tresorium/documents && chown -R tresorium:tresorium /var/lib/tresorium/documents'
   ```
5. Start the application and verify readiness:
   ```bash
   docker compose up -d --wait app
   curl -fsS http://127.0.0.1:3000/health/ready
   ```

## Local Development

Requirements: **Node.js 26.15.0+** (`node:26.15.1-alpine` in Docker) and **pnpm 12.29.0**.

```bash
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm test:rls
pnpm build
pnpm verify
```

Run the two-service Docker Compose smoke test (uses an isolated project name and temporary secrets):

```bash
node --test tests/m1/boot_two_services.test.mjs
```

## License and Corresponding Source (AGPL-3.0-only)

Tresorium is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See [LICENSE](./LICENSE) for the full license text.

In accordance with **Section 13 of the GNU AGPL v3.0**, the Complete Corresponding Source for each specific release is published under the matching immutable Git release tag:

- Current release (`v0.1.0`): `https://github.com/tresorium/tresorium/tree/v0.1.0`
- Release archive: `https://github.com/tresorium/tresorium/archive/refs/tags/v0.1.0.tar.gz`

If you modify Tresorium and allow users to interact with it over a computer network, you must make the Corresponding Source of your exact running release available to those users under `AGPL-3.0-only`.
