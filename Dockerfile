# syntax=docker/dockerfile:1

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g pnpm@12.29.0
WORKDIR /app

FROM base AS build
ARG TARGETARCH
ARG AGE_VERSION=v1.4.0
ARG AGE_SHA256_AMD64=63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd
ARG AGE_SHA256_ARM64=2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436
ARG AGE_PROOF_SHA256_AMD64=ceca6514c1e74e3e17de97e17736b0b1cfc59deab9a11bb9ac12ef4b2477f865
ARG AGE_PROOF_SHA256_ARM64=a44288eeefa0fa2a03dcd2bab72ad44224964c9511aabbe02c56f64fce43df2e
ARG AGE_BIN_SHA256_AMD64=6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af
ARG AGE_BIN_SHA256_ARM64=e4421cf4609c8a83ed592883e4db33e52749652dd112278acadd86af89cbebec
COPY scripts/verify-age-sigsum.mjs /tmp/verify-age-sigsum.mjs
RUN apk add --no-cache python3 make g++ ca-certificates \
  && ARCH="${TARGETARCH:-$(uname -m)}" \
  && case "$ARCH" in \
       amd64|x86_64) AGE_ARCH=amd64; AGE_SHA256="$AGE_SHA256_AMD64"; AGE_PROOF_SHA256="$AGE_PROOF_SHA256_AMD64"; AGE_BIN_SHA256="$AGE_BIN_SHA256_AMD64" ;; \
       arm64|aarch64) AGE_ARCH=arm64; AGE_SHA256="$AGE_SHA256_ARM64"; AGE_PROOF_SHA256="$AGE_PROOF_SHA256_ARM64"; AGE_BIN_SHA256="$AGE_BIN_SHA256_ARM64" ;; \
       *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;; \
     esac \
  && wget -q -O /tmp/age.tar.gz "https://github.com/FiloSottile/age/releases/download/${AGE_VERSION}/age-${AGE_VERSION}-linux-${AGE_ARCH}.tar.gz" \
  && wget -q -O /tmp/age.tar.gz.proof "https://github.com/FiloSottile/age/releases/download/${AGE_VERSION}/age-${AGE_VERSION}-linux-${AGE_ARCH}.tar.gz.proof" \
  && echo "${AGE_SHA256}  /tmp/age.tar.gz" | sha256sum -c - \
  && echo "${AGE_PROOF_SHA256}  /tmp/age.tar.gz.proof" | sha256sum -c - \
  && node /tmp/verify-age-sigsum.mjs /tmp/age.tar.gz /tmp/age.tar.gz.proof \
  && tar -xzf /tmp/age.tar.gz -C /tmp age/age \
  && echo "${AGE_BIN_SHA256}  /tmp/age/age" | sha256sum -c - \
  && install -m 0755 -o root -g root /tmp/age/age /usr/local/bin/age \
  && rm -rf /tmp/age.tar.gz /tmp/age.tar.gz.proof /tmp/age /tmp/verify-age-sigsum.mjs \
  && /usr/local/bin/age --version | grep -qx "${AGE_VERSION}"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY packages/providers/package.json packages/providers/tsconfig.json ./packages/providers/
COPY packages/contracts/package.json packages/contracts/tsconfig.json ./packages/contracts/
COPY packages/country-packs/package.json packages/country-packs/tsconfig.json ./packages/country-packs/
COPY packages/imports/package.json packages/imports/tsconfig.json ./packages/imports/
COPY packages/skills/package.json packages/skills/tsconfig.json ./packages/skills/
COPY packages/ui/package.json packages/ui/tsconfig.json ./packages/ui/

RUN pnpm install --frozen-lockfile --strict-peer-dependencies

COPY apps ./apps
COPY packages ./packages

RUN pnpm build
RUN pnpm --filter @tresorium/api --prod deploy /app/deploy/api

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="Tresorium" \
      org.opencontainers.image.description="Self-hosted personal finance and wealth operating system" \
      org.opencontainers.image.source="https://github.com/tresorium/tresorium" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV TRESORIUM_STATIC_DIR=/app/web/dist
ENV TRESORIUM_DOCUMENTS_DIR=/var/lib/tresorium/documents
ENV TRESORIUM_AGE_BIN=/usr/local/bin/age

WORKDIR /app

RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* \
  && addgroup -S -g 1001 tresorium \
  && adduser -S -H -u 1001 -G tresorium -h /app -s /sbin/nologin tresorium \
  && mkdir -p /app/api /app/web/dist /var/lib/tresorium/documents \
  && chown -R tresorium:tresorium /var/lib/tresorium/documents

COPY --from=build --chown=root:root /usr/local/bin/age /usr/local/bin/age
COPY --from=build /app/deploy/api ./api
COPY --from=build /app/apps/web/dist ./web/dist

RUN chown -R root:root /app && chmod -R go-w,a+rX /app && chmod 0755 /usr/local/bin/age

USER tresorium

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health/ready').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "/app/api/dist/server.js"]
