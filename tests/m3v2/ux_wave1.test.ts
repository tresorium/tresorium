import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ModuleKey } from "../../packages/core/src/index.js";
import {
  detectBrowserLocale,
  detectShortcutPlatform,
  formatShortcut,
} from "../../apps/web/src/lib/detectBrowserLocale.js";
import {
  hasCountryPackForCode,
  resolveFrontendPresetModules,
} from "../../apps/web/src/lib/onboardingPresets.js";
import { parseTransactionsFilter } from "../../apps/web/src/lib/quickEntryFilter.js";
import { buildNavigationModel } from "../../apps/web/src/lib/navConfig.js";
import {
  UI_LOCALE_OPTIONS,
  formatUiLocaleOptionText,
} from "../../packages/ui/src/localeOptions.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const ALL_RELEASED_MODULES = new Set<ModuleKey>([
  "budgets",
  "goals",
  "investments_net_worth",
  "household",
  "receipts_invoices",
  "subscriptions_cards",
  "country_packs",
  "business",
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "personal_inflation",
  "emergency_vault",
  "family_allowances",
]);

describe("UX Audit Wave 1 (Shell, Auth, Onboarding, Day-0 & Destructive Safety)", () => {
  describe("Pillar 1: Locale detection, shortcut formatting & Onboarding preset sync", () => {
    it("detectBrowserLocale resolves regional tags, zh scripts, pt variants, and falls back to en without browser storage", () => {
      expect(detectBrowserLocale(["pl-PL", "en-US"])).toBe("pl");
      expect(detectBrowserLocale(["de-AT", "en"])).toBe("de");
      expect(detectBrowserLocale(["zh-HK"])).toBe("zh-TW");
      expect(detectBrowserLocale(["zh-Hant-TW"])).toBe("zh-TW");
      expect(detectBrowserLocale(["zh-CN"])).toBe("zh-CN");
      expect(detectBrowserLocale(["zh"])).toBe("zh-CN");
      expect(detectBrowserLocale(["pt-PT"])).toBe("pt-BR");
      expect(detectBrowserLocale(["xx-YY", "fr-FR"])).toBe("fr");
      expect(detectBrowserLocale(["xx-YY"])).toBe("en");
      expect(detectBrowserLocale([], "pl-PL")).toBe("pl");
      expect(detectBrowserLocale([], "unknown")).toBe("en");

      const src = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/lib/detectBrowserLocale.ts"),
        "utf8",
      );
      expect(src).not.toMatch(/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/i);
    });

    it("detectShortcutPlatform and formatShortcut render ⌘ on Apple platforms and Ctrl+ elsewhere", () => {
      expect(detectShortcutPlatform("MacIntel")).toBe("mac");
      expect(detectShortcutPlatform("iPhone")).toBe("mac");
      expect(detectShortcutPlatform("Linux x86_64")).toBe("other");
      expect(detectShortcutPlatform("Win32")).toBe("other");
      expect(formatShortcut("K", "mac")).toBe("⌘K");
      expect(formatShortcut("K", "other")).toBe("Ctrl+K");
      expect(formatShortcut("J", "other")).toBe("Ctrl+J");
    });

    it("formatUiLocaleOptionText prevents raw tofu boxes when non-Latin scripts lack glyph support", () => {
      const nonLatin = UI_LOCALE_OPTIONS.filter((o) => o.nonLatinScript);
      expect(nonLatin.map((o) => o.id)).toEqual(
        expect.arrayContaining(["zh-CN", "zh-TW", "ja", "ko", "hi"]),
      );
      for (const opt of UI_LOCALE_OPTIONS) {
        expect(opt.latinName.trim().length).toBeGreaterThan(0);
      }
      const ja = UI_LOCALE_OPTIONS.find((o) => o.id === "ja")!;
      // In Node test runtime (no canvas), non-Latin falls back safely to Latin + code (never blank tofu)
      expect(formatUiLocaleOptionText(ja, false)).toBe("Japanese (ja)");
      expect(formatUiLocaleOptionText(ja, true)).toBe("Japanese (ja)");
      const pl = UI_LOCALE_OPTIONS.find((o) => o.id === "pl")!;
      expect(formatUiLocaleOptionText(pl, false)).toBe("Polski");
      expect(formatUiLocaleOptionText(pl, true)).toBe("Polski (pl)");
    });

    it("resolveFrontendPresetModules keeps preset cards and life-goal cards in sync for personal & business workspaces", () => {
      expect(hasCountryPackForCode("PL")).toBe(true);
      expect(hasCountryPackForCode("US")).toBe(false);

      expect(
        resolveFrontendPresetModules("simple", "PL", "personal", ALL_RELEASED_MODULES),
      ).toEqual(["budgets", "country_packs"]);
      expect(
        resolveFrontendPresetModules("simple", "US", "personal", ALL_RELEASED_MODULES),
      ).toEqual(["budgets"]);
      expect(
        resolveFrontendPresetModules("standard", "PL", "personal", ALL_RELEASED_MODULES),
      ).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "country_packs",
      ]);
      expect(
        resolveFrontendPresetModules("full", "PL", "personal", ALL_RELEASED_MODULES),
      ).toEqual([
        "budgets",
        "goals",
        "subscriptions_cards",
        "receipts_invoices",
        "investments_net_worth",
        "household",
        "country_packs",
      ]);
      expect(
        resolveFrontendPresetModules("full", "PL", "business", ALL_RELEASED_MODULES),
      ).not.toContain("household");
      expect(
        resolveFrontendPresetModules("full", "PL", "business", ALL_RELEASED_MODULES),
      ).toContain("business");
    });
  });

  describe("Pillar 2: AppShell, Drawer Focus Trap, Subgroups, Tokens & Cmd+K Query", () => {
    it("organizes Simple-mode More items into structured subgroups instead of a flat list", () => {
      const model = buildNavigationModel({
        navMode: "simple",
        workspaceKind: "personal",
        enabledModules: [...ALL_RELEASED_MODULES],
        onboardingCompleted: true,
      });
      const moreGroup = model.groups.find((g) => g.key === "more");
      expect(moreGroup).toBeDefined();
      expect(moreGroup!.items.length).toBeGreaterThan(4);

      const subgroups = new Set(moreGroup!.items.map((item) => item.subgroup));
      expect(subgroups.has("daily")).toBe(true);
      expect(subgroups.has("planning")).toBe(true);
      expect(subgroups.has("wealth")).toBe(true);
      expect(subgroups.has("system")).toBe(true);
      for (const item of moreGroup!.items) {
        expect(item.subgroup).toBeTruthy();
        expect(item.subgroupLabelKey).toBeTruthy();
      }
    });

    it("parseTransactionsFilter parses ?q=, ?txId=, and ?accountId= for Cmd+K and Day-0 return flows", () => {
      const txId = "11111111-2222-4333-8444-555555555555";
      const accountId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const parsed = parseTransactionsFilter(
        `?q=Biedronka&txId=${txId}&accountId=${accountId}&kind=expense`,
      );
      expect(parsed.q).toBe("Biedronka");
      expect(parsed.txId).toBe(txId);
      expect(parsed.accountId).toBe(accountId);
      expect(parsed.entryKind).toBe("expense");

      const invalid = parseTransactionsFilter("?q=%20%20&txId=not-a-uuid&accountId=123");
      expect(invalid.q).toBeNull();
      expect(invalid.txId).toBeNull();
      expect(invalid.accountId).toBeNull();
    });

    it("enforces opaque modal background, high-contrast dark input borders, FAB tokens, and accessible AppShell drawer/links", () => {
      const tokensCss = fs.readFileSync(
        path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
        "utf8",
      );
      expect(tokensCss).toContain("--tr-input-border:");
      expect(tokensCss).toContain("--tr-dialog-bg:");
      expect(tokensCss).toContain("overscroll-behavior: contain;");

      const dialogBlock = tokensCss.match(/\.tr-dialog-content\s*\{[\s\S]*?\}/);
      expect(dialogBlock).not.toBeNull();
      expect(dialogBlock![0]).toContain("var(--tr-dialog-bg)");
      expect(dialogBlock![0]).not.toContain("backdrop-filter");

      const fabBlock = tokensCss.match(/\.tr-dock-fab\s*\{[\s\S]*?\}/);
      expect(fabBlock).not.toBeNull();
      expect(fabBlock![0]).toContain("var(--tr-cta-bg)");

      const controlsTsx = fs.readFileSync(
        path.join(REPO_ROOT, "packages/ui/src/Controls.tsx"),
        "utf8",
      );
      expect(controlsTsx).toContain('role="dialog"');
      expect(controlsTsx).toContain('aria-modal="true"');
      expect(controlsTsx).toContain('href={item.href}');
      expect(controlsTsx).toContain("draftLocale");
      expect(controlsTsx).not.toMatch(/style=\{\{/);
    });
  });

  describe("Pillar 3 & 4: ConfirmDestructiveDialog coverage across all 11 screens & Day-0 invariants", () => {
    it("wires ConfirmDestructiveDialog into all 11 destructive flows and fixes broken Security warning tokens", () => {
      const destructiveScreens = [
        "apps/web/src/features/Budgets.tsx",
        "apps/web/src/features/Rules.tsx",
        "apps/web/src/features/QuickEntry.tsx",
        "apps/web/src/features/Accounts.tsx",
        "apps/web/src/features/Inbox.tsx",
        "apps/web/src/features/Projects.tsx",
        "apps/web/src/features/Retirement.tsx",
        "apps/web/src/features/EnergyLog.tsx",
        "apps/web/src/features/Security.tsx",
        "apps/web/src/features/Methods.tsx",
        "apps/web/src/features/Contracts.tsx",
      ];
      for (const rel of destructiveScreens) {
        const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
        expect(src, `${rel} must use ConfirmDestructiveDialog`).toContain(
          "<ConfirmDestructiveDialog",
        );
      }

      const securitySrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/Security.tsx"),
        "utf8",
      );
      expect(securitySrc).not.toContain("--tr-warning-soft");
      expect(securitySrc).not.toContain("--tr-warning-fg");

      const wealthSrc = fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/features/WealthHub.tsx"),
        "utf8",
      );
      expect(wealthSrc).toMatch(/<h1[\s>]/);
      expect(wealthSrc).toContain('data-testid="wealth-hub-day0"');
    });

    it("guards CLS observer against non-Element #text nodes in visual-matrix.spec.ts", () => {
      const specSrc = fs.readFileSync(
        path.join(REPO_ROOT, "tests/e2e/visual-matrix.spec.ts"),
        "utf8",
      );
      expect(specSrc).toContain('if (!el || !el.tagName) return "text";');
    });
  });
});
