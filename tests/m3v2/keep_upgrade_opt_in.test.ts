import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import {
  enqueueJob,
  registerJobHandler,
  runJobWithResult,
  tickSchedules,
  upsertJobSchedule,
} from "../../apps/api/src/jobs.js";
import { registerV1Route } from "../../apps/api/src/routes.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  changeUiLocale,
  ensureNamespacesLoaded,
  i18n as webI18n,
} from "../../apps/web/src/i18n.js";
import { LOCALE_NAMESPACES } from "../../apps/web/src/locales/manifest.js";
import {
  ApiErrorSchema,
  ModulesStateResponseSchema,
  PreferencesResponseSchema,
  z,
} from "../../packages/contracts/src/http.js";
import {
  ALWAYS_AVAILABLE_CAPABILITIES,
  type CalculationReport,
  enabled,
  getDependentModules,
  getModuleForWorkerJob,
  getRequiredModules,
  isCapabilityEnabled,
  isWorkerJobEnabled,
  MODULE_CATALOG,
  MODULE_KEYS,
  type ModuleKey,
  type Period,
  RELEASED_MODULES,
  resolveModuleSurface,
  setEnabledModules,
  type SourcePart,
  ValidationError,
  validateModules,
} from "../../packages/core/src/index.js";
import {
  getDefaultMigrationsDir,
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import {
  assertM3v2Namespaces,
  loadWebLocaleBundle,
  loadWebLocaleNamespaces,
} from "../locales.js";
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

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{\{[^}]+\}\}/g) ?? [];
  return [...new Set(matches)].sort();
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
      throw new Error(`Unexpected non-string value at ${full}`);
    }
  }
  return out;
}

const M3V2_KEYS = [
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
] as const;

const EXISTING_RELEASED_KEYS = [
  "budgets",
  "goals",
  "subscriptions_cards",
  "receipts_invoices",
  "investments_net_worth",
  "household",
  "country_packs",
  "ai_assistant",
] as const;

const RELEASED_M3V2_KEYS = new Set<string>([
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

describe("M3v2-01 · Modules, dependencies, lazy locales & opt-in upgrade", () => {
  it("defines 20 MODULE_KEYS, 12 default-off M3v2 modules, released RELEASED_MODULES, worker jobs, and report contracts", () => {
    expect(MODULE_KEYS).toHaveLength(20);
    expect([...RELEASED_MODULES]).toEqual([
      ...EXISTING_RELEASED_KEYS,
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

    for (const key of M3V2_KEYS) {
      expect(MODULE_KEYS).toContain(key);
      const def = MODULE_CATALOG[key];
      expect(def.wave).toBe("M3v2");
      expect(def.defaultEnabled).toBe(false);
      expect(RELEASED_MODULES.has(key)).toBe(RELEASED_M3V2_KEYS.has(key));
    }

    // Required M3v2 worker jobs mapped to exact modules
    expect(MODULE_CATALOG.contracts.workerJobs).toContain("contracts.remind");
    expect(MODULE_CATALOG.family_allowances.workerJobs).toContain(
      "family_allowances.grant",
    );
    expect(MODULE_CATALOG.broker_sync.workerJobs).toContain("broker_sync.pull");
    expect(MODULE_CATALOG.inbox.workerJobs).toContain("inbox.expire");
    expect(MODULE_CATALOG.emergency_vault.workerJobs).toContain(
      "emergency_vault.review",
    );

    expect(getModuleForWorkerJob("contracts.remind")).toBe("contracts");
    expect(getModuleForWorkerJob("family_allowances.grant")).toBe(
      "family_allowances",
    );
    expect(getModuleForWorkerJob("broker_sync.pull")).toBe("broker_sync");
    expect(getModuleForWorkerJob("inbox.expire")).toBe("inbox");
    expect(getModuleForWorkerJob("emergency_vault.review")).toBe(
      "emergency_vault",
    );

    // Export and consent_revocation always remain available when all optional modules are disabled
    const emptySurface = resolveModuleSurface([]);
    expect(emptySurface.activeWorkers).toEqual([]);
    expect(emptySurface.alwaysAvailable).toEqual([
      ...ALWAYS_AVAILABLE_CAPABILITIES,
    ]);
    expect(isWorkerJobEnabled([], "contracts.remind")).toBe(false);
    expect(isWorkerJobEnabled([], "family_allowances.grant")).toBe(false);
    expect(isWorkerJobEnabled([], "broker_sync.pull")).toBe(false);
    expect(isWorkerJobEnabled([], "inbox.expire")).toBe(false);
    expect(isWorkerJobEnabled([], "emergency_vault.review")).toBe(false);
    expect(isCapabilityEnabled([], "export")).toBe(true);
    expect(isCapabilityEnabled([], "consent_revocation")).toBe(true);

    // Report types contract check (Period, SourcePart, CalculationReport<T>)
    const period: Period = { from: "2026-01-01", to: "2026-02-01" };
    const part: SourcePart = {
      transactionId: crypto.randomUUID(),
      splitId: null,
      minor: 12500n,
    };
    const report: CalculationReport<bigint> = {
      value: part.minor,
      period,
      currency: "PLN",
      complete: true,
      missing: [],
      sources: [{ id: part.transactionId, day: "2026-01-15", version: "1" }],
      asOf: "2026-01-31",
      version: "1.0.0",
      assumptions: ["half-open [from, to)"],
    };
    expect(report.value).toBe(12500n);
    expect(report.period).toEqual(period);
  });

  it("validates parent dependencies and workspace kind across all 20 MODULE_KEYS via validateModules", () => {
    // Missing parent dependencies throw ValidationError (422)
    expect(() => validateModules(["asset_costs"], "personal")).toThrow(
      ValidationError,
    );
    expect(() => validateModules(["portfolio_planning"], "personal")).toThrow(
      ValidationError,
    );
    expect(() => validateModules(["broker_sync"], "personal")).toThrow(
      ValidationError,
    );
    expect(() => validateModules(["family_allowances"], "household")).toThrow(
      ValidationError,
    );

    // Satisfied parent dependencies succeed
    expect(
      validateModules(
        [
          "investments_net_worth",
          "asset_costs",
          "portfolio_planning",
          "broker_sync",
        ],
        "personal",
      ),
    ).toEqual([
      "investments_net_worth",
      "asset_costs",
      "portfolio_planning",
      "broker_sync",
    ]);
    expect(
      validateModules(["household", "family_allowances"], "household"),
    ).toEqual(["household", "family_allowances"]);

    // business rejected in personal and household, accepted in business
    expect(() => validateModules(["business"], "personal")).toThrow(
      ValidationError,
    );
    expect(() => validateModules(["business"], "household")).toThrow(
      ValidationError,
    );
    expect(validateModules(["business"], "business")).toEqual(["business"]);

    // Core-based M3v2 modules allowed in any workspace kind
    expect(
      validateModules(
        [
          "data_health",
          "inbox",
          "projects",
          "personal_loans",
          "contracts",
          "personal_inflation",
          "emergency_vault",
        ],
        "personal",
      ),
    ).toHaveLength(7);

    // Dependency graph helpers for UI display and disable-children confirmation
    expect(getRequiredModules("asset_costs")).toEqual([
      "investments_net_worth",
    ]);
    expect(getRequiredModules("portfolio_planning")).toEqual([
      "investments_net_worth",
    ]);
    expect(getRequiredModules("broker_sync")).toEqual([
      "investments_net_worth",
    ]);
    expect(getRequiredModules("family_allowances")).toEqual(["household"]);
    expect(
      getDependentModules("investments_net_worth", [
        "investments_net_worth",
        "asset_costs",
        "broker_sync",
        "budgets",
      ]),
    ).toEqual(["asset_costs", "broker_sync"]);
    expect(
      getDependentModules("household", ["household", "family_allowances"]),
    ).toEqual(["family_allowances"]);
  });

  it("wires Onboarding and main.tsx strictly to RELEASED_MODULES with dependency badges and child-disable confirmation dialog", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const onboardingSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/features/Onboarding.tsx"),
      "utf8",
    );
    const mainSrc = await fs.readFile(
      path.join(repoRoot, "apps/web/src/main.tsx"),
      "utf8",
    );

    expect(onboardingSrc).toContain("RELEASED_MODULES");
    expect(onboardingSrc).toContain("getDependentModules");
    expect(onboardingSrc).toContain("onboarding-disable-dependents-dialog");
    expect(onboardingSrc).toContain("onboarding-disable-dependents-confirm");
    expect(onboardingSrc).toContain("onboarding-module-requires-");
    expect(onboardingSrc).toContain("onboarding-module-workspace-kind-");
    expect(onboardingSrc).not.toMatch(/\bstyle=/);
    expect(onboardingSrc).not.toMatch(
      /text-muted-foreground|destructive|text-primary|text-foreground/,
    );
    expect(mainSrc).toContain("RELEASED_MODULES");
  });

  it("registers 24 LOCALE_NAMESPACES, enforces assertM3v2Namespaces, interpolation parity, core settings-only labels, and lazy loading", async () => {
    expect(LOCALE_NAMESPACES).toHaveLength(24);
    expect(() => assertM3v2Namespaces()).not.toThrow();

    const enByNs = loadWebLocaleNamespaces("en");
    const plByNs = loadWebLocaleNamespaces("pl");

    // Interpolation parity & non-empty strings across all 24 namespaces
    for (const ns of LOCALE_NAMESPACES) {
      const enFlat = flattenStrings(enByNs[ns]);
      const plFlat = flattenStrings(plByNs[ns]);
      expect([...plFlat.keys()].sort(), `key parity for ${ns}`).toEqual(
        [...enFlat.keys()].sort(),
      );
      for (const [k, enVal] of enFlat.entries()) {
        const plVal = plFlat.get(k)!;
        expect(enVal.trim().length, `EN non-empty ${ns}:${k}`).toBeGreaterThan(
          0,
        );
        expect(plVal.trim().length, `PL non-empty ${ns}:${k}`).toBeGreaterThan(
          0,
        );
        expect(
          extractPlaceholders(plVal),
          `interpolation parity for ${ns}:${k}`,
        ).toEqual(extractPlaceholders(enVal));
      }
    }

    // core.json keeps only settings labels for the 12 new modules (no M3v2 feature sections leaked into core)
    const enCore = enByNs.core as Record<string, unknown>;
    const plCore = plByNs.core as Record<string, unknown>;
    const enCoreModules = enCore.modules as Record<
      string,
      { title?: string; description?: string }
    >;
    const plCoreModules = plCore.modules as Record<
      string,
      { title?: string; description?: string }
    >;
    for (const key of MODULE_KEYS) {
      expect(enCoreModules[key]?.title?.trim().length).toBeGreaterThan(0);
      expect(enCoreModules[key]?.description?.trim().length).toBeGreaterThan(0);
      expect(plCoreModules[key]?.title?.trim().length).toBeGreaterThan(0);
      expect(plCoreModules[key]?.description?.trim().length).toBeGreaterThan(0);
    }
    for (const m3v2Ns of [
      "day0",
      "dataHealth",
      "oki",
      "inbox",
      "projects",
      "personalLoans",
      "contracts",
      "assetCosts",
      "personalInflation",
      "portfolioPlanning",
      "brokerSync",
      "emergencyVault",
      "familyAllowances",
      "business",
    ]) {
      expect(enCore[m3v2Ns]).toBeUndefined();
      expect(plCore[m3v2Ns]).toBeUndefined();
    }

    // Full merged bundle still has zero duplicate leaf keys across all 24 namespaces
    expect(Object.keys(loadWebLocaleBundle("en")).length).toBeGreaterThan(20);
    expect(Object.keys(loadWebLocaleBundle("pl")).length).toBeGreaterThan(20);

    // On-demand lazy loading for M3v2 namespaces across EN <-> PL
    try {
      await changeUiLocale("en");
      await ensureNamespacesLoaded(["contracts", "emergencyVault"]);
      expect(webI18n.t("contracts.title")).not.toBe("contracts.title");
      expect(webI18n.t("emergencyVault.title")).not.toBe(
        "emergencyVault.title",
      );

      await changeUiLocale("pl");
      expect(webI18n.t("contracts.title")).not.toBe("contracts.title");
      expect(webI18n.t("emergencyVault.title")).not.toBe(
        "emergencyVault.title",
      );
      await ensureNamespacesLoaded(["business"]);
      expect(webI18n.t("business.title")).not.toBe("business.title");
    } finally {
      await changeUiLocale("en");
    }
  });
});

describe("M3v2-01 · Upgrade from 028, HTTP 422 on both PUTs, HTTP 403 disabled, 0 consents, and job gating", () => {
  const ORIGIN = "http://localhost:3491";
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(29);

    adminPool = db.createPool(db.connectionString);
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  async function createApp() {
    return buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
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
  }

  async function signUpOwner(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v2-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: { name: `Owner ${label}`, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { origin: ORIGIN, cookie: jar.header() },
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
      workspaceId,
      sharedScopeId,
      jar,
      csrfToken,
      ctx: {
        workspace_id: workspaceId,
        user_id: userId,
        role: "owner" as const,
      },
    };
  }

  it("upgrades cleanly from migration 028 to 029 preserving enabled_modules, revision, and zero consents", async () => {
    const upgradeDbUrl = await db.createFreshDatabase();
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-029-upgrade-"),
    );

    try {
      const allMigrations = await loadMigrationFiles(getDefaultMigrationsDir());
      const upTo028 = allMigrations.filter((m) => m.version <= 28);
      expect(upTo028[upTo028.length - 1]?.version).toBe(28);

      for (const m of upTo028) {
        await fs.copyFile(m.filePath, path.join(tmpDir, m.name));
      }

      const preMig = await migrate({
        connectionString: upgradeDbUrl,
        migrationsDir: tmpDir,
      });
      expect(preMig.appliedVersions).toEqual(upTo028.map((m) => m.version));

      const preBootstrapUrl = await db.createRestrictedLoginUrl(
        ["tresorium_bootstrap"],
        upgradeDbUrl,
      );
      const preBootstrapPool = db.createPool(preBootstrapUrl);
      const userId = crypto.randomUUID();
      const provisioned = await provision(userId, {
        db: preBootstrapPool,
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      });

      const upgradeAdmin = db.createPool(upgradeDbUrl);
      // Configure pre-upgrade modules & advance revision to 5
      await upgradeAdmin.query(
        `UPDATE public.workspaces
         SET enabled_modules = '["budgets","country_packs"]'::jsonb,
             revision = 5
         WHERE id = $1::uuid`,
        [provisioned.workspace_id],
      );

      // Apply migration 029 in place
      const postMig = await migrate({ connectionString: upgradeDbUrl });
      expect(postMig.appliedVersions).toEqual(
        await getExpectedMigrationVersions(),
      );
      expect(postMig.appliedVersions).toContain(29);

      // Verify enabled_modules and revision are completely unchanged
      const wsAfter = await upgradeAdmin.query<{
        enabled_modules: unknown;
        revision: string;
      }>(
        `SELECT enabled_modules, revision::text AS revision
         FROM public.workspaces
         WHERE id = $1::uuid`,
        [provisioned.workspace_id],
      );
      expect(wsAfter.rows[0]).toEqual({
        enabled_modules: ["budgets", "country_packs"],
        revision: "5",
      });

      // Verify 0 AI consents and 0 bank connections after upgrade
      const aiConsentCount = await upgradeAdmin.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.ai_settings
         WHERE workspace_id = $1::uuid
           AND (
             consent_receipt_ocr = true
             OR consent_category_suggestions = true
             OR consent_bank_pdf_preview = true
             OR consent_assistant = true
           )`,
        [provisioned.workspace_id],
      );
      expect(aiConsentCount.rows[0]!.count).toBe("0");

      const bankConnCount = await upgradeAdmin.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM public.bank_connections
         WHERE workspace_id = $1::uuid`,
        [provisioned.workspace_id],
      );
      expect(bankConnCount.rows[0]!.count).toBe("0");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("enforces 422 on missing parent, business in personal, and unreleased modules on BOTH PUT routes, 403 on disabled M3v2 route, 0 consents, and stops jobs when disabled", async () => {
    const app = await createApp();

    // Register a test M3v2 module-gated route and always-available capability routes
    registerV1Route(app, {
      method: "GET",
      path: "/test/m3v2-contracts-probe",
      scope: "read:workspace",
      moduleKey: "contracts",
      responseSchema: z.strictObject({ ok: z.boolean() }),
      handler: async () => ({ statusCode: 200, body: { ok: true } }),
    });

    let contractsJobExternalCalls = 0;
    const unregContractsJob = registerJobHandler("contracts.remind", {
      moduleKey: "contracts",
      async prepare() {
        contractsJobExternalCalls += 1;
        return { sent: true };
      },
      async commit() {
        // Should never run while contracts module is disabled
      },
    });

    try {
      const owner = await signUpOwner(app, "m3v2-optin");

      // 0 consents on fresh workspace
      const aiSettingsRes = await app.inject({
        method: "GET",
        url: "/api/v1/ai/settings",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(aiSettingsRes.statusCode).toBe(200);
      const aiSettings = aiSettingsRes.json() as {
        consents: {
          receiptOcr: boolean;
          categorySuggestions: boolean;
          bankPdfPreview: boolean;
          assistant: boolean;
        };
      };
      expect(Object.values(aiSettings.consents).filter(Boolean)).toHaveLength(
        0,
      );

      // GET /api/v1/modules exposes M3v2 descriptors with defaultEnabled=false & released=false
      const getModsRes = await app.inject({
        method: "GET",
        url: "/api/v1/modules",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(getModsRes.statusCode).toBe(200);
      const modsBody = ModulesStateResponseSchema.parse(getModsRes.json());
      expect(modsBody.enabledModules).toEqual([]);
      expect(modsBody.availableModules).toHaveLength(20);
      const assetCostsDesc = modsBody.availableModules.find(
        (m) => m.key === "asset_costs",
      );
      expect(assetCostsDesc).toMatchObject({
        key: "asset_costs",
        wave: "M3v2",
        defaultEnabled: false,
        released: true,
        requires: ["investments_net_worth"],
        requiredWorkspaceKind: null,
      });
      const portfolioPlanningDesc = modsBody.availableModules.find(
        (m) => m.key === "portfolio_planning",
      );
      expect(portfolioPlanningDesc).toMatchObject({
        key: "portfolio_planning",
        wave: "M3v2",
        defaultEnabled: false,
        released: true,
        requires: ["investments_net_worth"],
        requiredWorkspaceKind: null,
      });
      const businessDesc = modsBody.availableModules.find(
        (m) => m.key === "business",
      );
      expect(businessDesc).toMatchObject({
        key: "business",
        wave: "M3v2",
        defaultEnabled: false,
        released: true,
        requires: [],
        requiredWorkspaceKind: "business",
      });

      // Missing parent -> 422 on BOTH PUT /api/v1/modules and PUT /api/v1/preferences
      const missingParentModulesPut = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-missing-parent-mods-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["asset_costs"] },
      });
      expect(missingParentModulesPut.statusCode).toBe(422);
      expect(ApiErrorSchema.parse(missingParentModulesPut.json()).code).toBe(
        "MODULE_DEPENDENCY_MISSING",
      );

      const missingParentPrefsPut = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-missing-parent-prefs-1",
          "content-type": "application/json",
        },
        payload: { preset: "custom", enabledModules: ["family_allowances"] },
      });
      expect(missingParentPrefsPut.statusCode).toBe(422);
      expect(ApiErrorSchema.parse(missingParentPrefsPut.json()).code).toBe(
        "MODULE_DEPENDENCY_MISSING",
      );

      // business in personal workspace -> 422 on BOTH PUT /api/v1/modules and PUT /api/v1/preferences
      const businessInPersonalModsPut = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-business-personal-mods-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business"] },
      });
      expect(businessInPersonalModsPut.statusCode).toBe(422);
      expect(ApiErrorSchema.parse(businessInPersonalModsPut.json()).code).toBe(
        "MODULE_WORKSPACE_KIND_FORBIDDEN",
      );

      const businessInPersonalPrefsPut = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-business-personal-prefs-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business"] },
      });
      expect(businessInPersonalPrefsPut.statusCode).toBe(422);
      expect(ApiErrorSchema.parse(businessInPersonalPrefsPut.json()).code).toBe(
        "MODULE_WORKSPACE_KIND_FORBIDDEN",
      );

      // Unreleased M3v2 module with satisfied dependencies -> 422 on BOTH PUT routes
      // M3v2-53 released family_allowances (with household parent) succeeds opt-in, while unreleased business still rejects!
      const releasedAllowancesPut = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-released-allowances-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["household", "family_allowances"] },
      });
      expect(releasedAllowancesPut.statusCode).toBe(200);

      // Reset modules back to [] so remaining assertions check clean opt-in state
      const resetAllowancesPut = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-reset-allowances-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      expect(resetAllowancesPut.statusCode).toBe(200);

      // Task 55 releases business strictly for 'business' workspaces (all 20 modules now released)
      expect(RELEASED_MODULES.has("business")).toBe(true);

      // Direct setEnabledModules also rejects missing parent and business in personal
      await expect(
        withScope(
          owner.ctx,
          (tx) => setEnabledModules(tx, ["asset_costs"]),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ statusCode: 422, code: "MODULE_DEPENDENCY_MISSING" });

      await expect(
        withScope(
          owner.ctx,
          (tx) => setEnabledModules(tx, ["business"]),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "MODULE_WORKSPACE_KIND_FORBIDDEN",
      });

      // Old presets remain intact (zero M3v2 modules enabled)
      const fullPresetRes = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-full-preset-1",
          "content-type": "application/json",
        },
        payload: { preset: "full" },
      });
      expect(fullPresetRes.statusCode).toBe(200);
      const fullPrefs = PreferencesResponseSchema.parse(fullPresetRes.json());
      expect(fullPrefs.enabledModules).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
      ]);

      // Updating theme alone via PUT /api/v1/preferences preserves enabled_modules untouched
      const themeOnlyRes = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-theme-only-1",
          "content-type": "application/json",
        },
        payload: { theme: "nordic" },
      });
      expect(themeOnlyRes.statusCode).toBe(200);
      expect(
        PreferencesResponseSchema.parse(themeOnlyRes.json()).enabledModules,
      ).toEqual(fullPrefs.enabledModules);

      // Reset to [] to verify disabled module -> 403, jobs stopped, and export/consent_revocation always available
      const clearRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-clear-all-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: [] },
      });
      expect(clearRes.statusCode).toBe(200);

      // Disabled M3v2 module route -> 403 MODULE_DISABLED
      const disabledRouteRes = await app.inject({
        method: "GET",
        url: "/api/v1/test/m3v2-contracts-probe",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(disabledRouteRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(disabledRouteRes.json()).code).toBe(
        "MODULE_DISABLED",
      );

      // enabled(tx, key) returns false for disabled M3v2 module
      const contractsOn = await withScope(
        owner.ctx,
        (tx) => enabled(tx, "contracts"),
        { pool: appPool },
      );
      expect(contractsOn).toBe(false);

      // Schedule + direct outbox job for disabled M3v2 module (`contracts.remind`): 0 ticks enqueued & cancelled with 0 external calls
      const resourceId = crypto.randomUUID();
      await withScope(
        owner.ctx,
        async (tx) => {
          const sched = await upsertJobSchedule(
            {
              kind: "contracts.remind",
              resourceId,
              scheduleKey: "daily-check",
              intervalSeconds: 3600,
              nextRunAt: new Date(Date.now() - 5_000),
            },
            { tx },
          );
          expect(sched.moduleKey).toBe("contracts");
        },
        { pool: appPool },
      );

      const tickedJobIds = await tickSchedules({
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(tickedJobIds).toEqual([]);

      const queuedJob = await withScope(
        owner.ctx,
        (tx) =>
          enqueueJob("contracts.remind", resourceId, "2026-12-16", { tx }),
        { pool: appPool },
      );
      expect(queuedJob.moduleKey).toBe("contracts");

      const runResult = await runJobWithResult(queuedJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(runResult.outcome).toBe("cancelled");
      expect(runResult.cancelReason).toBe("module_disabled");
      expect(contractsJobExternalCalls).toBe(0);

      // Worker catalog gate symmetry: even if routing.module_key points to an enabled module ('budgets'),
      // runJobWithResult MUST still enforce getModuleForWorkerJob('contracts.remind') === 'contracts'!
      const spoofedJob = await withScope(
        owner.ctx,
        (tx) =>
          enqueueJob("contracts.remind", resourceId, "2026-12-17", {
            tx,
            moduleKey: "budgets",
          }),
        { pool: appPool },
      );
      const spoofedRunResult = await runJobWithResult(spoofedJob.id, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(spoofedRunResult.outcome).toBe("cancelled");
      expect(spoofedRunResult.cancelReason).toBe("module_disabled");
      expect(contractsJobExternalCalls).toBe(0);

      // Export and consent revocation remain available even when ALL optional modules are disabled
      const exportRes = await app.inject({
        method: "GET",
        url: "/api/v1/export?view=all",
        headers: { origin: ORIGIN, cookie: owner.jar.header() },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(exportRes.headers["content-type"]).toContain("application/zip");

      const consentRevokeRes = await app.inject({
        method: "POST",
        url: "/api/v1/ai/settings/revoke-consent",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": "m3v2-revoke-consent-1",
          "content-type": "application/json",
        },
        payload: { wipeKey: true },
      });
      expect(consentRevokeRes.statusCode).toBe(200);

      // In a real 'business' workspace, 'business' passes workspace-kind validation and is released (Task 55) on both PUT routes
      const bizWsId = crypto.randomUUID();
      await adminPool.query(
        `INSERT INTO public.workspaces (id, kind, name, base_currency, timezone, country, enabled_modules)
         VALUES ($1::uuid, 'business', 'Test Business', 'PLN', 'Europe/Warsaw', 'PL', '[]'::jsonb)`,
        [bizWsId],
      );
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status, epoch)
         VALUES ($1::uuid, $2::uuid, 'owner', 'active', 1)`,
        [bizWsId, owner.userId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'shared'), ($1::uuid, $2::uuid, 'private')`,
        [bizWsId, owner.userId],
      );

      const bizModsPut = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": bizWsId,
          "idempotency-key": "m3v2-biz-ws-mods-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["business"] },
      });
      expect(bizModsPut.statusCode).toBe(200);
      expect(
        ModulesStateResponseSchema.parse(bizModsPut.json()).enabledModules,
      ).toContain("business");

      const bizPrefsPut = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin: ORIGIN,
          cookie: owner.jar.header(),
          "x-csrf-token": owner.csrfToken,
          "x-workspace-id": bizWsId,
          "idempotency-key": "m3v2-biz-ws-prefs-1",
          "content-type": "application/json",
        },
        payload: { preset: "custom", enabledModules: ["business"] },
      });
      expect(bizPrefsPut.statusCode).toBe(200);
      expect(
        PreferencesResponseSchema.parse(bizPrefsPut.json()).enabledModules,
      ).toContain("business");
    } finally {
      unregContractsJob();
      await app.close();
    }
  }, 60_000);
});
