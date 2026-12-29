import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportAll } from "../../apps/api/src/export.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import { isRole, ROLES } from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import {
  allowedChildFields,
  CHILD_SURFACES,
  type ChildSurface,
} from "../rls/child.test.js";

const ORIGIN = "http://localhost:3494";
const RP_ID = "localhost";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

describe("M3v2-54 · Separate child role RLS & privacy gate (CLOSED in M3v2)", () => {
  let db: TestDatabase;
  let dbUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    dbUrl = await db.createFreshDatabase();
    const { appliedVersions } = await migrate({ connectionString: dbUrl });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(dbUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], dbUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], dbUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], dbUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], dbUrl),
    );
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  async function signUp(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const password = `ChildGatePass!${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signupRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: { email, password, name: label },
    });
    expect(signupRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signupRes.headers));
    const userId = (signupRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{
      id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const sharedScope = scopesRes.rows.find((r) => r.visibility === "shared")!;
    const privateScope = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === userId,
    )!;

    return {
      userId,
      workspaceId,
      email,
      password,
      jar,
      csrfToken,
      sharedScope,
      privateScope,
    };
  }

  it("keeps isRole('child') === false in M3v2, documents the closed gate, and defines minimal test-only ChildSurface allowlists", async () => {
    expect(ROLES).toEqual(["owner", "member", "viewer"]);
    expect(isRole("child")).toBe(false);
    expect(isRole("CHILD")).toBe(false);
    expect(isRole("minor")).toBe(false);
    expect(isRole("owner")).toBe(true);
    expect(isRole("member")).toBe(true);
    expect(isRole("viewer")).toBe(true);

    // Test-only future contract covers all 5 minimal surfaces without exposing parent/sibling/PII/AI/PAT fields
    expect(CHILD_SURFACES).toEqual([
      "balance",
      "jars",
      "goals",
      "history",
      "propose",
    ]);
    const forbiddenFieldKeywords = [
      "password",
      "email",
      "token",
      "pat",
      "iban",
      "tax",
      "policy",
      "document",
      "parent",
      "sibling",
      "transaction_id",
      "split_id",
      "ai",
      "mcp",
      "guardian_user_id",
    ];
    for (const surface of CHILD_SURFACES as readonly ChildSurface[]) {
      const fields = allowedChildFields(surface);
      expect(fields.length, `${surface} allowlist non-empty`).toBeGreaterThan(0);
      for (const field of fields) {
        const lower = field.toLowerCase();
        for (const forbidden of forbiddenFieldKeywords) {
          expect(
            lower.includes(forbidden),
            `${surface}.${field} must not include '${forbidden}'`,
          ).toBe(false);
        }
      }
    }

    // Verify docs/child-access-gate.md exists and marks gate CLOSED in M3v2 with full §14.3 matrix
    const gateDoc = await fs.readFile(
      path.resolve("docs/child-access-gate.md"),
      "utf8",
    );
    expect(gateDoc).toMatch(/CLOSED/i);
    expect(gateDoc).toContain("M3v2");
    expect(gateDoc).toContain("§14.3");
    expect(gateDoc).toMatch(/Managed Cloud/i);
    expect(gateDoc).toMatch(/deny-by-default/i);
    expect(gateDoc).toMatch(/PAT/i);
    expect(gateDoc).toMatch(/MCP/i);
  });

  it("rejects child invites & role changes with 422, blocks unassigned/revoked sessions with 0 rows/docs/balances/aggregates, and blocks PAT/AI/MCP/sibling/reports/taxes/integrations/full export", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      scopePool: appPool,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: RP_ID,
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
      },
      rateLimit: false,
    });

    try {
      const ownerA = await signUp(app, "child-gate-owner");
      const memberB = await signUp(app, "child-gate-member");
      const revokedUser = await signUp(app, "child-gate-revoked");

      // Create a household workspace for Owner A so invites & member management are active
      const hhWsRes = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: { name: "Child Gate Household", baseCurrency: "PLN" },
      });
      expect(hhWsRes.statusCode).toBe(201);
      const hhWsId = (hhWsRes.json() as { workspace: { id: string } }).workspace
        .id;
      const ownerHhCookie = `${ownerA.jar.header()}; tresorium.workspace_id=${hhWsId}`;

      const hhSharedRes = await adminPool.query<{ id: string }>(
        `SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1`,
        [hhWsId],
      );
      const hhSharedScopeId = hhSharedRes.rows[0]!.id;

      // Add Member B as active member (not assigned to any allowance program)
      // and Revoked User as revoked member
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES
           ($1::uuid, $2::uuid, 'member', 'active'),
           ($1::uuid, $3::uuid, 'member', 'revoked')`,
        [hhWsId, memberB.userId, revokedUser.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private')`,
        [hhWsId, memberB.userId],
      );

      // Enable household + family_allowances + contracts + ai_assistant + broker_sync
      const enableModsRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerHhCookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "child-gate-enable-mods",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [
            "household",
            "family_allowances",
            "contracts",
            "investments_net_worth",
            "country_packs",
            "broker_sync",
            "ai_assistant",
          ],
        },
      });
      expect(enableModsRes.statusCode).toBe(200);

      // 1. Inviting role: "child" -> 422!
      const childInviteRes = await app.inject({
        method: "POST",
        url: "/api/v1/household/invites",
        headers: {
          origin: ORIGIN,
          cookie: ownerHhCookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "child-invite-attempt-1",
          "content-type": "application/json",
        },
        payload: {
          email: "child-not-allowed@example.test",
          role: "child",
        },
      });
      expect(childInviteRes.statusCode).toBe(422);

      // 2. Changing an existing member's role to "child" -> 422!
      const childRoleChangeRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/household/members/${memberB.userId}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerHhCookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "child-role-change-1",
          "content-type": "application/json",
        },
        payload: { role: "child" },
      });
      expect(childRoleChangeRes.statusCode).toBe(422);

      // 3. Seed parent wealth, document, policy, sibling allowance program
      await withScope(
        { workspace_id: hhWsId, user_id: ownerA.userId, role: "owner" },
        async (tx) => {
          await tx.client.query(
            `INSERT INTO public.accounts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, currency, opening_state, opening_balance_minor, opening_balance_on
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Parents Main Account', 'checking', 'PLN', 'known', 5000000, '2026-01-01')`,
            [hhWsId, hhSharedScopeId, ownerA.userId],
          );
          await tx.client.query(
            `INSERT INTO public.contracts (
               workspace_id, scope_id, owner_user_id, visibility,
               name, kind, starts_on, policy_number
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', 'Family Home Insurance', 'home_insurance', '2026-01-01', 'POL-9988')`,
            [hhWsId, hhSharedScopeId, ownerA.userId],
          );
        },
        { pool: appPool },
      );

      const siblingCreateRes = await app.inject({
        method: "POST",
        url: "/api/v1/allowances",
        headers: {
          origin: ORIGIN,
          cookie: ownerHhCookie,
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "child-gate-sibling-prog",
          "content-type": "application/json",
        },
        payload: {
          visibility: "shared",
          alias: "Sibling Staś",
          currency: "PLN",
          cadence: "monthly",
          defaultGrantMinor: "8000",
          nextOn: "2026-04-01",
          jars: [{ name: "Main", bps: 10000 }],
        },
      });
      expect(siblingCreateRes.statusCode).toBe(201);
      const siblingProgramId = (
        siblingCreateRes.json() as { program: { id: string } }
      ).program.id;

      // 4. Positive controls for Owner A (200) + strict 401/403 denial for revoked session
      // across ALL registered §14.3 surfaces: accounts/balances, net-worth, cashflow reports,
      // documents, contracts/policies, taxes (OKI), household members, integrations (brokers),
      // AI assistant/settings, allowances, sibling program, PAT, MCP, and full export!
      const revokedCookie = `${revokedUser.jar.header()}; tresorium.workspace_id=${hhWsId}`;

      const protectedGetEndpoints = [
        "/api/v1/accounts",
        "/api/v1/net-worth/history?from=2026-01-01&to=2026-12-31",
        "/api/v1/reports/cashflow?from=2026-01-01&to=2026-12-31",
        "/api/v1/documents",
        "/api/v1/contracts",
        "/api/v1/oki/2026",
        "/api/v1/household/members",
        "/api/v1/brokers",
        "/api/v1/assistant/skills",
        "/api/v1/ai/settings",
        "/api/v1/allowances",
        `/api/v1/allowances/${siblingProgramId}`,
        "/api/v1/export",
      ];
      for (const url of protectedGetEndpoints) {
        // Positive control: active Owner A succeeds (200) -> proves route is real & registered!
        const ownerControlRes = await app.inject({
          method: "GET",
          url,
          headers: { cookie: ownerHhCookie, "x-workspace-id": hhWsId },
        });
        expect(
          ownerControlRes.statusCode,
          `positive control: Owner A must get 200 on GET ${url} (got ${ownerControlRes.statusCode})`,
        ).toBe(200);

        // Negative check: revoked session is denied with 401/403 (NOT 404!) and leaks 0 content
        const res = await app.inject({
          method: "GET",
          url,
          headers: { cookie: revokedCookie, "x-workspace-id": hhWsId },
        });
        expect(
          [401, 403],
          `revoked user must be denied 401/403 on GET ${url} (got ${res.statusCode})`,
        ).toContain(res.statusCode);
        expect(res.body).not.toContain("Parents Main Account");
        expect(res.body).not.toContain("Family Home Insurance");
        expect(res.body).not.toContain("Sibling Staś");
      }

      // PAT creation rejected for revoked session targeting household workspace
      const patAttempt = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: revokedCookie,
          "x-csrf-token": revokedUser.csrfToken,
          "x-workspace-id": hhWsId,
          "content-type": "application/json",
        },
        payload: {
          name: "Forbidden child/revoked PAT",
          scopes: ["read:finance"],
          password: revokedUser.password,
        },
      });
      expect([401, 403]).toContain(patAttempt.statusCode);

      // MCP endpoint rejected without valid PAT (and rejects session/revoked access)
      const mcpAttempt = await app.inject({
        method: "POST",
        url: "/api/v1/mcp",
        headers: {
          origin: ORIGIN,
          cookie: revokedCookie,
          "x-workspace-id": hhWsId,
          "content-type": "application/json",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect([401, 403]).toContain(mcpAttempt.statusCode);

      // Direct exportAll for revoked membership rejects with 403 and emits 0 bytes!
      let revokedExportBytes = 0;
      await expect(
        (async () => {
          for await (const chunk of exportAll(
            {
              workspace_id: hhWsId,
              user_id: revokedUser.userId,
              role: "member",
            },
            { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
          )) {
            revokedExportBytes += chunk.byteLength;
          }
        })(),
      ).rejects.toThrow();
      expect(revokedExportBytes).toBe(0);

      // 5. Unassigned Member B gets 0 allowance programs, 0 aggregates, and 404 on sibling program
      const unassignedCookie = `${memberB.jar.header()}; tresorium.workspace_id=${hhWsId}`;
      const unassignedListRes = await app.inject({
        method: "GET",
        url: "/api/v1/allowances",
        headers: { cookie: unassignedCookie },
      });
      expect(unassignedListRes.statusCode).toBe(200);
      expect(unassignedListRes.json()).toEqual({
        programs: [],
        summary: {
          programCount: 0,
          totalsByCurrency: [],
          activeScheduleCount: 0,
        },
      });
      const unassignedSiblingRes = await app.inject({
        method: "GET",
        url: `/api/v1/allowances/${siblingProgramId}`,
        headers: { cookie: unassignedCookie },
      });
      expect(unassignedSiblingRes.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  }, 60_000);
});
