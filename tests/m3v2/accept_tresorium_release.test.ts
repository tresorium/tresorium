import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import {
  createDiskStorageBackend,
  put as putDocument,
} from "../../apps/api/src/documents/store.js";
import { saveVaultItem } from "../../apps/api/src/emergency.js";
import {
  acceptInvite,
  changeRole,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  enqueueJob,
  registerJobHandler,
  runJobWithResult,
} from "../../apps/api/src/jobs.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { serializeOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  type Ctx,
  ForbiddenError,
  type Id,
  isReadonlySkillToolName,
  READONLY_AI_TOOL_NAMES,
  type Scope,
  setEnabledModules,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  getSkill,
  SKILL_NAMES,
  verifySkillSafety,
} from "../../packages/skills/index.js";
import {
  assertM3v2Namespaces,
  BASE_LOCALE_NAMESPACES,
  loadWebLocaleBundle,
  loadWebLocaleNamespaces,
  M3V2_LOCALE_NAMESPACES,
} from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";
import { verifyRoundTrip } from "./upgrade.js";
import { checkWave } from "./wave.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const ORIGIN = "http://localhost:3563";
const PASSWORD = "ReleaseAccept-Password-2026!";

interface SignedUpSession {
  readonly userId: Id;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

function extractCookieHeader(
  setCookies: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookies)
    ? setCookies
    : setCookies
      ? [setCookies]
      : [];
  const pairs: string[] = [];
  for (const raw of list) {
    const first = raw.split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

function mergeCookieHeaders(existing: string, incoming: string): string {
  const map = new Map<string, string>();
  for (const src of [existing, incoming]) {
    for (const part of src.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function signUpUser(
  app: Awaited<ReturnType<typeof buildServer>>,
  name: string,
  email: string,
): Promise<SignedUpSession> {
  const signUp = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
    },
    payload: { name, email, password: PASSWORD },
  });
  expect(signUp.statusCode, `signUp failed: ${signUp.body}`).toBe(200);
  let cookieHeader = extractCookieHeader(signUp.headers["set-cookie"]);
  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { cookie: cookieHeader },
  });
  expect(csrfRes.statusCode).toBe(200);
  cookieHeader = mergeCookieHeaders(
    cookieHeader,
    extractCookieHeader(csrfRes.headers["set-cookie"]),
  );
  const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
  const meRes = await app.inject({
    method: "GET",
    url: "/api/me",
    headers: { cookie: cookieHeader },
  });
  expect(meRes.statusCode).toBe(200);
  const userId = (meRes.json() as { userId: Id }).userId;
  return { userId, cookieHeader, csrfToken };
}

function sessionHeaders(
  user: SignedUpSession,
  workspaceId?: Id,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    origin: ORIGIN,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    ...(workspaceId ? { "x-workspace-id": workspaceId } : {}),
    ...extra,
  };
}

function flattenStrings(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenStrings(v as Record<string, unknown>, full)) {
        out.set(ck, cv);
      }
    } else if (typeof v === "string") {
      out.set(full, v);
    } else {
      throw new Error(`Unexpected non-string locale entry at "${full}"`);
    }
  }
  return out;
}

function extractInterpolationTokens(str: string): string[] {
  return [...new Set(str.match(/\{\{[^}]+\}\}/g) ?? [])].sort();
}

function minimalPdfBytes(marker: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n% ${marker}\n%%EOF\n`,
    "utf8",
  );
}

/**
 * Full Tresorium M3v2 Release Acceptance Gate (`M3v2-63`).
 * Verifies Waves A–E (`checkWave('E')`), 2-container Compose architecture,
 * initial JS shell gzip budget (<= 250 KiB), 0 external/Control-Plane calls,
 * 24 EN/PL locale namespaces & 4 menu groups, OpenAPI contract parity,
 * §18.3/§18.4 multi-actor security & resilience scenarios (2 adults, viewer,
 * closed child-login gate, pl-business, logout, mid-work role revocation,
 * job retry/idempotency, server restart on same DB, connection drop handling,
 * export after module disable + verifyRoundTrip), 21 readonly AI tools &
 * 14 skills, CI workflow gates, mobile E2E acceptance suite, and acceptance docs.
 */
export async function verifyRelease(): Promise<void> {
  let controlPlaneCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    if (
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "::1"
    ) {
      controlPlaneCalls += 1;
      throw new Error(
        `External / Control-Plane HTTP call blocked during M3v2 release verification: ${rawUrl}`,
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  let db: TestDatabase | null = null;
  let tmpRoot: string | null = null;

  try {
    // 1. Run full Wave E acceptance harness (`001..028 -> 060`, Waves A–E, RLS, epoch revocation, double round-trip)
    await checkWave("E");

    // 2. Verify two-container Compose topology (app + postgres ONLY, zero Redis/cloud)
    const composeRaw = fs.readFileSync(
      path.join(REPO_ROOT, "compose.yaml"),
      "utf8",
    );
    const composeDoc = parseYaml(composeRaw) as {
      services?: Record<string, { ports?: unknown[] }>;
    };
    const services = Object.keys(composeDoc.services ?? {});
    expect(services.sort()).toEqual(["app", "postgres"]);
    expect(composeDoc.services?.postgres?.ports ?? []).toEqual([]);

    // 3. Verify initial JS shell gzip budget (<= 250 * 1024 = 256,000 B) via real CLI --json execution
    const shellJsonRaw = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "tests/m3v2/shell.mjs"),
        "--json",
        path.join(REPO_ROOT, "apps/web/dist"),
      ],
      { encoding: "utf8" },
    );
    const shellReport = JSON.parse(shellJsonRaw) as {
      readonly totalRawBytes: number;
      readonly totalGzipBytes: number;
      readonly limitBytes: number;
      readonly withinBudget: boolean;
    };
    const shellGzipBytes = shellReport.totalGzipBytes;
    expect(shellReport.limitBytes).toBe(250 * 1024);
    expect(shellGzipBytes).toBeLessThanOrEqual(250 * 1024);
    expect(shellReport.withinBudget).toBe(true);

    // 4. Verify all 24 locale namespaces x EN/PL (zero empty, duplicate, or untranslated keys) + 4 menu groups
    assertM3v2Namespaces();
    const expectedAllNamespaces = [
      ...BASE_LOCALE_NAMESPACES,
      ...M3V2_LOCALE_NAMESPACES,
    ];
    expect(expectedAllNamespaces).toHaveLength(24);

    const enByNs = loadWebLocaleNamespaces("en");
    const plByNs = loadWebLocaleNamespaces("pl");
    expect(Object.keys(enByNs)).toHaveLength(24);
    expect(Object.keys(plByNs)).toHaveLength(24);

    for (const ns of expectedAllNamespaces) {
      const enMap = flattenStrings(enByNs[ns]);
      const plMap = flattenStrings(plByNs[ns]);
      const enKeys = [...enMap.keys()].sort();
      const plKeys = [...plMap.keys()].sort();
      expect(plKeys, `EN/PL key mismatch in namespace "${ns}"`).toEqual(enKeys);
      for (const [key, enVal] of enMap.entries()) {
        const plVal = plMap.get(key)!;
        expect(
          enVal.trim().length,
          `Empty EN translation at ${ns}:${key}`,
        ).toBeGreaterThan(0);
        expect(
          plVal.trim().length,
          `Empty PL translation at ${ns}:${key}`,
        ).toBeGreaterThan(0);
        expect(
          enVal,
          `Untranslated placeholder in EN ${ns}:${key}`,
        ).not.toMatch(/\b(?:TODO|FIXME|TBD)\b/);
        expect(
          plVal,
          `Untranslated placeholder in PL ${ns}:${key}`,
        ).not.toMatch(/\b(?:TODO|FIXME|TBD)\b/);
        expect(
          extractInterpolationTokens(plVal),
          `Interpolation mismatch in ${ns}:${key}`,
        ).toEqual(extractInterpolationTokens(enVal));
      }
    }

    const enBundle = loadWebLocaleBundle("en") as {
      nav: { groups: Record<string, string> };
    };
    const plBundle = loadWebLocaleBundle("pl") as {
      nav: { groups: Record<string, string> };
    };
    expect(Object.keys(enBundle.nav.groups).sort()).toEqual([
      "daily",
      "planning",
      "system",
      "wealth",
    ]);
    expect(Object.keys(plBundle.nav.groups).sort()).toEqual([
      "daily",
      "planning",
      "system",
      "wealth",
    ]);
    const navConfigSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/lib/navConfig.ts"),
      "utf8",
    );
    const groupLiterals = [
      ...new Set(
        [...navConfigSrc.matchAll(/group:\s*"([a-z]+)"/g)].map((m) => m[1]!),
      ),
    ].sort();
    expect(groupLiterals).toEqual([
      "daily",
      "more",
      "planning",
      "primary",
      "system",
      "wealth",
    ]);

    // 5. Verify OpenAPI zero-drift contract parity
    const committedOpenApi = fs.readFileSync(
      path.join(REPO_ROOT, "packages/contracts/openapi.json"),
      "utf8",
    );
    expect(committedOpenApi).toBe(serializeOpenApiDocument());

    // 6. Verify 21 readonly AI tools & 14 Open Skills integrity
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    expect(SKILL_NAMES).toHaveLength(14);
    const readonlyToolSet = new Set<string>(READONLY_AI_TOOL_NAMES);
    const waveEReadonlySkills = new Set<string>([
      "vehicle-tco",
      "rental-performance",
      "contribution-rebalance",
      "financial-independence",
      "pl-oki-year-end",
      "contract-deadlines",
      "accountant-checklist",
    ]);
    for (const skillName of SKILL_NAMES) {
      const def = getSkill(skillName);
      expect(def, `Skill "${skillName}" missing`).not.toBeNull();
      expect(def!.rawMarkdown.trim().length).toBeGreaterThan(50);
      expect(def!.allowedTools.length).toBeGreaterThan(0);
      expect(verifySkillSafety(def!.rawMarkdown).safe).toBe(true);
      if (waveEReadonlySkills.has(skillName)) {
        expect(def!.readOnly).toBe(true);
        for (const toolName of def!.allowedTools) {
          expect(
            readonlyToolSet.has(toolName) || isReadonlySkillToolName(toolName),
            `Wave E skill "${skillName}" references non-readonly tool "${toolName}"`,
          ).toBe(true);
        }
      }
    }

    // 7. Live §18.3 / §18.4 multi-actor resilience & security scenarios (2 adults, viewer, business, zero external services)
    db = await createTestDatabase();
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "tresorium-m63-"));
    const dbUrl = await db.createFreshDatabase();
    const mig = await migrate({ connectionString: dbUrl });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());

    const adminPool = db.createPool(dbUrl);
    const appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    const authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    const bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    const auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    const workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"], dbUrl),
    );

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
    const srcStorage = createDiskStorageBackend(path.join(tmpRoot, "src-docs"));
    const tgtStorage = createDiskStorageBackend(path.join(tmpRoot, "tgt-docs"));
    const bufferDir = path.join(tmpRoot, "buf");

    const makeServer = (poolOverride = appPool) =>
      buildServer({
        logger: false,
        pool: poolOverride,
        verifyMigrations: false,
        rateLimit: false,
        keyring,
        documentStorage: srcStorage,
        documentBufferDir: bufferDir,
        authOptions: {
          baseURL: ORIGIN,
          trustedOrigins: [ORIGIN],
          rpID: "localhost",
          rpName: "Tresorium",
          authPool,
          bootstrapDb: bootstrapPool,
          auditDb: auditPool,
          keyring,
          freshAgeSeconds: 300,
          rateLimitEnabled: false,
        },
      });

    let app1 = await makeServer();
    try {
      // /health/ready returns 200 ready
      const ready1 = await app1.inject({ method: "GET", url: "/health/ready" });
      expect(ready1.statusCode).toBe(200);
      expect(ready1.json()).toMatchObject({ status: "ready", database: "ok" });

      const owner = await signUpUser(app1, "Release Owner", "rel-owner@tresorium.test");
      const partner = await signUpUser(app1, "Release Partner", "rel-partner@tresorium.test");
      const viewer = await signUpUser(app1, "Release Viewer", "rel-viewer@tresorium.test");
      await adminPool.query(
        `UPDATE auth."user" SET "emailVerified" = true WHERE id = ANY($1::uuid[])`,
        [[owner.userId, partner.userId, viewer.userId]],
      );

      const hh = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "M63 Release Household",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const hhTgt = await createHouseholdWorkspace(
        owner.userId,
        {
          name: "M63 Release Household Target",
          baseCurrency: "PLN",
          country: "PL",
          timezone: "Europe/Warsaw",
        },
        { bootstrapDb: bootstrapPool, auditDb: auditPool },
      );
      const wsId = hh.workspace.id;
      const ownerCtx: Ctx = { workspace_id: wsId, user_id: owner.userId, role: "owner" };
      const ownerTgtCtx: Ctx = { workspace_id: hhTgt.workspace.id, user_id: owner.userId, role: "owner" };
      const partnerCtx: Ctx = { workspace_id: wsId, user_id: partner.userId, role: "member" };

      // Enable modules needed for household + Wave E checks
      await withScope(
        ownerCtx,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "country_packs",
            "receipts_invoices",
            "projects",
            "contracts",
            "emergency_vault",
            "family_allowances",
          ]),
        { pool: appPool },
      );

      // Invite Partner (member) and Viewer (viewer)
      const pInvToken = await invite(ownerCtx, "rel-partner@tresorium.test", "member", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(partner.userId, pInvToken, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });
      const vInvToken = await invite(ownerCtx, "rel-viewer@tresorium.test", "viewer", {
        pool: appPool,
        auditDb: auditPool,
      });
      await acceptInvite(viewer.userId, vInvToken, {
        bootstrapDb: bootstrapPool,
        authPool,
        auditDb: auditPool,
      });

      // Child-login gate CLOSED at API & DB
      const badChildInvite = await app1.inject({
        method: "POST",
        url: "/api/v1/household/invites",
        headers: sessionHeaders(owner, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-child-inv-${crypto.randomUUID()}`,
        }),
        payload: { email: "kid@tresorium.test", role: "child" },
      });
      expect([400, 422]).toContain(badChildInvite.statusCode);
      await expect(
        adminPool.query(
          `INSERT INTO public.memberships (workspace_id, user_id, role, status)
           VALUES ($1::uuid, $2::uuid, 'child', 'active')`,
          [wsId, crypto.randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Seed shared & private accounts, private Emergency Vault item, guardian-only allowance, and a project + document
      const sharedAccRes = await app1.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(owner, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-sacc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "M63 Shared Checking",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "500000",
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(sharedAccRes.statusCode).toBe(201);

      const privAccRes = await app1.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(owner, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-pacc-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "M63 Owner Secret Private",
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "250000",
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(privAccRes.statusCode).toBe(201);

      const projRes = await app1.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: sessionHeaders(owner, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-proj-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "M63 Disabled Module Survivor Project",
          visibility: "shared",
          currency: "PLN",
          budgetMinor: "200000",
          startsOn: "2026-01-01",
          endsOn: "2026-12-31",
        },
      });
      expect(projRes.statusCode).toBe(201);

      const allowRes = await app1.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: sessionHeaders(owner, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-allow-${crypto.randomUUID()}`,
        }),
        payload: {
          alias: "M63 Child Zosia",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "10000",
          nextOn: "2026-05-01",
          jars: [
            { name: "Spend", bps: 6000 },
            { name: "Save", bps: 3000 },
            { name: "Share", bps: 1000 },
          ],
        },
      });
      expect(allowRes.statusCode, `allowRes: ${allowRes.body}`).toBe(201);

      await withScope(
        ownerCtx,
        async (tx) => {
          const privScopeRes = await tx.client.query<{ id: Id }>(
            `SELECT id FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'private' AND owner_user_id = $1::uuid`,
            [owner.userId],
          );
          const privScope: Scope = {
            workspace_id: wsId,
            scope_id: privScopeRes.rows[0]!.id,
            owner_user_id: owner.userId,
            visibility: "private",
          };
          await saveVaultItem(
            tx,
            privScope,
            {
              section: "banks",
              label: "M63 Private Emergency Record",
              contact: "Notary Warsaw",
              instruction: "Bring estate binder to branch",
              last4: "0042",
              location: null,
              publicAddress: null,
            },
            { keyring },
          );
          await putDocument(
            tx,
            privScope,
            Readable.from([minimalPdfBytes("M63OwnerReceipt")]),
            {
              storage: srcStorage,
              keyring,
              docType: "receipt",
              originalFilename: "m63-receipt.pdf",
              vendorName: "M63 Vendor",
              capturedOn: "2026-02-10",
              currency: "PLN",
              totalMinor: 4999n,
            },
          );
        },
        { pool: appPool },
      );

      // Viewer read-only + privacy checks
      const viewerAccs = await app1.inject({
        method: "GET",
        url: "/api/v1/accounts?view=all",
        headers: sessionHeaders(viewer, wsId),
      });
      expect(viewerAccs.statusCode).toBe(200);
      expect(viewerAccs.body).toContain("M63 Shared Checking");
      expect(viewerAccs.body).not.toContain("M63 Owner Secret Private");

      const viewerWrite = await app1.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: sessionHeaders(viewer, wsId, {
          "content-type": "application/json",
          "idempotency-key": `m63-vwrite-${crypto.randomUUID()}`,
        }),
        payload: {
          name: "Viewer Forbidden",
          kind: "checking",
          currency: "PLN",
          visibility: "shared",
          openingBalanceMinor: "0",
          openingBalanceOn: "2026-01-01",
          openingState: "known",
        },
      });
      expect(viewerWrite.statusCode).toBe(403);

      const viewerAllow = await app1.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: sessionHeaders(viewer, wsId),
      });
      expect([200, 403]).toContain(viewerAllow.statusCode);
      expect(viewerAllow.body).not.toContain("M63 Child Zosia");

      const viewerVault = await app1.inject({
        method: "GET",
        url: "/api/v1/emergency/items",
        headers: sessionHeaders(viewer, wsId),
      });
      expect([200, 403]).toContain(viewerVault.statusCode);
      expect(viewerVault.body).not.toContain("M63 Private Emergency Record");

      // Logout invalidates Viewer's session immediately
      const signOutRes = await app1.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers: sessionHeaders(viewer, wsId, {
          "content-type": "application/json",
        }),
        payload: {},
      });
      expect(signOutRes.statusCode).toBe(200);
      const afterLogoutMe = await app1.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: viewer.cookieHeader },
      });
      expect(afterLogoutMe.statusCode).toBe(401);

      // Mid-work role revocation / epoch bump for Partner
      const preEpochRes = await adminPool.query<{ epoch: string }>(
        `SELECT epoch::text AS epoch FROM public.memberships
         WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
        [wsId, partner.userId],
      );
      const staleEpoch = BigInt(preEpochRes.rows[0]!.epoch);

      const jobKind = `m63.retry_probe.${crypto.randomBytes(4).toString("hex")}`;
      let attemptsSeen = 0;
      const unregisterProbeHandler = registerJobHandler(jobKind, {
        moduleKey: null,
        commit: async () => {
          attemptsSeen += 1;
          if (attemptsSeen === 1) {
            throw new Error("Simulated transient network hiccup");
          }
        },
      });

      try {
        const sharedScopeRes = await adminPool.query<{ id: Id }>(
          `SELECT id FROM public.scopes
           WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
          [wsId],
        );
        const sharedScopeForJobs: Scope = {
          workspace_id: wsId,
          scope_id: sharedScopeRes.rows[0]!.id,
          owner_user_id: owner.userId,
          visibility: "shared",
        };
        const retryJob = await withScope(
          ownerCtx,
          (tx) =>
            enqueueJob(
              jobKind,
              wsId,
              `m63-retry-${crypto.randomUUID()}`,
              {
                tx,
                scope: sharedScopeForJobs,
              },
            ),
          { pool: appPool },
        );

        // Attempt 1 fails -> schedules retry cleanly; Attempt 2 succeeds -> completed
        const run1 = await runJobWithResult(retryJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        });
        expect(run1.outcome).toBe("retry_scheduled");
        await adminPool.query(
          `UPDATE public.job_outbox SET available_at = now() - interval '1 second' WHERE id = $1::uuid`,
          [retryJob.id],
        );
        const run2 = await runJobWithResult(retryJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        });
        expect(run2.outcome).toBe("completed");
        expect(attemptsSeen).toBe(2);

        // Enqueue a job for Partner, then revoke Partner mid-flight -> cancelled!
        const partnerJob = await withScope(
          partnerCtx,
          (tx) =>
            enqueueJob(
              jobKind,
              wsId,
              `m63-partner-revoked-${crypto.randomUUID()}`,
              {
                tx,
                scope: sharedScopeForJobs,
              },
            ),
          { pool: appPool },
        );

        await changeRole(ownerCtx, partner.userId, null, {
          bootstrapDb: bootstrapPool,
          authPool,
          auditDb: auditPool,
        });

        await expect(
          withScope(
            partnerCtx,
            async (tx) => {
              await tx.client.query("SELECT 1");
            },
            { pool: appPool, expectedEpoch: staleEpoch },
          ),
        ).rejects.toBeInstanceOf(ForbiddenError);

        const partnerJobRes = await runJobWithResult(partnerJob.id, {
          pool: workerPool,
          bootstrapDb: bootstrapPool,
        });
        expect(partnerJobRes.outcome).toBe("cancelled");
      } finally {
        unregisterProbeHandler();
      }

      const partnerAfterRevoke = await app1.inject({
        method: "GET",
        url: "/api/v1/accounts",
        headers: sessionHeaders(partner, wsId),
      });
      expect(partnerAfterRevoke.statusCode).toBe(403);

      // Disable projects & family_allowances -> API returns 403, yet export + verifyRoundTrip preserves ALL records!
      await withScope(
        ownerCtx,
        (tx) =>
          setEnabledModules(tx, [
            "household",
            "country_packs",
            "receipts_invoices",
            "emergency_vault",
          ]),
        { pool: appPool },
      );
      const disabledProjectsRes = await app1.inject({
        method: "GET",
        url: "/api/v1/projects",
        headers: sessionHeaders(owner, wsId),
      });
      expect(disabledProjectsRes.statusCode).toBe(403);

      // Server restart on the EXACT same DB -> /health/ready 200, session & data intact!
      await app1.close();
      app1 = await makeServer();
      const ready2 = await app1.inject({ method: "GET", url: "/health/ready" });
      expect(ready2.statusCode).toBe(200);
      expect(ready2.json()).toMatchObject({ status: "ready", database: "ok" });
      const ownerAccsAfterRestart = await app1.inject({
        method: "GET",
        url: "/api/v1/accounts?view=all",
        headers: sessionHeaders(owner, wsId),
      });
      expect(ownerAccsAfterRestart.statusCode).toBe(200);
      expect(ownerAccsAfterRestart.body).toContain("M63 Shared Checking");

      // Full verifyRoundTrip preserves disabled modules & their underlying records (and excludes Emergency Vault)
      const hhRt = await verifyRoundTrip(
        ownerCtx,
        ownerTgtCtx,
        { from: "2026-01-01", to: "2026-03-01" },
        {
          pool: appPool,
          adminPool,
          keyring,
          sourceStorage: srcStorage,
          targetStorage: tgtStorage,
          expectNonEmptyWealthDays: false,
          expectedForbiddenSubstrings: [
            "M63 Private Emergency Record",
            "Bring estate binder to branch",
          ],
        },
      );
      expect(hhRt.manifest.wealth?.extensions?.m3v2?.version).toBe(1);

      // Business workspace (pl-business) round-trip + isolation
      const bizSrc = await createBusinessWorkspaceDetailed(
        owner.userId,
        "M63 Release Studio JDG",
        "PL",
        "5260250995",
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring,
          auditDb: auditPool,
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      );
      const bizTgt = await createBusinessWorkspaceDetailed(
        owner.userId,
        "M63 Release Studio Target",
        "PL",
        "5260250995",
        {
          bootstrapDb: bootstrapPool,
          scopePool: appPool,
          keyring,
          auditDb: auditPool,
          baseCurrency: "PLN",
          timezone: "Europe/Warsaw",
        },
      );
      const bizSrcCtx: Ctx = { workspace_id: bizSrc.workspace.id, user_id: owner.userId, role: "owner" };
      const bizTgtCtx: Ctx = { workspace_id: bizTgt.workspace.id, user_id: owner.userId, role: "owner" };
      await withScope(
        bizSrcCtx,
        (tx) => setEnabledModules(tx, ["business", "receipts_invoices"]),
        { pool: appPool },
      );
      const bizResPut = await app1.inject({
        method: "PUT",
        url: "/api/v1/business/reserves/2026-03",
        headers: sessionHeaders(owner, bizSrc.workspace.id, {
          "content-type": "application/json",
          "idempotency-key": `m63-bres-${crypto.randomUUID()}`,
        }),
        payload: {
          mode: "manual",
          currency: "PLN",
          reserves: [
            { kind: "vat", amountMinor: "115000", dueOn: "2026-04-25" },
            { kind: "zus", amountMinor: "160000", dueOn: "2026-04-20" },
          ],
        },
      });
      expect(bizResPut.statusCode).toBe(200);

      await verifyRoundTrip(
        bizSrcCtx,
        bizTgtCtx,
        { from: "2026-03-01", to: "2026-03-31" },
        {
          pool: appPool,
          adminPool,
          keyring,
          sourceStorage: srcStorage,
          targetStorage: tgtStorage,
          expectNonEmptyWealthDays: false,
          expectedForbiddenSubstrings: [
            "M63 Owner Secret Private",
            "M63 Child Zosia",
            "M63 Private Emergency Record",
          ],
        },
      );

      // Connection-drop resilience: simulated DB disconnect returns clean 500/503 without leaking secrets/stack
      const failingPool = {
        connect: async () => {
          throw new Error("ECONNRESET: connection terminated unexpectedly");
        },
        query: async () => {
          throw new Error("ECONNRESET: connection terminated unexpectedly");
        },
        end: async () => undefined,
      } as unknown as typeof appPool;
      const dropServer = await makeServer(failingPool);
      try {
        const dropReady = await dropServer.inject({
          method: "GET",
          url: "/health/ready",
        });
        expect([500, 503]).toContain(dropReady.statusCode);
        expect(dropReady.body).not.toMatch(/password|kek|secret|stack/i);
      } finally {
        await dropServer.close();
      }
    } finally {
      await app1.close();
    }

    // 8. Verify CI workflow, mobile E2E acceptance spec, and Wave E acceptance report
    const verifyWorkflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/verify.yml"),
      "utf8",
    );
    expect(verifyWorkflow).toContain("node tests/m3v2/shell.mjs");
    expect(verifyWorkflow).toMatch(/m3v2-acceptance\.spec\.ts|playwright test/);

    const e2eAcceptancePath = path.join(
      REPO_ROOT,
      "tests/e2e/m3v2-acceptance.spec.ts",
    );
    expect(
      fs.existsSync(e2eAcceptancePath),
      "tests/e2e/m3v2-acceptance.spec.ts must exist",
    ).toBe(true);
    const e2eAcceptanceSrc = fs.readFileSync(e2eAcceptancePath, "utf8");
    expect(e2eAcceptanceSrc).toContain("390");
    expect(e2eAcceptanceSrc).toContain("indexedDB");
    expect(e2eAcceptanceSrc).toContain("caches");
    expect(e2eAcceptanceSrc).toContain("localStorage");

    const acceptanceDoc = fs.readFileSync(
      path.join(REPO_ROOT, "docs/m3v2-acceptance.md"),
      "utf8",
    );
    expect(acceptanceDoc).toContain("## Wave E");
    expect(acceptanceDoc).not.toMatch(/\|\s*\*\*Wave D\*\*[^\n]*Pending/i);
    expect(acceptanceDoc).toContain("0.1.0");
    expect(acceptanceDoc).toContain("213,030 B");
    expect(acceptanceDoc).toContain("file-only");
    expect(acceptanceDoc).toMatch(/OKI/i);
    expect(acceptanceDoc).toMatch(/partial-year|niepełnego roku/i);
    expect(acceptanceDoc).toMatch(/child.*closed|child-login gate/i);
    expect(acceptanceDoc).toContain("pt-BR");
    expect(acceptanceDoc).toContain("CEE");
    expect(acceptanceDoc).toMatch(/12[\s-]+(?:new\s+|additional\s+)?language|12[\s-]+(?:nowych\s+|dodatkowych\s+)?język/i);

    // 9. Zero external / Control-Plane HTTP calls across the entire release verification!
    expect(controlPlaneCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
    if (db) await db.cleanup().catch(() => undefined);
    if (tmpRoot) await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("M3v2-63 · Final Tresorium M3v2 Release Acceptance Gate", () => {
  beforeAll(() => {
    // Release acceptance runs strictly offline against ephemeral PG 18.7
  });

  afterAll(() => {
    // Cleanup handled inside verifyRelease()
  });

  it("passes full verifyRelease() release gate across Waves A-E, Compose, shell budget, 24 EN/PL locales, OpenAPI, resilience, CI & docs", async () => {
    await verifyRelease();
  }, 300_000);
});
