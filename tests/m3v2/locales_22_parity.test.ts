import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const LOCALES_DIR = path.join(REPO_ROOT, "apps/web/src/locales");
const FEATURES_DIR = path.join(REPO_ROOT, "apps/web/src/features");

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

function flattenJson(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenJson(v as Record<string, unknown>, next)) {
        out.set(ck, cv);
      }
    } else if (typeof v === "string") {
      out.set(next, v);
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{\{\s*[a-zA-Z0-9_.]+\s*\}\}/g) ?? [];
  return [...new Set(matches.map((m) => m.replace(/\s+/g, "")))].sort();
}

describe("Task 8: Security Localization, Hardcoded English Purge & 22-Locale Parity", () => {
  it("defines non-empty common.loading in all 22 LTR locales", () => {
    for (const locale of ALL_22_LOCALES) {
      const corePath = path.join(LOCALES_DIR, locale, "core.json");
      const json = JSON.parse(fs.readFileSync(corePath, "utf8")) as {
        common?: Record<string, unknown>;
      };
      const loading = json.common?.loading;
      expect(typeof loading, `${locale}/core.json common.loading`).toBe("string");
      expect(
        String(loading ?? "").trim().length,
        `${locale}/core.json common.loading non-empty`,
      ).toBeGreaterThan(0);
    }
  });

  it("maintains 100% key and {{interpolation}} parity across all 22 locales x 24 namespaces", () => {
    const enDir = path.join(LOCALES_DIR, "en");
    const namespaces = fs
      .readdirSync(enDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    expect(namespaces.length).toBe(24);

    const violations: string[] = [];

    for (const nsFile of namespaces) {
      const enFlat = flattenJson(
        JSON.parse(fs.readFileSync(path.join(enDir, nsFile), "utf8")) as Record<
          string,
          unknown
        >,
      );

      for (const locale of ALL_22_LOCALES) {
        if (locale === "en") continue;
        const targetPath = path.join(LOCALES_DIR, locale, nsFile);
        if (!fs.existsSync(targetPath)) {
          violations.push(`Missing file: ${locale}/${nsFile}`);
          continue;
        }
        const targetFlat = flattenJson(
          JSON.parse(fs.readFileSync(targetPath, "utf8")) as Record<
            string,
            unknown
          >,
        );

        for (const [key, enVal] of enFlat) {
          const val = targetFlat.get(key);
          if (val === undefined) {
            violations.push(`Missing key: ${locale}/${nsFile} -> ${key}`);
            continue;
          }
          if (val.trim().length === 0) {
            violations.push(`Empty value: ${locale}/${nsFile} -> ${key}`);
            continue;
          }
          const enPh = extractPlaceholders(enVal);
          const targetPh = extractPlaceholders(val);
          if (JSON.stringify(enPh) !== JSON.stringify(targetPh)) {
            violations.push(
              `Placeholder mismatch in ${locale}/${nsFile} -> ${key}: expected ${enPh.join(",")} got ${targetPh.join(",")}`,
            );
          }
        }
        for (const key of targetFlat.keys()) {
          if (!enFlat.has(key)) {
            violations.push(`Extra stale key: ${locale}/${nsFile} -> ${key}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("fully localizes SecurityAuth.tsx and Security.tsx with zero hardcoded English UI labels and tucks userId in TechNote", () => {
    const authSrc = fs.readFileSync(
      path.join(FEATURES_DIR, "SecurityAuth.tsx"),
      "utf8",
    );
    const secSrc = fs.readFileSync(
      path.join(FEATURES_DIR, "Security.tsx"),
      "utf8",
    );

    const forbidden = [
      "Sign in with Password",
      "Sign in with Passkey",
      "Identity &amp; Security Controls",
      "Zero-trust identity for your financial ledger.",
      "Second-Factor Verification Required",
      "Authenticator Code",
      "Use Recovery Code",
      "Verify Recovery Code",
      "Password (minimum 8 characters)",
      "Personal Access Tokens (PAT)",
      "Active Devices &amp; Sessions",
      "Passkeys (WebAuthn)",
      "Verified User ID",
      'return "Never"',
      "Checking session posture",
      "TOTP 2FA Enabled",
    ];

    for (const token of forbidden) {
      expect(authSrc, `SecurityAuth.tsx should not contain "${token}"`).not.toContain(
        token,
      );
      expect(secSrc, `Security.tsx should not contain "${token}"`).not.toContain(
        token,
      );
    }

    expect(authSrc).toContain("useTranslation");
    expect(secSrc).toContain("TechNote");
  });

  it("purges hardcoded English strings and binary startsWith('pl') decimal hacks across feature screens", () => {
    const brokerSyncSrc = fs.readFileSync(
      path.join(FEATURES_DIR, "BrokerSync.tsx"),
      "utf8",
    );
    expect(brokerSyncSrc).not.toContain("Report token (Flex)");
    expect(brokerSyncSrc).not.toContain("Account IDs (comma-separated)");
    expect(brokerSyncSrc).not.toContain("Read-only token / secret");

    const fireSrc = fs.readFileSync(path.join(FEATURES_DIR, "Fire.tsx"), "utf8");
    expect(fireSrc).not.toContain("Start (YYYY-MM-DD)");
    expect(fireSrc).not.toContain("Preset return delta (bp/mo)");
    expect(fireSrc).not.toContain("Depletion / Debt-free");
    expect(fireSrc).not.toContain("Final nominal");
    expect(fireSrc).not.toContain("Final real");

    const simSrc = fs.readFileSync(
      path.join(FEATURES_DIR, "InstrumentSimulator.tsx"),
      "utf8",
    );
    expect(simSrc).not.toContain("Unknown (partial)");
    expect(simSrc).not.toContain("Verified OKI");
    expect(simSrc).not.toContain("Saved interest");
    expect(simSrc).not.toContain("Liquid on");

    const decimalHackFiles = [
      "Import.tsx",
      "Dashboard.tsx",
      "Rental.tsx",
      "VehicleTco.tsx",
      "PropertyCosts.tsx",
      "EnergyLog.tsx",
    ];
    for (const file of decimalHackFiles) {
      const src = fs.readFileSync(path.join(FEATURES_DIR, file), "utf8");
      expect(
        src,
        `${file} should use getLocaleDecimalSeparator instead of startsWith("pl")`,
      ).not.toMatch(/startsWith\(["']pl["']\)/);
    }
  });
});
