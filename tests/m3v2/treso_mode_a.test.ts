import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createAccount } from "../../apps/api/src/accounts.js";
import { createHouseholdWorkspace } from "../../apps/api/src/household.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { PostTresoCommandResponseSchema } from "../../packages/contracts/src/http.js";
import { setEnabledModules } from "../../packages/core/src/modules.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase } from "../pg.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const ALL_22_LOCALES = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;

const POSES = ["calm", "wave", "happy", "thinking", "pointing", "in-shell"] as const;

describe("Task 15: Treso Mode A (0-AI), 6-Pose Asset Pipeline & Privacy Mode (in-shell)", () => {
  it("ships all 6 verified Treso poses as valid WebP and PNG files in apps/web/public/brand/treso/", () => {
    const dir = path.join(REPO_ROOT, "apps/web/public/brand/treso");
    for (const pose of POSES) {
      const webpPath = path.join(dir, `${pose}.webp`);
      const pngPath = path.join(dir, `${pose}.png`);
      expect(fs.existsSync(webpPath), `Missing ${pose}.webp`).toBe(true);
      expect(fs.existsSync(pngPath), `Missing ${pose}.png`).toBe(true);

      const webpBuf = fs.readFileSync(webpPath);
      expect(webpBuf.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(webpBuf.subarray(8, 12).toString("ascii")).toBe("WEBP");
      expect(webpBuf.length).toBeGreaterThan(1024);

      const pngBuf = fs.readFileSync(pngPath);
      expect(Array.from(pngBuf.subarray(0, 8))).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      expect(pngBuf.length).toBeGreaterThan(1024);
    }
  });

  it("selectTips is pure, deterministic, prioritizes matching screen & signals, respects dismissedTipIds, and rejects non-allowlisted action URLs", async () => {
    const { selectTips, searchCatalogTips, isAllowlistedTresoPath } = await import(
      "../../apps/web/src/treso/selectTips.js"
    );

    expect(isAllowlistedTresoPath("/retirement")).toBe(true);
    expect(isAllowlistedTresoPath("/transactions?kind=income")).toBe(true);
    expect(isAllowlistedTresoPath("https://evil.example")).toBe(false);
    expect(isAllowlistedTresoPath("//evil.example")).toBe(false);
    expect(isAllowlistedTresoPath("javascript:alert(1)")).toBe(false);
    expect(isAllowlistedTresoPath("/api/v1/export")).toBe(false);

    const catalog = {
      locale: "pl",
      version: "1",
      tips: [
        {
          id: "global-cmdk",
          screenIds: ["*"],
          priority: 10,
          title: "Szybka nawigacja ⌘K",
          body: "Wciśnij Cmd/Ctrl+K.",
          keywords: ["szukaj", "skrót"],
        },
        {
          id: "ret-overview",
          screenIds: ["retirement"],
          priority: 20,
          title: "Limity IKE i IKZE",
          body: "Każdy rok ma osobny limit.",
          action: { label: "Otwórz", path: "/retirement" },
          keywords: ["ike", "ikze"],
        },
        {
          id: "ret-ppk-payroll",
          screenIds: ["retirement"],
          requiredSignals: ["missing_payroll"],
          priority: 30,
          title: "Jak działa PPK?",
          body: "PPK zależy od wynagrodzenia brutto.",
          keywords: ["ppk", "pensja"],
        },
        {
          id: "bad-link-tip",
          screenIds: ["retirement"],
          priority: 99,
          title: "Unsafe",
          body: "Should be dropped",
          action: { label: "Bad", path: "https://evil.example/steal" },
        },
      ],
    };

    const withSignal = selectTips(
      "retirement",
      new Set(["missing_payroll"]),
      catalog,
      new Set(),
    );
    expect(withSignal.map((t) => t.id)).toEqual([
      "ret-ppk-payroll",
      "ret-overview",
      "global-cmdk",
    ]);

    // Deterministic repeated invocation
    const repeat = selectTips(
      "retirement",
      new Set(["missing_payroll"]),
      catalog,
      new Set(),
    );
    expect(repeat.map((t) => t.id)).toEqual(withSignal.map((t) => t.id));

    // Respects dismissedTipIds
    const dismissed = selectTips(
      "retirement",
      new Set(["missing_payroll"]),
      catalog,
      new Set(["ret-ppk-payroll"]),
    );
    expect(dismissed.map((t) => t.id)).toEqual(["ret-overview", "global-cmdk"]);

    // Without signal, signal-gated tip is omitted
    const noSignal = selectTips("retirement", new Set(), catalog, new Set());
    expect(noSignal.map((t) => t.id)).toEqual(["ret-overview", "global-cmdk"]);

    // Local search matches keywords & body
    const found = searchCatalogTips("pensja", catalog, new Set());
    expect(found.map((t) => t.id)).toEqual(["ret-ppk-payroll"]);
  });

  it("enforces Anti-Clippy contract (never auto-opens, never smiles on fatal error) and ephemeral Privacy Mode (in-shell, zero localStorage/sessionStorage)", async () => {
    const { resolveTresoPose } = await import(
      "../../apps/web/src/treso/privacyLogic.js"
    );
    expect(resolveTresoPose("calm", false)).toBe("calm");
    expect(resolveTresoPose("happy", true)).toBe("in-shell");
    expect(resolveTresoPose("wave", true)).toBe("in-shell");

    const privacySrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/PrivacyModeContext.tsx"),
      "utf8",
    );
    expect(privacySrc).not.toContain("localStorage");
    expect(privacySrc).not.toContain("sessionStorage");
    expect(privacySrc).toContain("subscribeSessionClear");
    expect(privacySrc).toContain("subscribeSessionUserChange");
    expect(privacySrc).toContain("privacyMode");

    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    expect(drawerSrc).toContain("tr-treso-drawer");
    expect(drawerSrc).toContain('aria-modal="false"');
    expect(drawerSrc).toContain("treso-upgrade-card");
    expect(drawerSrc).toContain("treso-mute-toggle");
    expect(drawerSrc).toContain("treso-search-input");
    expect(drawerSrc).not.toContain("style={{");

    const controlsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/Controls.tsx"),
      "utf8",
    );
    // StatePanel must NEVER render mascot illustration on error state
    expect(controlsSrc).toContain("illustration && !isError");
  });

  it("ships lazy domain-split Mode A help catalogs for all 22 locales with valid schema and wires SW neutral precache", async () => {
    const {
      TRESO_CATALOG_DOMAINS,
      TIP_IDS_BY_DOMAIN,
      TIP_METADATA_LIST,
      hydrateLocalizedTip,
    } = await import("../../apps/web/src/treso/catalog/tipMetadata.js");
    const stringsRoot = path.join(REPO_ROOT, "apps/web/src/treso/catalog/strings");
    expect(TIP_METADATA_LIST.length).toBeGreaterThanOrEqual(118);

    for (const locale of ALL_22_LOCALES) {
      const locDir = path.join(stringsRoot, locale);
      expect(fs.existsSync(locDir), `Missing Treso strings dir for ${locale}`).toBe(true);
      let tipCount = 0;
      for (const domain of TRESO_CATALOG_DOMAINS) {
        const p = path.join(locDir, `${domain}.json`);
        expect(fs.existsSync(p), `Missing Treso domain ${locale}/${domain}.json`).toBe(true);
        const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<
          string,
          { title: string; body: string; actionLabel?: string; keywords: string[] }
        >;
        expect(Object.keys(parsed).sort()).toEqual([...TIP_IDS_BY_DOMAIN[domain]].sort());
        for (const [id, entry] of Object.entries(parsed)) {
          expect(id.length).toBeGreaterThan(0);
          expect(entry.title.trim().length).toBeGreaterThan(0);
          expect(entry.body.trim().length).toBeGreaterThan(0);
          tipCount += 1;
        }
      }
      expect(tipCount).toBe(TIP_METADATA_LIST.length);
      // Spot-check hydration produces full tip with metadata from single TS registry
      const common = JSON.parse(
        fs.readFileSync(path.join(locDir, "common.json"), "utf8"),
      ) as Record<string, { title: string; body: string; keywords: string[] }>;
      const shortcutsMeta = TIP_METADATA_LIST.find((m) => m.id === "global-shortcuts")!;
      const hydrated = hydrateLocalizedTip(shortcutsMeta, common["global-shortcuts"]!);
      expect(hydrated.screenIds).toEqual(["*"]);
      expect(hydrated.desktopOnly).toBe(true);
    }

    const viteSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/vite.config.ts"),
      "utf8",
    );
    expect(viteSrc).toContain("brand/treso");
    const swSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/public/sw.js"),
      "utf8",
    );
    expect(swSrc).toContain("\\/brand\\/treso\\/");
    expect(swSrc).toContain("/api/");
    expect(swSrc).toContain("/auth/");
    expect(swSrc).toContain("/export");

    const builtSwPath = path.join(REPO_ROOT, "apps/web/dist/sw.js");
    if (fs.existsSync(builtSwPath)) {
      const builtSw = fs.readFileSync(builtSwPath, "utf8");
      for (const pose of POSES) {
        expect(builtSw).toContain(`/brand/treso/${pose}.webp`);
      }
    }
  });

  it(
    "POST /api/v1/treso/command end-to-end creates real propose_subscription ('subskrypcja Netflix 49') and propose_manual_valuation ('wycena BTC 380000') proposals with zero outbound network calls",
    async () => {
      const db = await createTestDatabase();
      const adminPool = db.createPool();
      const keyring = createKeyring({
        activeVersion: 1,
        keys: { 1: crypto.randomBytes(32) },
      });
      const origin = "http://localhost:3109";
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      let app: Awaited<ReturnType<typeof buildServer>> | undefined;
      try {
        await migrate({ connectionString: db.connectionString });
        const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
        const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
        const bootstrapUrl = await db.createRestrictedLoginUrl([
          "tresorium_bootstrap",
        ]);
        const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

        const appPool = db.createPool(appUrl);
        const authPool = db.createPool(authUrl);
        const bootstrapPool = db.createPool(bootstrapUrl);
        const auditPool = db.createPool(auditUrl);

        app = await buildServer({
          logger: false,
          rateLimit: false,
          pool: appPool,
          scopePool: appPool,
          workerPool: adminPool,
          verifyMigrations: false,
          keyring,
          authOptions: {
            baseURL: origin,
            trustedOrigins: [origin],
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
        await app.ready();

        const email = `mode-a-${crypto.randomUUID().slice(0, 8)}@example.test`;
        const signUpRes = await app.inject({
          method: "POST",
          url: "/api/auth/sign-up/email",
          headers: { origin },
          payload: {
            name: "Mode A Owner",
            email,
            password: "Str0ng!ModeAPassword2026",
          },
        });
        expect(signUpRes.statusCode, signUpRes.body).toBe(200);
        const cookieMap = new Map<string, string>();
        const collectCookies = (raw: string | string[] | undefined) => {
          if (!raw) return;
          for (const entry of Array.isArray(raw) ? raw : [raw]) {
            const first = entry.split(";")[0]?.trim();
            if (!first) continue;
            const eq = first.indexOf("=");
            if (eq > 0) {
              cookieMap.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
            }
          }
        };
        collectCookies(signUpRes.headers["set-cookie"]);
        const cookieHeader = () =>
          [...cookieMap.entries()]
            .filter(([, v]) => v.length > 0)
            .map(([k, v]) => `${k}=${v}`)
            .join("; ");

        const userId = (signUpRes.json() as { user: { id: string } }).user.id;
        const hh = await createHouseholdWorkspace(
          userId,
          {
            name: "Mode A Workspace",
            country: "PL",
            baseCurrency: "PLN",
            timezone: "Europe/Warsaw",
          },
          { bootstrapDb: bootstrapPool, auditDb: auditPool },
        );

        const csrfRes = await app.inject({
          method: "GET",
          url: "/api/security/csrf",
          headers: { cookie: cookieHeader() },
        });
        expect(csrfRes.statusCode, csrfRes.body).toBe(200);
        collectCookies(csrfRes.headers["set-cookie"]);
        const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

        const switchRes = await app.inject({
          method: "POST",
          url: "/api/v1/workspaces/switch",
          headers: {
            origin,
            cookie: cookieHeader(),
            "x-csrf-token": csrfToken,
          },
          payload: { workspaceId: hh.workspace.id },
        });
        expect(switchRes.statusCode, switchRes.body).toBe(200);
        collectCookies(switchRes.headers["set-cookie"]);

        // Enable subscriptions_cards & investments_net_worth while keeping ai_assistant DISABLED
        await withScope(
          hh.ctx,
          async (tx) => {
            await setEnabledModules(tx, [
              "budgets",
              "goals",
              "subscriptions_cards",
              "investments_net_worth",
            ]);
            await createAccount(tx, hh.ctx, {
              name: "mBank PLN",
              kind: "checking",
              currency: "PLN",
              visibility: "shared",
              openingBalanceMinor: "100000",
              openingBalanceOn: "2026-01-01",
            });
          },
          { pool: appPool },
        );

        const postHeaders = {
          origin,
          cookie: cookieHeader(),
          "x-csrf-token": csrfToken,
          "content-type": "application/json",
        };

        fetchSpy.mockClear();

        // 1. "subskrypcja Netflix 49" -> propose_subscription (sourceMode: "local_command", 0 outbound calls)
        const subRes = await app.inject({
          method: "POST",
          url: "/api/v1/treso/command",
          headers: postHeaders,
          payload: { text: "subskrypcja Netflix 49", view: "all" },
        });
        expect(subRes.statusCode, subRes.body).toBe(200);
        const subParsed = PostTresoCommandResponseSchema.parse(subRes.json());
        expect(subParsed.kind).toBe("proposal");
        if (subParsed.kind === "proposal") {
          expect(subParsed.proposal.proposalKind).toBe("propose_subscription");
          expect(subParsed.proposal.sourceMode).toBe("local_command");
          expect(subParsed.proposal.status).toBe("pending");
          expect(subParsed.proposal.actionPayload?.payee).toBe("Netflix");
          expect(subParsed.proposal.actionPayload?.amountMinor).toBe("4900");
          expect(subParsed.proposal.actionPayload?.currency).toBe("PLN");
          expect(subParsed.proposal.actionPayload?.cadence).toBe("monthly");
        }

        // 2. "wycena BTC 380000" -> propose_manual_valuation (sourceMode: "local_command", 0 outbound calls)
        const valRes = await app.inject({
          method: "POST",
          url: "/api/v1/treso/command",
          headers: postHeaders,
          payload: { text: "wycena BTC 380000", view: "all" },
        });
        expect(valRes.statusCode, valRes.body).toBe(200);
        const valParsed = PostTresoCommandResponseSchema.parse(valRes.json());
        expect(valParsed.kind).toBe("proposal");
        if (valParsed.kind === "proposal") {
          expect(valParsed.proposal.proposalKind).toBe(
            "propose_manual_valuation",
          );
          expect(valParsed.proposal.sourceMode).toBe("local_command");
          expect(valParsed.proposal.status).toBe("pending");
          expect(valParsed.proposal.actionPayload?.kind).toBe("crypto");
          expect(valParsed.proposal.actionPayload?.instrument).toBe(
            "crypto:bitcoin",
          );
          expect(valParsed.proposal.actionPayload?.priceDecimal).toBe("380000");
          expect(valParsed.proposal.actionPayload?.currency).toBe("PLN");
        }

        // Strictly zero outbound network calls during Mode A local command parsing & staging
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
        await app?.close();
        await db.cleanup();
      }
    },
    60_000,
  );
});
