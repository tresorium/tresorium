import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  __setPlBundleLoaderForTest,
  changeUiLocale,
  ensureNamespacesLoaded,
  getFormattingLocale,
  i18n as webI18n,
} from "../../apps/web/src/i18n.js";
import {
  LOCALE_NAMESPACES,
  SUPPORTED_LOCALES,
  type UiLocaleId,
} from "../../apps/web/src/locales/manifest.js";
import { enabled } from "../../packages/core/src/modules.js";
import {
  getDefaultMigrationsDir,
  getExpectedMigrationVersions,
  loadMigrationFiles,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { formatMoney } from "../../packages/ui/src/formatMoney.js";
import { loadWebLocaleBundle, loadWebLocaleNamespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function normalizeSpaces(value: string): string {
  return value.replace(/[\u00A0\u202F]/g, " ");
}

function flattenKeys(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [childKey, childVal] of flattenKeys(
        v as Record<string, unknown>,
        fullKey,
      )) {
        out.set(childKey, childVal);
      }
    } else if (typeof v === "string") {
      out.set(fullKey, v);
    } else {
      throw new Error(`Unexpected non-string i18n value at ${fullKey}`);
    }
  }
  return out;
}

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("M1-08 · formatMoney precision & i18n parity", () => {
  it("formats arbitrarily large bigint values without IEEE-754 precision loss across currencies and locales", () => {
    // 9007199254740993n > Number.MAX_SAFE_INTEGER (9007199254740991)
    const hugePl = normalizeSpaces(
      formatMoney({ minor: 9007199254740993n, currency: "PLN" }, "pl-PL"),
    );
    expect(hugePl).toContain("90 071 992 547 409,93");
    expect(hugePl).toContain("zł");

    const hugeEn = normalizeSpaces(
      formatMoney({ minor: 9007199254740993n, currency: "PLN" }, "en-US"),
    );
    expect(hugeEn).toContain("90,071,992,547,409.93");
    expect(hugeEn).toContain("PLN");

    const negPl = normalizeSpaces(
      formatMoney({ minor: -64200n, currency: "PLN" }, "pl-PL"),
    );
    expect(negPl).toBe("-642,00 zł");

    const negHugeUsd = normalizeSpaces(
      formatMoney({ minor: -9007199254740993n, currency: "USD" }, "en-US"),
    );
    expect(negHugeUsd).toBe("-$90,071,992,547,409.93");

    const zeroPl = normalizeSpaces(
      formatMoney({ minor: 0n, currency: "PLN" }, "pl-PL"),
    );
    expect(zeroPl).toBe("0,00 zł");

    // 0-decimal currency (JPY)
    const jpy = normalizeSpaces(
      formatMoney({ minor: 12345n, currency: "JPY" }, "en-US"),
    );
    expect(jpy).toBe("¥12,345");

    // 3-decimal currency (KWD)
    const kwd = normalizeSpaces(
      formatMoney({ minor: 123456n, currency: "KWD" }, "en-US"),
    );
    expect(kwd).toBe("KWD 123.456");

    const smallNegKwd = normalizeSpaces(
      formatMoney({ minor: -5n, currency: "KWD" }, "en-US"),
    );
    expect(smallNegKwd).toBe("-KWD 0.005");

    expect(() =>
      formatMoney({ minor: 100n, currency: "INVALID" }, "en-US"),
    ).toThrow(RangeError);
  });

  it("maintains 100% key and interpolation parity across all 22 locales and 24 modular namespaces with authentic scripts", () => {
    const enNamespaces = loadWebLocaleNamespaces("en");
    const enMap = flattenKeys(loadWebLocaleBundle("en"));
    const enKeys = [...enMap.keys()].sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(40);
    expect(SUPPORTED_LOCALES.length).toBe(22);

    const scriptMatchers: Record<Exclude<UiLocaleId, "en">, RegExp> = {
      pl: /[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/,
      "pt-BR": /[ãõçáéíóúâêôàÃÕÇÁÉÍÓÚÂÊÔÀ]/,
      cs: /[ěščřžýáíéůúďťňĚŠČŘŽÝÁÍÉŮÚĎŤŇ]/,
      sk: /[áäčďéíĺľňóôŕšťúýžÁÄČĎÉÍĹĽŇÓÔŔŠŤÚÝŽ]/,
      hu: /[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/,
      ro: /[ăâîșțĂÂÎȘȚ]/,
      uk: /[а-яА-ЯєЄіІїЇґҐ]/,
      de: /[äöüßÄÖÜ]/,
      fr: /[éèêëàâçîïôùûüœÉÈÊËÀÂÇÎÏÔÙÛÜŒ]/,
      es: /[áéíóúüñ¿¡ÁÉÍÓÚÜÑ]/,
      it: /[àèéìòùÀÈÉÌÒÙ]/,
      nl: /\b(Rekeningen|Vermogen|Instellingen|Uitgaven|Belasting)\b/i,
      sv: /[åäöÅÄÖ]/,
      "zh-CN": /[\u4E00-\u9FFF]/,
      "zh-TW": /[帳戶匯檔案資訊設定]/,
      ja: /[\u3040-\u309F\u30A0-\u30FF]/,
      ko: /[\uAC00-\uD7AF]/,
      tr: /[çğıİöşüÇĞÖŞÜ]/,
      hi: /[\u0900-\u097F]/,
      id: /\b(Rekening|Kekayaan|Anggaran|Pengaturan|Transaksi)\b/i,
      vi: /[ăâđêôơưĂÂĐÊÔƠƯ]/,
    };

    const extractTokens = (v: string): string[] =>
      [...new Set(v.match(/\{\{[^}]+\}\}/g) ?? [])].sort();

    for (const locale of SUPPORTED_LOCALES) {
      const namespaces = loadWebLocaleNamespaces(locale);
      for (const ns of LOCALE_NAMESPACES) {
        const nsEnKeys = [...flattenKeys(enNamespaces[ns]).keys()].sort();
        const nsLocKeys = [...flattenKeys(namespaces[ns]).keys()].sort();
        expect(
          nsLocKeys,
          `Key parity mismatch in locale "${locale}" namespace "${ns}"`,
        ).toEqual(nsEnKeys);
        expect(nsEnKeys.length, `Empty locale namespace "${ns}"`).toBeGreaterThan(
          0,
        );
      }

      // loadWebLocaleBundle throws on any duplicate leaf key across namespaces
      const locMap = flattenKeys(loadWebLocaleBundle(locale));
      expect([...locMap.keys()].sort(), `Bundle key parity mismatch for "${locale}"`).toEqual(
        enKeys,
      );

      for (const [k, v] of locMap.entries()) {
        expect(v.trim().length, `Empty "${locale}" translation for ${k}`).toBeGreaterThan(0);
        expect(v, `Forbidden "OKI Tracker" literal in "${locale}" key ${k}`).not.toMatch(
          /\bOKI Tracker\b/i,
        );
        const enVal = enMap.get(k) ?? "";
        expect(
          extractTokens(v),
          `Interpolation mismatch in "${locale}" key ${k}`,
        ).toEqual(extractTokens(enVal));
      }

      if (locale !== "en") {
        const allText = [...locMap.values()].join(" ");
        expect(
          allText,
          `Expected authentic script/vocabulary for locale "${locale}"`,
        ).toMatch(scriptMatchers[locale]);
      }

      // Verify BCP-47 formatting locale mapping works cleanly with formatMoney
      const fmtLocale = getFormattingLocale(locale);
      const formatted = normalizeSpaces(
        formatMoney({ minor: 123456n, currency: "EUR" }, fmtLocale),
      );
      expect(formatted.length).toBeGreaterThan(0);
    }
  });

  it("lazy-loads feature namespaces on demand and switches cleanly across all 22 locales", async () => {
    try {
      __setPlBundleLoaderForTest(null);
      await changeUiLocale("en");
      expect(webI18n.t("brand.name")).toBe("Tresorium");

      await ensureNamespacesLoaded(["portfolio", "pl", "oki", "business"]);
      expect(webI18n.t("bonds.title")).not.toBe("bonds.title");
      expect(webI18n.t("portfolio.title")).not.toBe("portfolio.title");
      expect(webI18n.t("oki.title")).not.toMatch(/OKI Tracker/i);

      const expectedWealthNav: Partial<Record<UiLocaleId, RegExp>> = {
        pl: /Majątek/,
        de: /Vermögen/,
        uk: /[а-яА-ЯєЄіІїЇґҐ]/,
        "zh-CN": /[\u4E00-\u9FFF]/,
        "zh-TW": /[\u4E00-\u9FFF]/,
        ja: /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/,
        ko: /[\uAC00-\uD7AF]/,
        tr: /[çğıİöşüÇĞÖŞÜ]|Varlık|Servet/i,
        hi: /[\u0900-\u097F]/,
        id: /Kekayaan|Aset/i,
        vi: /[ăâđêôơưĂÂĐÊÔƠƯ]|Tài sản/i,
      };

      for (const locale of SUPPORTED_LOCALES) {
        const switched = await changeUiLocale(locale);
        expect(switched, `Failed to switch UI locale to "${locale}"`).toBe(true);
        expect(webI18n.language).toBe(locale);
        expect(webI18n.t("brand.name")).toBe("Tresorium");
        expect(webI18n.t("nav.groups.wealth")).not.toBe("nav.groups.wealth");
        expect(webI18n.t("portfolio.title")).not.toBe("portfolio.title");
        expect(webI18n.t("oki.title")).not.toBe("oki.title");
        expect(webI18n.t("oki.title")).not.toMatch(/OKI Tracker/i);
        expect(webI18n.t("business.title")).not.toBe("business.title");
        const matcher = expectedWealthNav[locale];
        if (matcher) {
          expect(webI18n.t("nav.groups.wealth")).toMatch(matcher);
        }
      }

      // Loading a new namespace while in a non-EN locale loads that locale directly
      await changeUiLocale("de");
      await ensureNamespacesLoaded(["wealth"]);
      expect(webI18n.t("metals.title")).not.toBe("metals.title");
    } finally {
      __setPlBundleLoaderForTest(null);
      await changeUiLocale("en");
    }
  });

  it("defines single-source-of-truth dark token sets shared by explicit dark and resolved system dark across all 6 themes (zero @media duplication)", async () => {
    const cssPath = path.resolve(
      process.cwd(),
      "packages/ui/src/tokens.css",
    );
    const css = await fs.readFile(cssPath, "utf8");

    // System dark resolves at runtime via applyDocumentAppearance(data-resolved-color-mode)
    expect(css).not.toContain("@media (prefers-color-scheme: dark)");

    const parseDeclarations = (block: string): Record<string, string> => {
      const decls: Record<string, string> = {};
      for (const line of block.split(";")) {
        const cleaned = line.replace(/\/\*[\s\S]*?\*\//g, "").trim();
        if (!cleaned) continue;
        const colon = cleaned.indexOf(":");
        if (colon <= 0) continue;
        const prop = cleaned.slice(0, colon).trim();
        const val = cleaned.slice(colon + 1).trim();
        decls[prop] = val;
      }
      return decls;
    };

    const extractDarkThemeBlock = (
      source: string,
      theme: string,
    ): Record<string, string> => {
      const re = new RegExp(
        `\\[data-theme="${theme}"\\]\\[data-color-mode="dark"\\],\\s*\\[data-theme="${theme}"\\]\\[data-resolved-color-mode="dark"\\]\\s*\\{([^}]*)\\}`,
      );
      const match = re.exec(source);
      expect(
        match,
        `Missing unified dark + resolved-dark block for [data-theme="${theme}"]`,
      ).not.toBeNull();
      return parseDeclarations(match![1]!);
    };

    const requiredDarkTokens = [
      "color-scheme",
      "--tr-bg",
      "--tr-bg-ambient",
      "--tr-surface",
      "--tr-surface-2",
      "--tr-surface-elevated",
      "--tr-border",
      "--tr-border-strong",
      "--tr-fg",
      "--tr-fg-muted",
      "--tr-fg-subtle",
      "--tr-accent",
      "--tr-accent-hover",
      "--tr-accent-fg",
      "--tr-accent-soft",
      "--tr-accent-soft-fg",
      "--tr-cta-bg",
      "--tr-cta-fg",
      "--tr-card-grad",
      "--tr-success",
      "--tr-success-soft",
      "--tr-success-fg",
      "--tr-warn",
      "--tr-warn-soft",
      "--tr-warn-fg",
      "--tr-danger",
      "--tr-danger-soft",
      "--tr-danger-fg",
      "--tr-ring",
      "--tr-shadow",
      "--tr-shadow-lg",
    ] as const;

    const themes = [
      "emerald",
      "cobalt",
      "swiss",
      "nordic",
      "terminal",
      "organic",
    ] as const;

    for (const theme of themes) {
      const darkTokens = extractDarkThemeBlock(css, theme);
      for (const token of requiredDarkTokens) {
        expect(
          darkTokens[token],
          `${theme} dark block missing ${token}`,
        ).toBeTruthy();
      }
    }
  });
});

describe("M1-08 · /api/v1/preferences API, presets, idempotency, RBAC & 006 upgrade", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  const origin = "http://localhost:3108";

  async function signUpSession(name: string): Promise<{
    userId: string;
    cookie: string;
    csrfToken: string;
  }> {
    const email = `prefs-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `PrefsPass!-${crypto.randomBytes(6).toString("hex")}`;

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin,
        "content-type": "application/json",
      },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const body = signUpRes.json() as { user: { id: string } };

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: {
        cookie: toCookieHeader(jar),
      },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    return {
      userId: body.user.id,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool: db.createPool(authUrl),
        bootstrapDb: db.createPool(bootstrapUrl),
        auditDb: db.createPool(auditUrl),
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  });

  it("returns Emerald Neo defaults on a new workspace and applies simple/standard/full/custom presets with enabled(tx, key) integration", async () => {
    const owner = await signUpSession("Owner Prefs");

    const initialRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: owner.cookie },
    });
    expect(initialRes.statusCode).toBe(200);
    const initial = initialRes.json();
    expect(initial.theme).toBe("emerald");
    expect(initial.colorMode).toBe("system");
    expect(initial.layout).toBe("sidebar");
    expect(initial.locale).toBe("en");
    expect(initial.country).toBe("PL");
    expect(initial.countryPack).toBeNull();
    expect(initial.onboardingCompleted).toBe(false);
    expect(initial.enabledModules).toEqual([]);

    // Simple preset + PL -> ["budgets", "country_packs"] + pack "pl"
    const simplePlRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-simple-pl",
        "content-type": "application/json",
      },
      payload: {
        locale: "pl",
        country: "pl",
        timezone: "Europe/Warsaw",
        baseCurrency: "pln",
        preset: "simple",
        theme: "emerald",
        colorMode: "light",
        layout: "sidebar",
        onboardingCompleted: true,
      },
    });
    expect(simplePlRes.statusCode).toBe(200);
    const simplePl = simplePlRes.json();
    expect(simplePl.country).toBe("PL");
    expect(simplePl.baseCurrency).toBe("PLN");
    expect(simplePl.countryPack).toBe("pl");
    expect(simplePl.enabledModules).toEqual(["budgets", "country_packs"]);
    expect(simplePl.onboardingCompleted).toBe(true);

    // Verify M1-07 enabled(tx, key) reads exact persisted state
    await withScope(
      {
        workspace_id: simplePl.workspaceId,
        user_id: owner.userId,
        role: "owner",
      },
      async (tx) => {
        expect(await enabled(tx, "budgets")).toBe(true);
        expect(await enabled(tx, "country_packs")).toBe(true);
        expect(await enabled(tx, "goals")).toBe(false);
        expect(await enabled(tx, "ai_assistant")).toBe(false);
      },
      { pool: appPool },
    );

    // Simple preset + US -> ["budgets"], countryPack null
    const simpleUsRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-simple-us",
        "content-type": "application/json",
      },
      payload: {
        country: "US",
        timezone: "America/New_York",
        baseCurrency: "USD",
        preset: "simple",
      },
    });
    expect(simpleUsRes.statusCode).toBe(200);
    expect(simpleUsRes.json().enabledModules).toEqual(["budgets"]);
    expect(simpleUsRes.json().countryPack).toBeNull();

    // Standard preset
    const stdRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-standard",
        "content-type": "application/json",
      },
      payload: {
        country: "PL",
        preset: "standard",
      },
    });
    expect(stdRes.statusCode).toBe(200);
    expect(stdRes.json().enabledModules).toEqual([
      "budgets",
      "goals",
      "subscriptions_cards",
      "receipts_invoices",
      "country_packs",
    ]);
    expect(stdRes.json().countryPack).toBe("pl");

    // Full preset -> all core modules, keeping ai_assistant opt-in (excluded!)
    const fullRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-full",
        "content-type": "application/json",
      },
      payload: {
        preset: "full",
      },
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json().enabledModules).toEqual([
      "budgets",
      "goals",
      "subscriptions_cards",
      "receipts_invoices",
      "investments_net_worth",
      "household",
      "country_packs",
    ]);
    expect(fullRes.json().enabledModules).not.toContain("ai_assistant");

    // Custom preset with explicit opt-in ai_assistant + Cobalt dark top-nav
    const customRes = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-custom",
        "content-type": "application/json",
      },
      payload: {
        preset: "custom",
        enabledModules: ["budgets", "investments_net_worth", "ai_assistant"],
        theme: "cobalt",
        colorMode: "dark",
        layout: "top-nav",
      },
    });
    expect(customRes.statusCode).toBe(200);
    const custom = customRes.json();
    expect(custom.enabledModules).toEqual([
      "budgets",
      "investments_net_worth",
      "ai_assistant",
    ]);
    expect(custom.countryPack).toBeNull();
    expect(custom.theme).toBe("cobalt");
    expect(custom.colorMode).toBe("dark");
    expect(custom.layout).toBe("top-nav");
  });

  it("enforces strict 422 validation, Idempotency-Key replay, and 409 conflict", async () => {
    const owner = await signUpSession("Validation User");

    // Missing Idempotency-Key -> 422
    const missingKey = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "content-type": "application/json",
      },
      payload: { theme: "swiss" },
    });
    expect(missingKey.statusCode).toBe(422);
    expect(missingKey.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    const invalidPayloads: Array<Record<string, unknown>> = [
      { timezone: "Mars/Olympus" },
      { baseCurrency: "ZZZ" },
      { theme: "neon-vaporwave" },
      { country: "POL" },
      { preset: "custom" },
      { preset: "custom", enabledModules: ["nonexistent_module"] },
      { preset: "simple", enabledModules: ["budgets"] },
      { unknownExtraField: true },
    ];

    for (let i = 0; i < invalidPayloads.length; i++) {
      const res = await app.inject({
        method: "PUT",
        url: "/api/v1/preferences",
        headers: {
          origin,
          cookie: owner.cookie,
          "x-csrf-token": owner.csrfToken,
          "idempotency-key": `invalid-case-${i}`,
          "content-type": "application/json",
        },
        payload: invalidPayloads[i],
      });
      expect(res.statusCode, `Payload #${i} should be 422`).toBe(422);
    }

    // Valid write followed by exact replay -> 200 with idempotency-replayed: true & identical revision
    const first = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-idemp-key-1",
        "content-type": "application/json",
      },
      payload: { theme: "swiss", colorMode: "dark" },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers["idempotency-replayed"]).toBeUndefined();

    const replay = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-idemp-key-1",
        "content-type": "application/json",
      },
      payload: { theme: "swiss", colorMode: "dark" },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect(replay.json().revision).toBe(first.json().revision);

    // Same key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrfToken,
        "idempotency-key": "prefs-idemp-key-1",
        "content-type": "application/json",
      },
      payload: { theme: "nordic", colorMode: "light" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("allows members/viewers to GET workspace preferences but blocks PUT with 403", async () => {
    const owner = await signUpSession("Workspace Owner");
    const member = await signUpSession("Workspace Member");

    const ownerPrefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: owner.cookie },
    });
    const workspaceId = ownerPrefsRes.json().workspaceId as string;

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
      [workspaceId, member.userId],
    );

    const memberGet = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: {
        cookie: member.cookie,
        "x-workspace-id": workspaceId,
      },
    });
    expect(memberGet.statusCode).toBe(200);
    expect(memberGet.json().workspaceId).toBe(workspaceId);

    const memberPut = await app.inject({
      method: "PUT",
      url: "/api/v1/preferences",
      headers: {
        origin,
        cookie: member.cookie,
        "x-csrf-token": member.csrfToken,
        "x-workspace-id": workspaceId,
        "idempotency-key": "member-forbidden-put",
        "content-type": "application/json",
      },
      payload: { theme: "terminal" },
    });
    expect(memberPut.statusCode).toBe(403);
  });

  it("upgrades cleanly from migrations 001..005 to 006_preferences.sql preserving existing workspace rows", async () => {
    const upgradeDbUrl = await db.createFreshDatabase();
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-006-upgrade-"),
    );

    try {
      const allMigrations = await loadMigrationFiles(getDefaultMigrationsDir());
      const pre006 = allMigrations.filter((m) => m.version <= 5);
      expect(pre006.map((m) => m.version)).toEqual([1, 2, 3, 4, 5]);

      for (const m of pre006) {
        await fs.copyFile(m.filePath, path.join(tmpDir, m.name));
      }

      // Apply 001..005
      const initialMig = await migrate({
        connectionString: upgradeDbUrl,
        migrationsDir: tmpDir,
      });
      expect(initialMig.appliedVersions).toEqual([1, 2, 3, 4, 5]);

      // Provision a workspace prior to 006
      const preBootstrapUrl = await db.createRestrictedLoginUrl(
        ["tresorium_bootstrap"],
        upgradeDbUrl,
      );
      const preBootstrapPool = db.createPool(preBootstrapUrl);
      const userId = crypto.randomUUID();
      const provisioned = await provision(userId, {
        db: preBootstrapPool,
        baseCurrency: "EUR",
        timezone: "Europe/Berlin",
        country: "DE",
      });

      // Upgrade in place to 006 (and any later migrations)
      const upgraded = await migrate({ connectionString: upgradeDbUrl });
      expect(upgraded.appliedVersions).toEqual(
        await getExpectedMigrationVersions(),
      );
      expect(upgraded.appliedVersions).toContain(6);

      // Verify pre-upgrade row survived and defaulted ui_preferences to '{}'
      const upAdmin = db.createPool(upgradeDbUrl);
      const checkRow = await upAdmin.query<{
        country: string;
        base_currency: string;
        ui_preferences: Record<string, unknown>;
      }>(
        `SELECT country, base_currency, ui_preferences
         FROM public.workspaces
         WHERE id = $1::uuid`,
        [provisioned.workspace_id],
      );
      expect(checkRow.rows[0]).toEqual({
        country: "DE",
        base_currency: "EUR",
        ui_preferences: {},
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
