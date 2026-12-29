import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  canonicalJsonStringify,
  computePayloadHash,
  getRegisteredV1Routes,
  registerV1Route,
} from "../../apps/api/src/routes.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  API_PREFIX,
  API_VERSION,
  ApiErrorSchema,
  CountryPackDetailResponseSchema,
  CountryPacksResponseSchema,
  EntitlementsResponseSchema,
  ModulesStateResponseSchema,
  PutModulesBodySchema,
  UuidSchema,
  validateOutput,
  z,
} from "../../packages/contracts/src/http.js";
import {
  ALWAYS_AVAILABLE_CAPABILITIES,
  enabled,
  isCapabilityEnabled,
  isWorkerJobEnabled,
  MODULE_CATALOG,
  MODULE_KEYS,
  type ModuleKey,
  parseModuleKeys,
  RELEASED_MODULES,
  resolveModuleSurface,
} from "../../packages/core/src/modules.js";
import {
  type BankParser,
  type CountryPack,
  type Ctx,
  NotConfiguredError,
  NotFoundError,
  SelfHostEntitlementProvider,
  UnconfiguredBankSyncProvider,
  ValidationError,
} from "../../packages/core/src/ports.js";
import {
  getPack,
  hasPack,
  listPacks,
  registerPack,
  resetPacksForTesting,
} from "../../packages/country-packs/src/index.js";
import {
  createScopePool,
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

describe("M1-07 · Ports, Modules, Country Packs, and /api/v1 Data Boundaries", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let appUrl: string;
  let keyring: KekKeyring;

  const ORIGIN = "http://localhost:3458";
  const RP_ID = "localhost";

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toEqual(expect.arrayContaining([1, 2, 3, 4, 5]));

    adminPool = db.createPool(db.connectionString);

    // Create a test RLS-protected domain table to verify real "disable without erasure" persistence
    await adminPool.query(`
      CREATE TABLE public.test_budget_envelopes (
        id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
        scope_id uuid NOT NULL,
        owner_user_id uuid NOT NULL,
        visibility text NOT NULL CHECK (visibility IN ('private', 'shared')),
        name text NOT NULL,
        limit_minor bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        revision bigint NOT NULL DEFAULT 1,
        CONSTRAINT test_budget_envelopes_scope_fk
          FOREIGN KEY (workspace_id, scope_id, owner_user_id, visibility)
          REFERENCES public.scopes (workspace_id, id, owner_user_id, visibility)
          ON DELETE RESTRICT
      );
      SELECT app_rls.apply_domain_table_policies('public.test_budget_envelopes'::regclass);
    `);

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);
    appPool = db.createPool(appUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: {
        1: crypto.randomBytes(32),
      },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    resetPacksForTesting();
    await db?.cleanup();
  }, 60_000);

  beforeEach(() => {
    resetPacksForTesting();
  });

  function buildAuthOptions(overrides: Partial<AuthOptions> = {}): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      ...overrides,
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<{
    userId: string;
    email: string;
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
    sharedScopeId: string;
    ctx: Ctx;
  }> {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M107-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumTest/${label}`,
      },
      payload: {
        name: `User ${label}`,
        email,
        password,
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));

    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: {
        origin: ORIGIN,
        cookie: jar.header(),
      },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopeRes = await adminPool.query<{ id: string }>(
      "SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared'",
      [workspaceId],
    );
    const sharedScopeId = scopeRes.rows[0]!.id;

    return {
      userId,
      email,
      jar,
      csrfToken,
      workspaceId,
      sharedScopeId,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner",
      },
    };
  }

  it("self-host entitlement & unconfigured bank sync ports make zero outbound network calls", async () => {
    const outbound: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        outbound.push(String(input));
        throw new Error(`Unexpected outbound fetch: ${String(input)}`);
      });
    const httpSpy = vi
      .spyOn(http, "request")
      .mockImplementation(((...args: unknown[]) => {
        outbound.push(`http:${String(args[0])}`);
        throw new Error("Unexpected outbound http.request");
      }) as typeof http.request);
    const httpsSpy = vi
      .spyOn(https, "request")
      .mockImplementation(((...args: unknown[]) => {
        outbound.push(`https:${String(args[0])}`);
        throw new Error("Unexpected outbound https.request");
      }) as typeof https.request);

    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "selfhost");

      const entitlementProvider = new SelfHostEntitlementProvider();
      const selfGrant = await entitlementProvider.get(owner.workspaceId);

      expect(selfGrant.revision).toBe(0n);
      expect(selfGrant.expiresAt).toBeNull();
      expect(selfGrant.limits.members).toBeNull();
      expect(selfGrant.limits.connections).toBeNull();
      expect(selfGrant.limits.storageBytes).toBeNull();

      const bankSync = new UnconfiguredBankSyncProvider();
      await expect(
        bankSync.begin(owner.ctx, "mbank", "state-1"),
      ).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
      });
      await expect(
        bankSync.complete(owner.ctx, "code-1", "state-1"),
      ).rejects.toBeInstanceOf(NotConfiguredError);
      await expect(
        bankSync.pull(
          owner.ctx,
          { id: crypto.randomUUID(), provider: "unconfigured" },
          "2026-12-01",
          null,
        ),
      ).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
      });
      await expect(
        bankSync.revoke(owner.ctx, {
          id: crypto.randomUUID(),
          provider: "unconfigured",
        }),
      ).rejects.toMatchObject({
        code: "NOT_CONFIGURED",
      });

      const entRes = await app.inject({
        method: "GET",
        url: "/api/v1/entitlements",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(entRes.statusCode).toBe(200);
      const entParsed = EntitlementsResponseSchema.parse(entRes.json());
      expect(entParsed).toEqual({
        workspaceId: owner.workspaceId,
        revision: "0",
        expiresAt: null,
        limits: {
          members: null,
          connections: null,
          storageBytes: null,
        },
      });

      expect(outbound).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      httpSpy.mockRestore();
      httpsSpy.mockRestore();
      await app.close();
    }
  });

  it("disable without erasure: disabling a module hides nav, widgets, fields, stops worker, keeps export & consent revocation available, and re-enabling preserves exact IDs", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    // Register module-gated budget endpoints and always-available export & consent revocation endpoints
    const CreateBudgetBody = z.strictObject({
      name: z.string().min(1).max(120),
      limitMinor: z.string().regex(/^-?\d+$/),
    });
    const BudgetDto = z.strictObject({
      id: UuidSchema,
      name: z.string().min(1),
      limitMinor: z.string().regex(/^-?\d+$/),
    });
    const BudgetParams = z.strictObject({ id: UuidSchema });
    const CapabilityStatusDto = z.strictObject({
      capability: z.enum(["export", "consent_revocation"]),
      available: z.boolean(),
    });

    registerV1Route(app, {
      method: "POST",
      path: "/test/budgets",
      scope: "write:budgets",
      moduleKey: "budgets",
      bodySchema: CreateBudgetBody,
      responseSchema: BudgetDto,
      handler: async ({ ctx, body, tx }) => {
        const scopeRes = await tx!.client.query<{ id: string }>(
          "SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1",
          [ctx.workspace_id],
        );
        const scopeId = scopeRes.rows[0]!.id;
        const inserted = await tx!.client.query<{
          id: string;
          name: string;
          limit_minor: string;
        }>(
          `INSERT INTO public.test_budget_envelopes
             (workspace_id, scope_id, owner_user_id, visibility, name, limit_minor)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, $5::bigint)
           RETURNING id, name, limit_minor::text`,
          [ctx.workspace_id, scopeId, ctx.user_id, body.name, body.limitMinor],
        );
        const row = inserted.rows[0]!;
        return {
          statusCode: 201,
          body: {
            id: row.id,
            name: row.name,
            limitMinor: row.limit_minor,
          },
        };
      },
    });

    registerV1Route(app, {
      method: "GET",
      path: "/test/budgets/:id",
      scope: "read:budgets",
      moduleKey: "budgets",
      paramsSchema: BudgetParams,
      responseSchema: BudgetDto,
      handler: async ({ params, withScope: runScoped }) => {
        const row = await runScoped(async (tx) => {
          const res = await tx.client.query<{
            id: string;
            name: string;
            limit_minor: string;
          }>(
            `SELECT id, name, limit_minor::text
             FROM public.test_budget_envelopes
             WHERE id = $1::uuid`,
            [params.id],
          );
          return res.rows[0] ?? null;
        });
        if (!row) {
          throw new NotFoundError("Budget envelope not found");
        }
        return {
          statusCode: 200,
          body: {
            id: row.id,
            name: row.name,
            limitMinor: row.limit_minor,
          },
        };
      },
    });

    registerV1Route(app, {
      method: "GET",
      path: "/test/export-check",
      scope: "read:workspace",
      capability: "export",
      responseSchema: CapabilityStatusDto,
      handler: async () => ({
        statusCode: 200,
        body: { capability: "export", available: true },
      }),
    });

    registerV1Route(app, {
      method: "POST",
      path: "/test/consent-revoke-check",
      scope: "write:security",
      capability: "consent_revocation",
      bodySchema: z.strictObject({ consentId: UuidSchema }),
      responseSchema: CapabilityStatusDto,
      handler: async () => ({
        statusCode: 200,
        body: { capability: "consent_revocation", available: true },
      }),
    });

    // Guardrail: never allow gating always-available capabilities behind an optional module
    expect(() =>
      registerV1Route(app, {
        method: "GET",
        path: "/test/illegal-export",
        scope: "read:workspace",
        capability: "export",
        moduleKey: "budgets",
        responseSchema: CapabilityStatusDto,
        handler: async () => ({
          statusCode: 200,
          body: { capability: "export", available: true },
        }),
      }),
    ).toThrow(/always-available/i);

    try {
      const owner = await signUpUser(app, "modules");

      // Catalog invariants: 20 total modules (8 released M1-M3 + 12 default-off M3v2), ai_assistant opt-in/default off, forecasting in subscriptions_cards
      expect(MODULE_KEYS).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
        "ai_assistant",
        "data_health",
        "inbox",
        "projects",
        "personal_loans",
        "contracts",
        "asset_costs",
        "personal_inflation",
        "portfolio_planning",
        "broker_sync",
        "emergency_vault",
        "family_allowances",
        "business",
      ]);
      expect([...RELEASED_MODULES]).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
        "ai_assistant",
        "data_health",
        "inbox",
        "projects",
        "personal_loans",
        "contracts",
        "asset_costs",
        "personal_inflation",
        "portfolio_planning",
        "broker_sync",
        "emergency_vault",
        "family_allowances",
        "business",
      ]);
      expect(MODULE_CATALOG.ai_assistant.defaultEnabled).toBe(false);
      expect(MODULE_CATALOG.ai_assistant.optIn).toBe(true);
      expect(MODULE_CATALOG.subscriptions_cards.nav).toContain("forecasting");
      expect(
        MODULE_CATALOG.subscriptions_cards.workerJobs.some((j) =>
          j.includes("forecast"),
        ),
      ).toBe(true);
      expect(ALWAYS_AVAILABLE_CAPABILITIES).toEqual([
        "export",
        "consent_revocation",
      ]);

      // Initially ai_assistant and budgets are disabled
      const initialFlags = await withScope(
        owner.ctx,
        async (tx) => ({
          budgets: await enabled(tx, "budgets"),
          ai: await enabled(tx, "ai_assistant"),
        }),
        { pool: appPool },
      );
      expect(initialFlags).toEqual({ budgets: false, ai: false });

      // Enable budgets + future-wave goals (leaving ai_assistant off)
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "mod-enable-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: ["budgets", "goals"],
        },
      });
      expect(enableRes.statusCode).toBe(200);
      const enabledState = ModulesStateResponseSchema.parse(enableRes.json());
      expect(enabledState.enabledModules).toEqual(["budgets", "goals"]);
      expect(enabledState.surface.nav).toContain("budgets");
      expect(enabledState.surface.widgets).toContain("budget_progress");
      expect(enabledState.surface.formFields).toContain("budget_category_cap");
      expect(enabledState.surface.activeWorkers).toContain(
        "budgets.evaluate_alerts",
      );
      expect(enabledState.surface.alwaysAvailable).toEqual([
        "export",
        "consent_revocation",
      ]);
      expect(
        isWorkerJobEnabled(
          enabledState.enabledModules,
          "budgets.evaluate_alerts",
        ),
      ).toBe(true);

      // Verify enabled(tx, key) directly inside withScope
      const afterEnableFlags = await withScope(
        owner.ctx,
        async (tx) => ({
          budgets: await enabled(tx, "budgets"),
          goals: await enabled(tx, "goals"),
          ai: await enabled(tx, "ai_assistant"),
        }),
        { pool: appPool },
      );
      expect(afterEnableFlags).toEqual({
        budgets: true,
        goals: true,
        ai: false,
      });

      // Persist a real budget envelope while budgets is enabled
      const createBudgetRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/budgets",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "budget-create-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Groceries",
          limitMinor: "250000",
        },
      });
      expect(createBudgetRes.statusCode).toBe(201);
      const createdBudget = BudgetDto.parse(createBudgetRes.json());
      const budgetId = createdBudget.id;

      // Disable ALL optional modules (including budgets) without erasing any data
      const disableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "mod-disable-all-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: [],
        },
      });
      expect(disableRes.statusCode).toBe(200);
      const disabledState = ModulesStateResponseSchema.parse(disableRes.json());
      expect(disabledState.enabledModules).toEqual([]);
      expect(disabledState.surface.nav).not.toContain("budgets");
      expect(disabledState.surface.widgets).not.toContain("budget_progress");
      expect(disabledState.surface.formFields).not.toContain(
        "budget_category_cap",
      );
      expect(disabledState.surface.activeWorkers).not.toContain(
        "budgets.evaluate_alerts",
      );
      expect(disabledState.surface.alwaysAvailable).toEqual([
        "export",
        "consent_revocation",
      ]);
      expect(
        isWorkerJobEnabled(
          disabledState.enabledModules,
          "budgets.evaluate_alerts",
        ),
      ).toBe(false);
      expect(isCapabilityEnabled([], "export")).toBe(true);
      expect(isCapabilityEnabled([], "consent_revocation")).toBe(true);

      const isBudgetEnabledNow = await withScope(
        owner.ctx,
        (tx) => enabled(tx, "budgets"),
        { pool: appPool },
      );
      expect(isBudgetEnabledNow).toBe(false);

      // Budgets route is blocked (403 MODULE_DISABLED) while disabled (including write replay)
      const blockedBudgetRes = await app.inject({
        method: "GET",
        url: `/api/v1/test/budgets/${budgetId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(blockedBudgetRes.statusCode).toBe(403);
      const blockedErr = ApiErrorSchema.parse(blockedBudgetRes.json());
      expect(blockedErr.code).toBe("MODULE_DISABLED");

      const blockedReplayRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/budgets",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "budget-create-1",
          "content-type": "application/json",
        },
        payload: {
          name: "Groceries",
          limitMinor: "250000",
        },
      });
      expect(blockedReplayRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(blockedReplayRes.json()).code).toBe(
        "MODULE_DISABLED",
      );

      // Forecasting belongs to subscriptions_cards: enabling exposes forecasting nav/widget/worker
      const subEnableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "mod-subs-forecast-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["subscriptions_cards"] },
      });
      expect(subEnableRes.statusCode).toBe(200);
      const subState = ModulesStateResponseSchema.parse(subEnableRes.json());
      expect(subState.surface.nav).toContain("forecasting");
      expect(subState.surface.widgets).toContain("cashflow_forecast");
      expect(subState.surface.activeWorkers).toContain(
        "forecasting.compute_cashflow",
      );
      expect(
        isWorkerJobEnabled(
          subState.enabledModules,
          "forecasting.compute_cashflow",
        ),
      ).toBe(true);

      // Reset enabledModules back to [] BEFORE checking always-available export & consent revocation
      const resetEmptyRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "mod-disable-all-2",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      expect(resetEmptyRes.statusCode).toBe(200);
      expect(
        ModulesStateResponseSchema.parse(resetEmptyRes.json()).enabledModules,
      ).toEqual([]);

      // Export & consent revocation remain available even with ALL optional modules disabled
      const exportRes = await app.inject({
        method: "GET",
        url: "/api/v1/test/export-check",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(exportRes.json()).toEqual({
        capability: "export",
        available: true,
      });

      const revokeRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/consent-revoke-check",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "consent-revoke-1",
          "content-type": "application/json",
        },
        payload: { consentId: crypto.randomUUID() },
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(revokeRes.json()).toEqual({
        capability: "consent_revocation",
        available: true,
      });

      // Re-enable budgets + future-wave investments_net_worth -> exact budgetId is preserved!
      const reEnableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "mod-reenable-1",
          "content-type": "application/json",
        },
        payload: {
          enabledModules: ["budgets", "investments_net_worth"],
        },
      });
      expect(reEnableRes.statusCode).toBe(200);
      const reEnabledState = ModulesStateResponseSchema.parse(
        reEnableRes.json(),
      );
      expect(reEnabledState.enabledModules).toEqual([
        "budgets",
        "investments_net_worth",
      ]);

      const restoredBudgetRes = await app.inject({
        method: "GET",
        url: `/api/v1/test/budgets/${budgetId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(restoredBudgetRes.statusCode).toBe(200);
      expect(BudgetDto.parse(restoredBudgetRes.json())).toEqual({
        id: budgetId,
        name: "Groceries",
        limitMinor: "250000",
      });
    } finally {
      await app.close();
    }
  });

  it("enforces strict Zod contracts, 422 validation, 404 missing resources, write idempotency (replay + 409 conflict + concurrency + expiry), RBAC, and output validation", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    // Test route that intentionally attempts to leak an undeclared property
    registerV1Route(app, {
      method: "GET",
      path: "/test/leaky",
      scope: "read:workspace",
      responseSchema: z.strictObject({ ok: z.boolean() }),
      handler: async () => ({
        statusCode: 200,
        body: { ok: true, leakedSecret: "should-never-escape" } as unknown as {
          ok: boolean;
        },
      }),
    });

    // Test route tracking invocation count for concurrent idempotency verification
    let counterExecutions = 0;
    registerV1Route(app, {
      method: "POST",
      path: "/test/counter",
      scope: "write:accounts",
      bodySchema: z.strictObject({ label: z.string().min(1) }),
      responseSchema: z.strictObject({
        label: z.string(),
        execution: z.number().int(),
      }),
      handler: async ({ body }) => {
        counterExecutions += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          statusCode: 201,
          body: { label: body.label, execution: counterExecutions },
        };
      },
    });

    try {
      expect(API_VERSION).toBe("v1");
      expect(API_PREFIX).toBe("/api/v1");

      // parseModuleKeys rejects unknown keys directly with ValidationError (422)
      expect(() => parseModuleKeys(["budgets", "does_not_exist"])).toThrow(
        ValidationError,
      );

      // resolveModuleSurface hides everything for empty array but retains alwaysAvailable
      const emptySurface = resolveModuleSurface([]);
      expect(emptySurface.nav).toEqual([]);
      expect(emptySurface.widgets).toEqual([]);
      expect(emptySurface.formFields).toEqual([]);
      expect(emptySurface.activeWorkers).toEqual([]);
      expect(emptySurface.alwaysAvailable).toEqual([
        "export",
        "consent_revocation",
      ]);

      // validateOutput rejects extraneous properties
      expect(() =>
        validateOutput(z.strictObject({ ok: z.boolean() }), {
          ok: true,
          extra: 1,
        }),
      ).toThrow();

      // OpenAPI readiness: registered /api/v1 routes carry Zod schemas convertible to JSON Schema
      const descriptors = getRegisteredV1Routes(app);
      expect(descriptors.length).toBeGreaterThanOrEqual(5);
      for (const desc of descriptors) {
        expect(desc.fullPath.startsWith("/api/v1/")).toBe(true);
        const jsonSchema = z.toJSONSchema(desc.responseSchema);
        expect(jsonSchema).toBeTruthy();
      }
      expect(z.toJSONSchema(PutModulesBodySchema)).toBeTruthy();
      expect(z.toJSONSchema(ApiErrorSchema)).toBeTruthy();

      // Unauthenticated request -> 401 { code, requestId }
      const unauthRes = await app.inject({
        method: "GET",
        url: "/api/v1/modules",
      });
      expect(unauthRes.statusCode).toBe(401);
      const unauthErr = ApiErrorSchema.parse(unauthRes.json());
      expect(unauthErr.code).toBeTruthy();
      expect(unauthErr.requestId).toBeTruthy();

      const owner = await signUpUser(app, "contracts-owner");
      const member = await signUpUser(app, "contracts-member");

      // Add member as non-owner to owner's workspace
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [owner.workspaceId, member.userId],
      );

      // Member can read modules (200) but cannot mutate them (403 { code, requestId })
      const memberRead = await app.inject({
        method: "GET",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-workspace-id": owner.workspaceId,
        },
      });
      expect(memberRead.statusCode).toBe(200);

      const memberWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "member-forbidden-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets"] },
      });
      expect(memberWrite.statusCode).toBe(403);
      const memberErr = ApiErrorSchema.parse(memberWrite.json());
      expect(memberErr.code).toBe("INSUFFICIENT_SCOPE");

      // Unknown module key -> 422 { code: "VALIDATION_ERROR", requestId }
      const unknownKeyRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "bad-module-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["does_not_exist" as ModuleKey] },
      });
      expect(unknownKeyRes.statusCode).toBe(422);
      const unknownKeyErr = ApiErrorSchema.parse(unknownKeyRes.json());
      expect(unknownKeyErr.code).toBe("VALIDATION_ERROR");

      // Extra unknown property on strict DTO -> 422 { code: "VALIDATION_ERROR", requestId }
      const extraFieldRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "extra-field-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets"], unexpected: "nope" },
      });
      expect(extraFieldRes.statusCode).toBe(422);
      const extraFieldErr = ApiErrorSchema.parse(extraFieldRes.json());
      expect(extraFieldErr.code).toBe("VALIDATION_ERROR");

      // Missing Idempotency-Key on write -> 422 { code: "IDEMPOTENCY_KEY_REQUIRED", requestId }
      const missingKeyRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets"] },
      });
      expect(missingKeyRes.statusCode).toBe(422);
      const missingKeyErr = ApiErrorSchema.parse(missingKeyRes.json());
      expect(missingKeyErr.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

      // Idempotent write + exact replay (revision does NOT increment on replay)
      const firstWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "idemp-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets"] },
      });
      expect(firstWrite.statusCode).toBe(200);
      const firstBody = ModulesStateResponseSchema.parse(firstWrite.json());

      const replayWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "idemp-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["budgets"] },
      });
      expect(replayWrite.statusCode).toBe(200);
      const replayBody = ModulesStateResponseSchema.parse(replayWrite.json());
      expect(replayBody).toEqual(firstBody);

      // Same Idempotency-Key with different payload -> 409 { code: "IDEMPOTENCY_CONFLICT", requestId }
      const conflictWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "idemp-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["goals"] },
      });
      expect(conflictWrite.statusCode).toBe(409);
      const conflictErr = ApiErrorSchema.parse(conflictWrite.json());
      expect(conflictErr.code).toBe("IDEMPOTENCY_CONFLICT");

      // Concurrent duplicate requests with same Idempotency-Key execute handler exactly once
      const [concA, concB] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/v1/test/counter",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": "concurrent-key-1",
            "content-type": "application/json",
          },
          payload: { label: "once" },
        }),
        app.inject({
          method: "POST",
          url: "/api/v1/test/counter",
          headers: {
            origin: ORIGIN,
            cookie: owner.jar.header(),
            "x-csrf-token": owner.csrfToken,
            "idempotency-key": "concurrent-key-1",
            "content-type": "application/json",
          },
          payload: { label: "once" },
        }),
      ]);
      expect(concA.statusCode).toBe(201);
      expect(concB.statusCode).toBe(201);
      expect(concA.json()).toEqual({ label: "once", execution: 1 });
      expect(concB.json()).toEqual({ label: "once", execution: 1 });
      expect(counterExecutions).toBe(1);

      // Expired idempotency key is replaced cleanly even with a different payload
      await adminPool.query(
        `UPDATE public.idempotency_keys
         SET expires_at = created_at + interval '1 millisecond'
         WHERE workspace_id = $1::uuid AND idempotency_key = 'idemp-key-1'`,
        [owner.workspaceId],
      );
      await new Promise((resolve) => setTimeout(resolve, 15));

      const afterExpiryRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "idemp-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["goals"] },
      });
      expect(afterExpiryRes.statusCode).toBe(200);
      expect(
        ModulesStateResponseSchema.parse(afterExpiryRes.json()).enabledModules,
      ).toEqual(["goals"]);

      // Same Idempotency-Key for a different actor/workspace is completely isolated
      const otherActorWrite = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "idempotency-key": "idemp-key-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["subscriptions_cards"] },
      });
      expect(otherActorWrite.statusCode).toBe(200);

      // Same-workspace cross-actor idempotency isolation: owner and member target the SAME workspace with the SAME key
      const ownerSameWsWrite = await app.inject({
        method: "POST",
        url: "/api/v1/test/counter",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "shared-ws-same-key-1",
          "content-type": "application/json",
        },
        payload: { label: "from-owner" },
      });
      expect(ownerSameWsWrite.statusCode).toBe(201);
      const ownerSameWsBody = ownerSameWsWrite.json() as {
        label: string;
        execution: number;
      };
      expect(ownerSameWsBody.label).toBe("from-owner");

      const memberSameWsWrite = await app.inject({
        method: "POST",
        url: "/api/v1/test/counter",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "shared-ws-same-key-1",
          "content-type": "application/json",
        },
        payload: { label: "from-member" },
      });
      expect(memberSameWsWrite.statusCode).toBe(201);
      const memberSameWsBody = memberSameWsWrite.json() as {
        label: string;
        execution: number;
      };
      expect(memberSameWsBody.label).toBe("from-member");
      expect(memberSameWsBody.execution).toBeGreaterThan(
        ownerSameWsBody.execution,
      );

      // Replaying each actor's key in the same workspace returns that actor's own stored response
      const memberSameWsReplay = await app.inject({
        method: "POST",
        url: "/api/v1/test/counter",
        headers: {
          origin: ORIGIN,
          cookie: member.jar.header(),
          "x-csrf-token": member.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "shared-ws-same-key-1",
          "content-type": "application/json",
        },
        payload: { label: "from-member" },
      });
      expect(memberSameWsReplay.statusCode).toBe(201);
      expect(memberSameWsReplay.headers["idempotency-replayed"]).toBe("true");
      expect(memberSameWsReplay.json()).toEqual(memberSameWsBody);

      const ownerSameWsReplay = await app.inject({
        method: "POST",
        url: "/api/v1/test/counter",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": owner.workspaceId,
          "idempotency-key": "shared-ws-same-key-1",
          "content-type": "application/json",
        },
        payload: { label: "from-owner" },
      });
      expect(ownerSameWsReplay.statusCode).toBe(201);
      expect(ownerSameWsReplay.headers["idempotency-replayed"]).toBe("true");
      expect(ownerSameWsReplay.json()).toEqual(ownerSameWsBody);

      // Strict output validation catches leaking fields instead of exposing them
      const leakyRes = await app.inject({
        method: "GET",
        url: "/api/v1/test/leaky",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(leakyRes.statusCode).toBe(500);
      const leakyJson = ApiErrorSchema.parse(leakyRes.json());
      expect(leakyJson.code).toBe("RESPONSE_VALIDATION_ERROR");
      expect(leakyRes.body).not.toContain("should-never-escape");

      // Missing resource -> 404 { code: "NOT_FOUND", requestId }
      const missingPackRes = await app.inject({
        method: "GET",
        url: "/api/v1/packs/zz",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(missingPackRes.statusCode).toBe(404);
      const missingPackErr = ApiErrorSchema.parse(missingPackRes.json());
      expect(missingPackErr.code).toBe("NOT_FOUND");

      // Unmatched /api/v1 route -> 404 { code: "NOT_FOUND", requestId }
      const unmatchedV1Res = await app.inject({
        method: "GET",
        url: "/api/v1/nonexistent-endpoint",
      });
      expect(unmatchedV1Res.statusCode).toBe(404);
      const unmatchedV1Err = ApiErrorSchema.parse(unmatchedV1Res.json());
      expect(unmatchedV1Err.code).toBe("NOT_FOUND");
    } finally {
      await app.close();
    }
  });

  it("registers compiled country packs with optional businessExtensions, rejects invalid/duplicate packs, and exposes them via /api/v1/packs", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    try {
      const owner = await signUpUser(app, "packs");

      const sampleParser: BankParser = {
        id: "pl-sample-csv",
        version: "1.0.0",
        parse: () => [],
      };

      const sampleFxProvider = {
        id: "nbp-table-a",
        async spot(instrument: string, currency: string) {
          return {
            instrument,
            currency,
            value: { n: 425n, d: 100n },
            at: "2026-12-13T12:00:00.000Z",
            source: "nbp",
            basis: "fixing" as const,
          };
        },
        async history() {
          return [];
        },
      };

      const plPack: CountryPack = {
        country: "PL",
        bankCsvParsers: [sampleParser],
        brokerParsers: [],
        taxWrappers: [],
        bondValuationEngines: [],
        fxProviders: [sampleFxProvider],
        macroDataProviders: [],
        taxEstimators: [],
        businessExtensions: [
          {
            id: "pl-business-stub",
            version: "0.1.0",
            run: (input) => input,
          },
        ],
      };

      registerPack(plPack);
      expect(hasPack("pl")).toBe(true);
      expect(hasPack("PL")).toBe(true);
      expect(getPack("pl")?.country).toBe("pl");
      expect(listPacks()).toHaveLength(1);

      // Duplicate registration rejected cleanly
      expect(() => registerPack(plPack)).toThrow(/already registered/i);

      // Invalid ISO-2 country code rejected cleanly
      expect(() =>
        registerPack({
          ...plPack,
          country: "poland",
        }),
      ).toThrow(ValidationError);

      const listRes = await app.inject({
        method: "GET",
        url: "/api/v1/packs",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(listRes.statusCode).toBe(200);
      const listed = CountryPacksResponseSchema.parse(listRes.json());
      expect(listed.packs).toHaveLength(1);
      expect(listed.packs[0]!.country).toBe("pl");
      expect(listed.packs[0]!.counts.bankCsvParsers).toBe(1);
      expect(listed.packs[0]!.counts.fxProviders).toBe(1);
      expect(listed.packs[0]!.counts.businessExtensions).toBe(1);
      expect(listed.packs[0]!.plugins.bankCsvParsers).toEqual([
        { id: "pl-sample-csv", version: "1.0.0" },
      ]);
      expect(listed.packs[0]!.plugins.fxProviders).toEqual(["nbp-table-a"]);
      expect(listed.packs[0]!.plugins.businessExtensions).toEqual([
        { id: "pl-business-stub", version: "0.1.0" },
      ]);

      const detailRes = await app.inject({
        method: "GET",
        url: "/api/v1/packs/pl",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
        },
      });
      expect(detailRes.statusCode).toBe(200);
      const detail = CountryPackDetailResponseSchema.parse(detailRes.json());
      expect(detail.pack.country).toBe("pl");
    } finally {
      await app.close();
    }
  });

  it("formats malformed JSON (400) and rate-limited (429) responses on /api/v1 strictly as { code, requestId }", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: {
        enabled: true,
        ipMax: 2,
        ipTimeWindowMs: 60_000,
        accountMax: 100,
        accountTimeWindowMs: 60_000,
      },
    });

    try {
      const malformedRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        remoteAddress: "198.51.100.77",
        headers: {
          "content-type": "application/json",
        },
        payload: "{broken-json",
      });
      expect(malformedRes.statusCode).toBe(400);
      const malformedErr = ApiErrorSchema.parse(malformedRes.json());
      expect(malformedErr.code).toBe("INVALID_REQUEST");
      expect(malformedRes.headers["x-request-id"]).toBe(malformedErr.requestId);

      // 2nd request hits IP limit cap, 3rd returns 429 with strict ApiErrorSchema + Retry-After
      const secondRes = await app.inject({
        method: "GET",
        url: "/api/v1/modules",
        remoteAddress: "198.51.100.77",
      });
      expect(secondRes.statusCode).toBe(401);

      const thirdRes = await app.inject({
        method: "GET",
        url: "/api/v1/modules",
        remoteAddress: "198.51.100.77",
      });
      expect(thirdRes.statusCode).toBe(429);
      expect(thirdRes.headers["retry-after"]).toBeTruthy();
      const rateErr = ApiErrorSchema.parse(thirdRes.json());
      expect(rateErr.code).toBe("TOO_MANY_REQUESTS");
    } finally {
      await app.close();
    }
  });

  it("reuses active tx in idempotent withScope (no pool deadlock, atomic rollback on throw/output failure), handles 204 No Content consistently, and canonicalizes Date/toJSON payloads", async () => {
    // 1. Canonical JSON stringification & payload hashing distinguish Date, URL, and custom toJSON() objects
    const dateA = new Date("2026-12-01T00:00:00.000Z");
    const dateB = new Date("2026-12-02T00:00:00.000Z");
    expect(canonicalJsonStringify(dateA)).toBe('"2026-12-01T00:00:00.000Z"');
    expect(canonicalJsonStringify(dateB)).toBe('"2026-12-02T00:00:00.000Z"');
    expect(canonicalJsonStringify(dateA)).not.toBe("{}");
    expect(
      computePayloadHash({ params: null, query: null, body: { at: dateA } }),
    ).not.toBe(
      computePayloadHash({ params: null, query: null, body: { at: dateB } }),
    );
    expect(canonicalJsonStringify(new URL("https://example.test/a"))).toBe(
      '"https://example.test/a"',
    );
    expect(
      canonicalJsonStringify({
        toJSON() {
          return { z: 1, a: 2 };
        },
      }),
    ).toBe('{"a":2,"z":1}');

    // 2. Dedicated max: 1 pool proves calling withScope() inside an idempotent handler reuses active tx without deadlock
    const singleConnPool = createScopePool(appUrl, { max: 1 });
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: singleConnPool,
      scopePool: singleConnPool,
      verifyMigrations: false,
      authOptions: buildAuthOptions(),
      rateLimit: false,
    });

    const AtomicBudgetBody = z.strictObject({
      name: z.string().min(1).max(120),
      mode: z.enum(["ok", "throw", "bad_output"]),
    });
    const AtomicBudgetDto = z.strictObject({
      id: UuidSchema,
      name: z.string().min(1),
    });

    registerV1Route(app, {
      method: "POST",
      path: "/test/atomic-budget",
      scope: "write:budgets",
      bodySchema: AtomicBudgetBody,
      responseSchema: AtomicBudgetDto,
      handler: async ({ ctx, body, withScope: runNested }) => {
        const created = await runNested(async (innerTx) => {
          const scopeRes = await innerTx.client.query<{ id: string }>(
            "SELECT id FROM public.scopes WHERE workspace_id = $1::uuid AND visibility = 'shared' LIMIT 1",
            [ctx.workspace_id],
          );
          const inserted = await innerTx.client.query<{
            id: string;
            name: string;
          }>(
            `INSERT INTO public.test_budget_envelopes
               (workspace_id, scope_id, owner_user_id, visibility, name, limit_minor)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::text, 10000)
             RETURNING id, name`,
            [ctx.workspace_id, scopeRes.rows[0]!.id, ctx.user_id, body.name],
          );
          return inserted.rows[0]!;
        });

        if (body.mode === "throw") {
          throw new Error("Simulated handler failure after domain write");
        }
        if (body.mode === "bad_output") {
          return {
            statusCode: 201,
            body: {
              id: created.id,
              name: created.name,
              leaked: true,
            } as unknown as { id: string; name: string },
          };
        }

        return {
          statusCode: 201,
          body: created,
        };
      },
    });

    let deleteExecutions = 0;
    registerV1Route(app, {
      method: "DELETE",
      path: "/test/noop/:id",
      scope: "write:accounts",
      paramsSchema: z.strictObject({ id: UuidSchema }),
      responseSchema: z.null(),
      handler: async () => {
        deleteExecutions += 1;
        return { statusCode: 204 };
      },
    });

    registerV1Route(app, {
      method: "DELETE",
      path: "/test/noop-non-idempotent",
      scope: "write:accounts",
      idempotent: false,
      responseSchema: z.null(),
      handler: async () => ({ statusCode: 204 }),
    });

    try {
      // OpenAPI readiness check still passes with z.null() on 204 routes
      for (const desc of getRegisteredV1Routes(app)) {
        expect(z.toJSONSchema(desc.responseSchema)).toBeTruthy();
      }

      const owner = await signUpUser(app, "atomic-204");

      // Failed write (handler throws after nested withScope INSERT) rolls back BOTH domain row and idempotency_keys
      const throwRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/atomic-budget",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "rollback-throw-1",
          "content-type": "application/json",
        },
        payload: { name: "RolledBackThrow", mode: "throw" },
      });
      expect(throwRes.statusCode).toBe(500);
      expect(ApiErrorSchema.parse(throwRes.json()).code).toBe(
        "INTERNAL_SERVER_ERROR",
      );

      const afterThrowRows = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.test_budget_envelopes
         WHERE workspace_id = $1::uuid AND name = 'RolledBackThrow'`,
        [owner.workspaceId],
      );
      expect(afterThrowRows.rows[0]!.count).toBe("0");

      const afterThrowIdemp = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.idempotency_keys
         WHERE workspace_id = $1::uuid AND idempotency_key = 'rollback-throw-1'`,
        [owner.workspaceId],
      );
      expect(afterThrowIdemp.rows[0]!.count).toBe("0");

      // Retry with the exact same Idempotency-Key now succeeds cleanly (zero pool deadlock on max: 1 pool)
      const retryThrowRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/atomic-budget",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "rollback-throw-1",
          "content-type": "application/json",
        },
        payload: { name: "RolledBackThrow", mode: "ok" },
      });
      expect(retryThrowRes.statusCode).toBe(201);
      const retryThrowBody = AtomicBudgetDto.parse(retryThrowRes.json());
      expect(retryThrowBody.name).toBe("RolledBackThrow");

      const afterRetryRows = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.test_budget_envelopes
         WHERE workspace_id = $1::uuid AND name = 'RolledBackThrow'`,
        [owner.workspaceId],
      );
      expect(afterRetryRows.rows[0]!.count).toBe("1");

      // Failed write (validateOutput failure) also rolls back BOTH domain row and idempotency_keys
      const badOutputRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/atomic-budget",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "rollback-output-1",
          "content-type": "application/json",
        },
        payload: { name: "RolledBackOutput", mode: "bad_output" },
      });
      expect(badOutputRes.statusCode).toBe(500);
      expect(ApiErrorSchema.parse(badOutputRes.json()).code).toBe(
        "RESPONSE_VALIDATION_ERROR",
      );

      const afterBadOutputRows = await adminPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.test_budget_envelopes
         WHERE workspace_id = $1::uuid AND name = 'RolledBackOutput'`,
        [owner.workspaceId],
      );
      expect(afterBadOutputRows.rows[0]!.count).toBe("0");

      const retryOutputRes = await app.inject({
        method: "POST",
        url: "/api/v1/test/atomic-budget",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "rollback-output-1",
          "content-type": "application/json",
        },
        payload: { name: "RolledBackOutput", mode: "ok" },
      });
      expect(retryOutputRes.statusCode).toBe(201);
      expect(AtomicBudgetDto.parse(retryOutputRes.json()).name).toBe(
        "RolledBackOutput",
      );

      // 3. Consistent 204 No Content handling on first write, idempotent replay, and non-idempotent route
      const targetId = crypto.randomUUID();
      const first204 = await app.inject({
        method: "DELETE",
        url: `/api/v1/test/noop/${targetId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "noop-204-1",
        },
      });
      expect(first204.statusCode).toBe(204);
      expect(first204.body).toBe("");
      expect(first204.headers["idempotency-replayed"]).toBeUndefined();
      expect(deleteExecutions).toBe(1);

      const stored204 = await adminPool.query<{
        status_code: number;
        response_body: unknown;
      }>(
        `SELECT status_code, response_body
         FROM public.idempotency_keys
         WHERE workspace_id = $1::uuid AND idempotency_key = 'noop-204-1'`,
        [owner.workspaceId],
      );
      expect(stored204.rows[0]).toEqual({
        status_code: 204,
        response_body: null,
      });

      const replay204 = await app.inject({
        method: "DELETE",
        url: `/api/v1/test/noop/${targetId}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "noop-204-1",
        },
      });
      expect(replay204.statusCode).toBe(204);
      expect(replay204.body).toBe("");
      expect(replay204.headers["idempotency-replayed"]).toBe("true");
      expect(deleteExecutions).toBe(1);

      // Different path param under same key triggers 409 conflict
      const conflict204 = await app.inject({
        method: "DELETE",
        url: `/api/v1/test/noop/${crypto.randomUUID()}`,
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "noop-204-1",
        },
      });
      expect(conflict204.statusCode).toBe(409);
      expect(ApiErrorSchema.parse(conflict204.json()).code).toBe(
        "IDEMPOTENCY_CONFLICT",
      );

      // Non-idempotent 204 route also sends empty body without validateOutput error
      const nonIdemp204 = await app.inject({
        method: "DELETE",
        url: "/api/v1/test/noop-non-idempotent",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
        },
      });
      expect(nonIdemp204.statusCode).toBe(204);
      expect(nonIdemp204.body).toBe("");
    } finally {
      await app.close();
      await singleConnPool.end();
    }
  });
});
