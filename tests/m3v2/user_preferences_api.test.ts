import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXPORT_EXCLUDED_TABLES } from "../../apps/api/src/export.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { serializeOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import type { Id } from "../../packages/core/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

const ORIGIN = "http://localhost:3582";
const PASSWORD = "UserPrefs-Password-2026!";

interface UserSession {
  readonly userId: Id;
  readonly email: string;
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

function mergeCookies(existing: string, incoming: string): string {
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

async function signUp(
  app: Awaited<ReturnType<typeof buildServer>>,
  name: string,
  email: string,
): Promise<UserSession> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: { name, email, password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  let cookieHeader = extractCookieHeader(res.headers["set-cookie"]);
  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { cookie: cookieHeader },
  });
  expect(csrfRes.statusCode).toBe(200);
  cookieHeader = mergeCookies(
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
  return { userId, email, cookieHeader, csrfToken };
}

function authHeaders(
  user: UserSession,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    origin: ORIGIN,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    ...extra,
  };
}

describe("Task 11: Per-User UI Preferences API, Upgrade Defaults & Export Exclusion", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      pool: db.createPool(appUrl),
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: "localhost",
        keyring,
        authPool: db.createPool(authUrl),
        bootstrapDb: db.createPool(bootstrapUrl),
        auditDb: db.createPool(auditUrl),
        secureCookies: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("derives upgrade default navMode from workspace preset (simple/standard -> simple, full/custom -> full)", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "Preset Owner",
      `preset-owner-${suffix}@tresorium.test`,
    );

    // Fresh workspace (preset null) -> defaults to navMode "simple"
    const initialRes = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner),
    });
    expect(initialRes.statusCode).toBe(200);
    const initialBody = initialRes.json() as Record<string, unknown>;
    expect(initialBody.navMode).toBe("simple");
    expect(initialBody.motionMode).toBe("full");
    expect(initialBody.tresoMuted).toBe(false);
    expect(initialBody.collapsedNavGroups).toEqual([]);
    expect(initialBody.dismissedTresoTips).toEqual([]);
    expect(initialBody.hiddenRetirementWrappers).toEqual([]);

    // Set workspace preset to "standard" -> still derives "simple"
    const setStandard = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: { preset: "standard", theme: "cobalt", locale: "pl" },
    });
    expect(setStandard.statusCode).toBe(200);

    const stdRes = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner),
    });
    expect(stdRes.statusCode).toBe(200);
    expect((stdRes.json() as Record<string, unknown>).navMode).toBe("simple");
    expect((stdRes.json() as Record<string, unknown>).theme).toBe("cobalt");
    expect((stdRes.json() as Record<string, unknown>).locale).toBe("pl");
    expect((stdRes.json() as Record<string, unknown>).themeOverride).toBeNull();

    // Set workspace preset to "full" -> derives "full" when user hasn't explicitly set navMode
    const setFull = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: { preset: "full" },
    });
    expect(setFull.statusCode).toBe(200);

    const fullRes = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner),
    });
    expect(fullRes.statusCode).toBe(200);
    expect((fullRes.json() as Record<string, unknown>).navMode).toBe("full");

    // Set workspace preset to "custom" -> derives "full"
    const setCustom = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      }),
      payload: { preset: "custom", enabledModules: ["budgets", "goals"] },
    });
    expect(setCustom.statusCode).toBe(200);

    const customRes = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner),
    });
    expect(customRes.statusCode).toBe(200);
    expect((customRes.json() as Record<string, unknown>).navMode).toBe("full");

    // Once user explicitly selects navMode "simple", it persists regardless of workspace preset
    const saveSimple = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
      }),
      payload: {
        navMode: "simple",
        motionMode: "reduced",
        tresoMuted: true,
        collapsedNavGroups: ["more", "planning"],
        dismissedTresoTips: ["ppk-what"],
        hiddenRetirementWrappers: ["ppk", "oipe"],
        themeOverride: "swiss",
        colorModeOverride: "dark",
      },
    });
    expect(saveSimple.statusCode).toBe(200);
    const savedBody = saveSimple.json() as Record<string, unknown>;
    expect(savedBody.navMode).toBe("simple");
    expect(savedBody.motionMode).toBe("reduced");
    expect(savedBody.tresoMuted).toBe(true);
    expect(savedBody.collapsedNavGroups).toEqual(["more", "planning"]);
    expect(savedBody.dismissedTresoTips).toEqual(["ppk-what"]);
    expect(savedBody.hiddenRetirementWrappers).toEqual(["ppk", "oipe"]);
    expect(savedBody.themeOverride).toBe("swiss");
    expect(savedBody.theme).toBe("swiss");
    expect(savedBody.colorModeOverride).toBe("dark");
    expect(savedBody.colorMode).toBe("dark");

    // Clearing themeOverride falls back to workspace theme ("cobalt")
    const clearOverride = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
      }),
      payload: { themeOverride: null },
    });
    expect(clearOverride.statusCode).toBe(200);
    const cleared = clearOverride.json() as Record<string, unknown>;
    expect(cleared.themeOverride).toBeNull();
    expect(cleared.theme).toBe("cobalt");
  });

  it("allows owner, member, and viewer in a household workspace to manage their own preferences independently", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const owner = await signUp(
      app,
      "HH Owner",
      `hh-pref-owner-${suffix}@tresorium.test`,
    );
    const viewer = await signUp(
      app,
      "HH Viewer",
      `hh-pref-viewer-${suffix}@tresorium.test`,
    );

    const createHh = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: authHeaders(owner, { "content-type": "application/json" }),
      payload: {
        name: "Pref Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
    });
    expect(createHh.statusCode).toBe(201);
    const hhWsId = (createHh.json() as { workspace: { id: Id } }).workspace.id;

    // Verify viewer email so acceptInvite passes email-verification guard
    const adminPool = db.createPool(db.connectionString);
    await adminPool.query(
      `UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid`,
      [viewer.userId],
    );

    // Invite viewer
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: { email: viewer.email, role: "viewer" },
    });
    expect(invRes.statusCode).toBe(201);
    const token = (invRes.json() as { token: string }).token;

    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: authHeaders(viewer, { "content-type": "application/json" }),
      payload: { token },
    });
    expect(accRes.statusCode).toBe(200);

    // Owner cannot update viewer's preferences; each updates their own
    const ownerPut = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: { navMode: "full", themeOverride: "terminal" },
    });
    expect(ownerPut.statusCode).toBe(200);

    // Viewer CAN update their own UI preferences (despite read-only role on workspace ledger)
    const viewerPut = await app.inject({
      method: "PUT",
      url: "/api/v1/user/preferences",
      headers: authHeaders(viewer, {
        "content-type": "application/json",
        "x-workspace-id": hhWsId,
      }),
      payload: {
        navMode: "simple",
        motionMode: "off",
        themeOverride: "organic",
        tresoMuted: true,
      },
    });
    expect(viewerPut.statusCode).toBe(200);
    const viewerPrefs = viewerPut.json() as Record<string, unknown>;
    expect(viewerPrefs.navMode).toBe("simple");
    expect(viewerPrefs.motionMode).toBe("off");
    expect(viewerPrefs.theme).toBe("organic");
    expect(viewerPrefs.tresoMuted).toBe(true);

    // Verify Owner's row was untouched by Viewer's update
    const ownerGet = await app.inject({
      method: "GET",
      url: "/api/v1/user/preferences",
      headers: authHeaders(owner, { "x-workspace-id": hhWsId }),
    });
    expect(ownerGet.statusCode).toBe(200);
    const ownerPrefs = ownerGet.json() as Record<string, unknown>;
    expect(ownerPrefs.navMode).toBe("full");
    expect(ownerPrefs.theme).toBe("terminal");
    expect(ownerPrefs.tresoMuted).toBe(false);
  });

  it("explicitly excludes public.user_ui_preferences from financial export and keeps OpenAPI in sync", async () => {
    expect(EXPORT_EXCLUDED_TABLES["public.user_ui_preferences"]).toBeTruthy();

    const committedOpenApi = await fs.readFile(
      path.resolve("packages/contracts/openapi.json"),
      "utf8",
    );
    expect(committedOpenApi).toBe(serializeOpenApiDocument());
  });
});
