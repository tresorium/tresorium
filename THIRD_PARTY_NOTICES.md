# Third-Party Notices & License Compliance

## Tresorium License & Corresponding Source (`AGPL-3.0-only`)

Tresorium is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See [LICENSE](./LICENSE) for the full license text.

In accordance with **Sections 6 and 13 of the GNU AGPL v3.0**, the Complete Corresponding Source for every official release is published and pinned to its exact immutable Git release tag and commit SHA:

- **Source repository:** https://github.com/tresorium/tresorium
- **Release tag tree (example `v0.1.0`):** https://github.com/tresorium/tresorium/tree/v0.1.0
- **Release source archive (example `v0.1.0`):** https://github.com/tresorium/tresorium/archive/refs/tags/v0.1.0.tar.gz
- **GitHub Release corresponding source tarball:** attached to every release as `tresorium-<tag>-corresponding-source.tar.gz` alongside `SHA256SUMS.txt`, `release-manifest.json`, and the CycloneDX SBOM (`tresorium-<tag>.sbom.cdx.json`).

---

## Supply-Chain & Release Verification Tools

| Tool | Pinned Version | License | Source | Role |
| ---- | -------------- | ------- | ------ | ---- |
| **Aqua Security Trivy** | `0.77.0` (`v0.77.0`) | `Apache-2.0` | https://github.com/aquasecurity/trivy/releases/tag/v0.77.0 | Filesystem/secret/base-image/OCI vulnerability scanning (blocking unresolved High/Critical CVEs) and CycloneDX SBOM generation |
| **Sigstore Cosign** | `3.1.6` (`v3.1.6`) | `Apache-2.0` | https://github.com/sigstore/cosign/releases/tag/v3.1.6 | Keyless GitHub Actions OIDC signing, CycloneDX SBOM attestation, and signature verification by OCI digest |
| **TruffleHog OSS** | `3.100.1` | `AGPL-3.0-only` | https://github.com/trufflesecurity/trufflehog | Read-only CI credential leak detection (`ghcr.io/trufflesecurity/trufflehog:3.100.1@sha256:9c7a8325d43a4af2960d3f21d61a08981d8a1bf0542e007efa2e47097e386452`) |
| **FiloSottile/age** | `1.4.0` (`v1.4.0`) | `BSD-3-Clause` | https://github.com/FiloSottile/age/releases/tag/v1.4.0 | Offline recipient-only encryption for Emergency Vault (`.zip.age`) and Accountant Pack bundles, verified by Sigsum v2 transparency proof (`sigsum-generic-2025-1`, 2-of-3 witnesses via `scripts/verify-age-sigsum.mjs`) and SHA-256 (`linux/amd64` archive: `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd`, `.proof`: `ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865`, binary `age`: `6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af`; `linux/arm64` archive: `2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436`, `.proof`: `a44288eeefa0fa2a03dcd2bab72ad44224964c9511aabbe02c56f64fce43df2e`, binary `age`: `e4421cf4609c8a83ed592883e4db33e52749652dd112278acadd86af89cbebec`; advisories verified 2026-12-22: 0 open on `v1.4.0`, historical `GHSA-32gq-x56h-299c` fixed in `1.2.1`) |

---

## Runtime Container Base Images (Digest-Pinned Multi-Arch OCI)

| Image | Pinned OCI Index Digest | Platforms | Upstream License |
| ----- | ----------------------- | --------- | ---------------- |
| `node:26.15.1-alpine` | `sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33` | `linux/amd64`, `linux/arm64/v8` | Node.js (`MIT`) + Alpine Linux base packages (full inventory in per-release CycloneDX SBOM) |
| `postgres:18.7-alpine` | `sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5` | `linux/amd64`, `linux/arm64/v8` | PostgreSQL License + Alpine Linux base packages |

---

## Direct External Workspace Dependencies

Exact versions pinned in `pnpm-lock.yaml` (49 direct dependencies across workspace packages: 37 runtime + 12 development-only; 442 total resolved packages in the lockfile):

### Runtime Dependencies

| Package | Version | SPDX License |
| ------- | ------- | ------------ |
| `@aws-sdk/client-s3` | `3.1193.0` | `Apache-2.0` |
| `@better-auth/passkey` | `1.7.30` | `MIT` |
| `@fastify/helmet` | `13.2.1` | `MIT` |
| `@fastify/multipart` | `10.1.10` | `MIT` |
| `@fastify/rate-limit` | `11.3.0` | `MIT` |
| `@fastify/static` | `11.0.0` | `MIT` |
| `@fastify/swagger` | `9.10.0` | `MIT` |
| `@modelcontextprotocol/server` | `2.5.0` | `Apache-2.0` |
| `@tanstack/react-table` | `9.3.1` | `MIT` |
| `@zip.js/zip.js` | `2.27.0` | `BSD-3-Clause` |
| `argon2` | `0.45.3` | `MIT` |
| `better-auth` | `1.7.30` | `MIT` |
| `csv-parse` | `7.0.3` | `MIT` |
| `csv-stringify` | `6.9.0` | `MIT` |
| `drizzle-orm` | `0.45.4` | `Apache-2.0` |
| `echarts` | `6.1.0` | `Apache-2.0` |
| `fast-xml-parser` | `5.12.1` | `MIT` |
| `fastify` | `5.12.10` | `MIT` |
| `file-type` | `22.4.0` | `MIT` |
| `i18next` | `27.2.13` | `MIT` |
| `jose` | `6.3.1` | `MIT` |
| `lightweight-charts` | `5.4.0` | `Apache-2.0` |
| `lossless-json` | `4.3.4` | `MIT` |
| `lucide-react` | `1.94.0` | `ISC` |
| `openai` | `7.77.0` | `Apache-2.0` |
| `pg` | `8.23.1` | `MIT` |
| `pg-boss` | `12.41.0` | `MIT` |
| `radix-ui` | `1.8.4` | `MIT` |
| `re2` | `1.27.2` | `BSD-3-Clause` |
| `react` | `19.3.1` | `MIT` |
| `react-dom` | `19.3.1` | `MIT` |
| `react-hook-form` | `7.93.0` | `MIT` |
| `react-i18next` | `18.0.3` | `MIT` |
| `read-excel-file` | `9.3.29` | `MIT` |
| `sharp` | `0.35.6` | `Apache-2.0` |
| `undici` | `8.14.1` | `MIT` |
| `zod` | `4.6.7` | `MIT` |

### Build, Typecheck & Test Dependencies (Development Only)

| Package | Version | SPDX License |
| ------- | ------- | ------------ |
| `@playwright/test` | `1.66.1` | `Apache-2.0` |
| `@tailwindcss/vite` | `4.3.5` | `MIT` |
| `@types/node` | `26.6.12` | `MIT` |
| `@types/pg` | `8.23.1` | `MIT` |
| `@types/react` | `19.3.3` | `MIT` |
| `@types/react-dom` | `19.3.0` | `MIT` |
| `@vitejs/plugin-react` | `6.3.1` | `MIT` |
| `tailwindcss` | `4.3.5` | `MIT` |
| `typescript` | `6.0.3` | `Apache-2.0` |
| `vite` | `8.4.2` | `MIT` |
| `vitest` | `5.1.2` | `MIT` |
| `yaml` | `2.9.1` | `ISC` |

### Transitive Lockfile License Summary

All 442 resolved packages in `pnpm-lock.yaml` carry permissive or weak-copyleft OSI-approved licenses compatible with `AGPL-3.0-only`:

- `MIT`: 324 packages
- `Apache-2.0`: 53 packages
- `ISC`: 15 packages
- `MPL-2.0`: 12 packages
- `BSD-3-Clause`: 11 packages
- `LGPL-3.0-or-later`: 10 packages (`@img/sharp-libvips-*` platform binaries)
- `BlueOak-1.0.0`: 9 packages
- `0BSD`: 3 packages
- `Apache-2.0 AND LGPL-3.0-or-later`: 3 packages (`@img/sharp-win32-*` platform binaries)
- `(MIT OR CC0-1.0)`: 1 package (`type-fest`)
- `Apache-2.0 AND LGPL-3.0-or-later AND MIT`: 1 package (`@img/sharp-wasm32`)

### TradingView Lightweight Charts Attribution Notice

`@tresorium/web` bundles `lightweight-charts@5.4.0` (`Apache-2.0`) solely inside lazy-loaded wealth chart chunks (the Metals and Net Worth views). In accordance with TradingView's Apache-2.0 NOTICE requirements:

- **Product Creator Attribution:** TradingView Lightweight Charts™ (`Copyright 2023 TradingView, Inc.`, <https://www.tradingview.com/>), licensed under the Apache License, Version 2.0 (<http://www.apache.org/licenses/LICENSE-2.0>).
- **Incorporated Notice:** This software incorporates several parts of `tslib` (<https://github.com/Microsoft/tslib>, `(c) Microsoft Corporation`) that are covered by BSD Zero Clause License (`0BSD`).
- **UI Attribution:** Both views render TradingView attribution and an explicit visible link to <https://www.tradingview.com/> (including the chart's `attributionLogo` on the Metals view).

### FiloSottile/age Binary Redistribution License (`BSD-3-Clause`)

The Tresorium container image redistributes the pre-built `age` `v1.4.0` binary (<https://github.com/FiloSottile/age/releases/tag/v1.4.0>) verified via Sigsum transparency proof and SHA-256 digest. Full upstream license notice:

```text
Copyright 2019 The age Authors
Copyright 2019 Google LLC
Copyright 2022 Filippo Valsorda

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of the age project nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

The complete machine-readable inventory of every OS and application component inside each published container image is generated by **Trivy 0.77.0** in CycloneDX JSON format and attested to the image digest via **Cosign 3.1.6**.
