# Security Policy

## Reporting a Vulnerability Privately

**Do not open public GitHub issues or pull requests for suspected security vulnerabilities.**

Please report vulnerabilities privately through GitHub Private Vulnerability Reporting:

- **Private Advisory Form:** https://github.com/tresorium/tresorium/security/advisories/new
- **How GitHub Private Vulnerability Reporting works:** https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately

### What to Include

- A clear description of the vulnerability, affected endpoint/module, and security impact (e.g., cross-tenant RLS bypass, authentication/session flaw, cryptographic weakness, parser DoS/XSS, supply-chain issue).
- Minimal reproduction steps, payload, or proof of concept.
- Affected release tag, commit SHA, or OCI image `@sha256:` digest.

### Response & Disclosure Timeline

- **Initial acknowledgment:** within 72 hours.
- **Triage & severity assessment:** within 7 calendar days.
- **Coordinated disclosure:** we coordinate fix release, advisory publication, and CVE assignment (if applicable) before public disclosure.

## Supported Versions

Security fixes are released for the latest tagged minor version on `main`:

| Version | Supported |
| ------- | --------- |
| `0.1.x` (M1) | Yes |
| Untagged development snapshots | Best-effort only; deploy signed tagged releases |

## Verifying Signed Releases (Cosign 3.1.6 + GitHub OIDC)

Every official Tresorium container image is multi-arch (`linux/amd64`, `linux/arm64`), scanned with **Trivy 0.77.0** (blocking any unresolved High/Critical CVE), accompanied by a CycloneDX SBOM, and signed exclusively on verified Git tags using **Cosign 3.1.6** with Sigstore keyless GitHub Actions OIDC.

Always pull and verify by immutable `@sha256:` digest — never trust an unverified mutable tag:

```bash
IMAGE_REF="ghcr.io/tresorium/tresorium@sha256:<DIGEST>"

# 1. Verify keyless Sigstore OIDC signature, issuer, and exact tagged release workflow identity
#    (or pin an exact release tag with --certificate-identity "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0")
cosign verify \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  --certificate-identity-regexp '^https://github\.com/tresorium/tresorium/\.github/workflows/release\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' \
  "${IMAGE_REF}"

# 2. Verify attached CycloneDX SBOM attestation bound to the exact image digest
cosign verify-attestation \
  --type cyclonedx \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  --certificate-identity-regexp '^https://github\.com/tresorium/tresorium/\.github/workflows/release\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' \
  "${IMAGE_REF}"
```

## Security Architecture Summary

- **Database isolation:** PostgreSQL 18.7 Row-Level Security (`FORCE ROW LEVEL SECURITY`) with per-transaction `SET LOCAL` tenant/membership context and dedicated non-superuser runtime roles.
- **Authentication & sessions:** Argon2id password hashing, WebAuthn Passkeys, TOTP 2FA with atomic single-use backup codes, short-lived access tokens with refresh token reuse detection, and per-origin CSP + HSTS + `no-store` API headers.
- **Data protection:** AES-256-GCM envelope encryption for secrets and documents, linear-time `re2` regex evaluation for categorization rules, strict CSV/XLSX/MT940/OFX parser limits, and offline cache clearing on logout.
- **Self-hosted isolation:** Strictly 2 containers (`app`, `postgres`), non-root runtime user, Docker secrets outside the image, internal database network, zero Redis, and zero telemetry or external hosting calls.
- **CI/CD hardening:** Fork pull-request workflows execute with strictly read-only permissions (`writePermissions: []`), never use `pull_request_target`, pin every GitHub Action to a full 40-hex commit SHA, and pin every container image to an `@sha256:` digest.
