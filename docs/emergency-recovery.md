# Offline Emergency Vault Recovery (`age` v1.4.0)

This guide explains how to generate a recipient key, export an encrypted Emergency Vault bundle (`.zip.age`), deliver the decryption key safely out-of-band, and decrypt + verify the bundle completely offline without Tresorium running.

> **Important privacy & security rules**
> - Tresorium **never** stores passwords, PINs, full card numbers, CVVs, 2FA secrets, recovery codes, API tokens, private keys, or seed phrases in the Emergency Vault.
> - Tresorium **never** sends Emergency Vault files automatically and does **not** implement dead-man's switches.
> - In a household, each partner confirms and exports their own private part separately.
> - Only native public `age` recipients (`age1pq1...` post-quantum hybrid or classic `age1...` X25519) are accepted. Plugins, SSH keys, passphrases, and secret keys are rejected.

---

## 1. Pinned Official `age` Release & Verification

Tresorium pins official **FiloSottile/age `v1.4.0`** (`BSD-3-Clause`), verified against upstream release artifacts, manual, and GitHub Security Advisories on **2026-12-22** (zero open advisories on `v1.4.0`; historical `GHSA-32gq-x56h-299c` affected `< 1.2.1` only):

- **Release:** <https://github.com/FiloSottile/age/releases/tag/v1.4.0>
- **Manual (`age.1`):** <https://github.com/FiloSottile/age/blob/main/doc/age.1.ronn>
- **Security Advisories:** <https://github.com/FiloSottile/age/security/advisories>

| Asset | SHA-256 |
| --- | --- |
| `age-v1.4.0-linux-amd64.tar.gz` | `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd` |
| `age-v1.4.0-linux-amd64.tar.gz.proof` | `ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865` |
| `age/age` (extracted Linux `amd64` binary) | `6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af` |
| `age-v1.4.0-linux-arm64.tar.gz` | `2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436` |
| `age-v1.4.0-linux-arm64.tar.gz.proof` | `a44288eeefa0fa2a03dcd2bab72ad44224964c9511aabbe02c56f64fce43df2e` |
| `age/age` (extracted Linux `arm64` binary) | `e4421cf4609c8a83ed592883e4db33e52749652dd112278acadd86af89cbebec` |

Verify both the **Sigsum transparency proof** (`sigsum-generic-2025-1`, 2-of-3 witnesses) and **SHA-256** before running on Linux:

```bash
# Example for linux/amd64 (replace with arm64 hashes on ARM64)
echo "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  age-v1.4.0-linux-amd64.tar.gz" | sha256sum -c -
echo "ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865  age-v1.4.0-linux-amd64.tar.gz.proof" | sha256sum -c -
node scripts/verify-age-sigsum.mjs age-v1.4.0-linux-amd64.tar.gz age-v1.4.0-linux-amd64.tar.gz.proof
tar -xzf age-v1.4.0-linux-amd64.tar.gz
echo "6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af  age/age" | sha256sum -c -
./age/age --version
# Expected output: v1.4.0
```

---

## 2. Generate a Recipient Keypair (Trusted Family Contact)

The trusted recipient generates the keypair on their own device (or on an offline machine):

```bash
# Default in age v1.4.0 (recommended post-quantum hybrid recipient: age1pq1...)
age-keygen -o emergency-recipient.key

# Optional classic X25519 recipient (age1..., compatible with older age v1.x tools):
age-keygen -pq=false -o emergency-recipient-classic.key
```

`age-keygen` prints a line starting with `# public key: age1pq1...` (or `age1...`).

- **Share ONLY the public recipient** (`age1pq1...` or `age1...`) with Tresorium when generating the bundle.
- **NEVER paste `AGE-SECRET-KEY-...` into Tresorium** or send the private key file over the same channel as the `.zip.age` bundle.

---

## 3. Separate Channel Handoff & Test Drill

1. Export the `.zip.age` file in Tresorium (`POST /api/v1/emergency/bundle`, protected by fresh re-authentication and a single-use grant).
2. Store the `.zip.age` archive in an offline backup location (encrypted USB drive, safe, or trusted family archive).
3. Deliver the private key (`emergency-recipient.key`, printed or on paper/hardware) via a **separate physical or out-of-band channel** — never in the same email, chat, or folder as `.zip.age`.
4. **Always run a decryption drill once** before relying on the backup (Section 4) and re-export whenever your wealth or contacts change.

---

## 4. Decrypt and Verify Completely Offline

With official `age` installed on any offline machine (Linux, macOS, Windows):

```bash
# 1. Decrypt the .zip.age file into a local ZIP archive
age --decrypt --identity emergency-recipient.key \
    --output emergency-vault.zip \
    tresorium-emergency-vault-YYYY-MM-DD.zip.age

# 2. Extract the archive into an empty local directory
mkdir -p emergency-vault-unpacked
unzip emergency-vault.zip -d emergency-vault-unpacked
cd emergency-vault-unpacked

# 3. Inspect manifest.json and verify SHA-256 of every file
cat manifest.json
sha256sum emergency-vault.html emergency-vault.json
```

Confirm that the SHA-256 digests of `emergency-vault.html` and `emergency-vault.json` match the exact `sha256` values recorded in `manifest.json`.

Then open `emergency-vault.html` directly in any local browser (it contains **zero** external URLs, scripts, fonts, or images) and print to paper or PDF if needed.

---

## 5. Re-validating `emergency-vault.json` Before Re-importing into Tresorium

Tresorium does **not** expose an automatic bulk-import endpoint for decrypted Emergency Vault bundles:
- Manual re-entry via `POST /api/v1/emergency/items` validates every continuity item with `validateVaultItem`.
- Any server-side import workflow for decrypted `emergency-vault.json` passes the file through `validateEmergencyBundleImportJson` in `apps/api/src/restore.ts`, which enforces a strict top-level key allowlist and validates every entry in `items` via `validateVaultItem` (the `inventory` section is informational snapshot metadata and is not imported into `emergency_items`).

Any unknown top-level key, unknown item field, or forbidden credential pattern (password, PIN, PAN, CVV, 2FA/TOTP secret, recovery code, seed phrase, private key, API token) causes validation to fail closed with HTTP `422`.
