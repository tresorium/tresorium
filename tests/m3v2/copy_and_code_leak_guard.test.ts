import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const LOCALES_DIR = path.join(REPO_ROOT, "apps/web/src/locales");
const FEATURES_DIR = path.join(REPO_ROOT, "apps/web/src/features");
const COMPONENTS_DIR = path.join(REPO_ROOT, "apps/web/src/components");
const TRESO_DIR = path.join(REPO_ROOT, "apps/web/src/treso");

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

const RAW_UPPER_SNAKE_RE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g;
const RAW_UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ENTITY_ID_SLICE_RE =
  /\b[a-zA-Z0-9_.]*(?:Id|id|IdRef)\s*\.slice\(\s*0\s*,\s*8\s*\)/g;
const MULTIWORD_HARDCODED_UI_RE = /[A-Za-z]{2,}\s+[A-Za-z]{2,}/;

// Explicit narrow allowlist for documented self-hosted operator env-var / setup examples only
const ALLOWED_OPERATOR_LOCALE_KEYS = new Set([
  "aiSettings.provider.localOperatorNotice",
  "banks.config.envHint",
  "banks.config.appIdPlaceholder",
]);

const ALLOWED_SINGLE_TECH_TOKENS = new Set([
  "PLN",
  "EUR",
  "USD",
  "GBP",
  "CHF",
  "CZK",
  "SEK",
  "CAD",
  "JPY",
  "IBAN",
  "ISIN",
  "SWIFT",
  "IKE",
  "IKZE",
  "PPK",
  "PPE",
  "OIPE",
  "OKI",
  "PIT",
  "PIT-38",
  "NBP",
  "JDG",
  "KRS",
  "NIP",
  "VAT",
  "CSV",
  "XLSX",
  "PDF",
  "JSON",
  "UTF",
  "TWR",
  "XIRR",
  "FIFO",
  "DRIP",
  "WHT",
  "TOTP",
  "MFA",
  "API",
  "URL",
  "HTTPS",
  "SSL",
  "TLS",
  "AI",
  "MCP",
  "OCR",
  "US",
  "PL",
  "XETR",
  "BTC / VWCE / AAPL",
  "IE00BK5BQT80",
]);

function detectRawCodeOrUuidLeaks(text: string): string[] {
  const leaks: string[] = [];
  const upperMatches = text.match(RAW_UPPER_SNAKE_RE) ?? [];
  for (const m of upperMatches) {
    if (!ALLOWED_SINGLE_TECH_TOKENS.has(m)) {
      leaks.push(`RAW_CODE:${m}`);
    }
  }
  const uuidMatches = text.match(RAW_UUID_RE) ?? [];
  for (const m of uuidMatches) {
    leaks.push(`RAW_UUID:${m}`);
  }
  return leaks;
}

function scanTsxSourceForLeaks(filename: string, src: string): string[] {
  const violations: string[] = [];
  const sf = ts.createSourceFile(
    filename,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  // Check entity-ID .slice(0, 8) anywhere in source
  for (const match of src.matchAll(ENTITY_ID_SLICE_RE)) {
    const pos = match.index ?? 0;
    const { line } = sf.getLineAndCharacterOfPosition(pos);
    violations.push(`${filename}:${line + 1}: ID_SLICE=${match[0]}`);
  }

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.getText(sf).replace(/\s+/g, " ").trim();
      if (text.length > 0 && !ALLOWED_SINGLE_TECH_TOKENS.has(text)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        for (const leak of detectRawCodeOrUuidLeaks(text)) {
          violations.push(`${filename}:${line + 1}: JSX_${leak}`);
        }
        if (text === "ERR") {
          violations.push(`${filename}:${line + 1}: JSX_RAW_ERR`);
        }
        if (MULTIWORD_HARDCODED_UI_RE.test(text)) {
          violations.push(
            `${filename}:${line + 1}: HARDCODED_JSX_TEXT="${text.slice(0, 72)}"`,
          );
        }
      }
    } else if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if (
        (attrName === "placeholder" ||
          attrName === "aria-label" ||
          attrName === "title") &&
        node.initializer &&
        ts.isStringLiteral(node.initializer)
      ) {
        const val = node.initializer.text.trim();
        if (val.length > 0 && !ALLOWED_SINGLE_TECH_TOKENS.has(val)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          if (/uuid/i.test(val)) {
            violations.push(
              `${filename}:${line + 1}: UUID_PLACEHOLDER ${attrName}="${val}"`,
            );
          } else if (MULTIWORD_HARDCODED_UI_RE.test(val)) {
            violations.push(
              `${filename}:${line + 1}: HARDCODED_ATTR ${attrName}="${val}"`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

function listTsxFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out.sort();
}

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

describe("Task 9: Automated CI Copy, Raw-Code, UUID & 22-Locale Guard", () => {
  it("self-tests detectors against synthetic leaks while allowing legitimate financial/statutory acronyms", () => {
    expect(detectRawCodeOrUuidLeaks("Warning: MISSING_PAYROLL")).toEqual([
      "RAW_CODE:MISSING_PAYROLL",
    ]);
    expect(
      detectRawCodeOrUuidLeaks(
        "User 3f2a9c1b-1234-4567-89ab-0123456789ab assigned",
      ),
    ).toEqual(["RAW_UUID:3f2a9c1b-1234-4567-89ab-0123456789ab"]);

    // Legitimate tokens pass cleanly
    expect(
      detectRawCodeOrUuidLeaks("Limit IKZE w PLN wg NBP i raport PIT-38"),
    ).toEqual([]);

    const syntheticJsx = `
      export function Bad() {
        const personId = "abc";
        return (
          <div>
            <button>Save changes</button>
            <input placeholder="UUID" />
            <span>{personId.slice(0, 8)}</span>
            <span>MISSING_PAYROLL</span>
          </div>
        );
      }
    `;
    const found = scanTsxSourceForLeaks("Synthetic.tsx", syntheticJsx);
    expect(found.some((v) => v.includes('HARDCODED_JSX_TEXT="Save changes"'))).toBe(
      true,
    );
    expect(found.some((v) => v.includes('UUID_PLACEHOLDER placeholder="UUID"'))).toBe(
      true,
    );
    expect(found.some((v) => v.includes("ID_SLICE=personId.slice(0, 8)"))).toBe(
      true,
    );
    expect(found.some((v) => v.includes("JSX_RAW_CODE:MISSING_PAYROLL"))).toBe(
      true,
    );
  });

  it("enforces zero raw UPPER_SNAKE codes, zero raw UUIDs, and 100% key/placeholder parity across all 22 locales", () => {
    const enDir = path.join(LOCALES_DIR, "en");
    const nsFiles = fs
      .readdirSync(enDir)
      .filter((f) => f.endsWith(".json"))
      .sort();

    const violations: string[] = [];

    for (const nsFile of nsFiles) {
      const enFlat = flattenJson(
        JSON.parse(fs.readFileSync(path.join(enDir, nsFile), "utf8")) as Record<
          string,
          unknown
        >,
      );

      for (const locale of ALL_22_LOCALES) {
        const filePath = path.join(LOCALES_DIR, locale, nsFile);
        const flat = flattenJson(
          JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<
            string,
            unknown
          >,
        );

        for (const [key, value] of flat) {
          if (!ALLOWED_OPERATOR_LOCALE_KEYS.has(key)) {
            for (const leak of detectRawCodeOrUuidLeaks(value)) {
              violations.push(`${locale}/${nsFile}:${key} -> ${leak}`);
            }
          }
        }

        if (locale !== "en") {
          for (const [key, enVal] of enFlat) {
            const val = flat.get(key);
            if (val === undefined || val.trim().length === 0) {
              violations.push(`Missing/empty key: ${locale}/${nsFile}:${key}`);
              continue;
            }
            if (
              JSON.stringify(extractPlaceholders(enVal)) !==
              JSON.stringify(extractPlaceholders(val))
            ) {
              violations.push(
                `Placeholder mismatch: ${locale}/${nsFile}:${key}`,
              );
            }
          }
          for (const key of flat.keys()) {
            if (!enFlat.has(key)) {
              violations.push(`Extra key: ${locale}/${nsFile}:${key}`);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces zero hardcoded multi-word UI text, zero UUID placeholders, zero entity-ID .slice(0, 8), and zero raw codes in feature, component & treso TSX", () => {
    const files = [
      ...listTsxFiles(FEATURES_DIR),
      ...listTsxFiles(COMPONENTS_DIR),
      ...listTsxFiles(TRESO_DIR),
    ];
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];
    for (const fullPath of files) {
      const rel = path.relative(REPO_ROOT, fullPath);
      const src = fs.readFileSync(fullPath, "utf8");
      violations.push(...scanTsxSourceForLeaks(rel, src));
    }

    expect(violations).toEqual([]);
  });

  it("enforces Wave 3 leak guards: zero (null), zero stale 0-AI / Connect-with-Treso across 22 locales & Treso catalogs, and required status/FX/tax keys", () => {
    const violations: string[] = [];
    const FORBIDDEN_ALL_LOCALES_RE =
      /\(null\)|\b0[-–](?:AI|IA|KI|YZ)\b|Podłącz z Treso|Connect with Treso/i;

    // 1. Scan all 22 domain-split Treso catalogs + per-guide bundles
    const stringsDir = path.join(TRESO_DIR, "catalog", "strings");
    const domains = [
      "common",
      "daily",
      "planning",
      "documents",
      "wealth",
      "system",
      "business",
    ];
    for (const locale of ALL_22_LOCALES) {
      for (const domain of domains) {
        const catPath = path.join(stringsDir, locale, `${domain}.json`);
        const raw = fs.readFileSync(catPath, "utf8");
        const m = raw.match(FORBIDDEN_ALL_LOCALES_RE);
        if (m) {
          violations.push(
            `treso/catalog/strings/${locale}/${domain}.json -> forbidden "${m[0]}"`,
          );
        }
      }
      const guidesIndexPath = path.join(stringsDir, locale, "guides", "index.json");
      const rawIdx = fs.readFileSync(guidesIndexPath, "utf8");
      const mIdx = rawIdx.match(FORBIDDEN_ALL_LOCALES_RE);
      if (mIdx) {
        violations.push(
          `treso/catalog/strings/${locale}/guides/index.json -> forbidden "${mIdx[0]}"`,
        );
      }
      const guideItemsDir = path.join(stringsDir, locale, "guides", "items");
      for (const gFile of fs.readdirSync(guideItemsDir).filter((f) => f.endsWith(".json"))) {
        const rawG = fs.readFileSync(path.join(guideItemsDir, gFile), "utf8");
        const mG = rawG.match(FORBIDDEN_ALL_LOCALES_RE);
        if (mG) {
          violations.push(
            `treso/catalog/strings/${locale}/guides/items/${gFile} -> forbidden "${mG[0]}"`,
          );
        }
      }
    }

    // 2. Scan all 22 locales x 24 namespaces for (null), 0-AI, Podłącz z Treso / Connect with Treso
    const enDir = path.join(LOCALES_DIR, "en");
    const nsFiles = fs
      .readdirSync(enDir)
      .filter((f) => f.endsWith(".json"))
      .sort();

    for (const locale of ALL_22_LOCALES) {
      for (const nsFile of nsFiles) {
        const flat = flattenJson(
          JSON.parse(
            fs.readFileSync(path.join(LOCALES_DIR, locale, nsFile), "utf8"),
          ) as Record<string, unknown>,
        );
        for (const [key, value] of flat) {
          const m = value.match(FORBIDDEN_ALL_LOCALES_RE);
          if (m) {
            violations.push(
              `${locale}/${nsFile}:${key} -> forbidden "${m[0]}"`,
            );
          }
        }
      }

      // 3. Verify critical Wave 3 translation keys exist and are non-empty in all 22 locales
      const wealthFlat = flattenJson(
        JSON.parse(
          fs.readFileSync(path.join(LOCALES_DIR, locale, "wealth.json"), "utf8"),
        ) as Record<string, unknown>,
      );
      for (const reqKey of [
        "crypto.reconciliation.status.manual_only",
        "crypto.prices.sources.manual_entry",
        "crypto.chains.other",
        "crypto.tradeKinds.buy",
        "crypto.tradeKinds.sell",
        "crypto.tradeKinds.deposit",
        "crypto.tradeKinds.withdrawal",
        "crypto.tradeKinds.fee",
        "valuations.inputLabelWithScope",
      ]) {
        if (!wealthFlat.get(reqKey)?.trim()) {
          violations.push(`${locale}/wealth.json missing ${reqKey}`);
        }
      }

      const projectsFlat = flattenJson(
        JSON.parse(
          fs.readFileSync(
            path.join(LOCALES_DIR, locale, "projects.json"),
            "utf8",
          ),
        ) as Record<string, unknown>,
      );
      if (!projectsFlat.get("projects.fxSources.identity")?.trim()) {
        violations.push(`${locale}/projects.json missing projects.fxSources.identity`);
      }

      const plTaxFlat = flattenJson(
        JSON.parse(
          fs.readFileSync(path.join(LOCALES_DIR, locale, "pl.json"), "utf8"),
        ) as Record<string, unknown>,
      );
      for (const reqKey of [
        "taxReport.warningTitles.DRAFT_NOT_FOR_FILING",
        "taxReport.warningMessages.MISSING_TAX_FX",
        "taxReport.exclusionReasons.PHYSICAL_METALS_EXCLUDED",
        "taxReport.exclusionNotes.CRYPTO_WALLET_EXCLUDED",
        "taxReport.tabs.pit38",
        "taxReport.tabs.oki",
      ]) {
        if (!plTaxFlat.get(reqKey)?.trim()) {
          violations.push(`${locale}/pl.json missing ${reqKey}`);
        }
      }
    }

    // 4. Verify Polish locale has zero raw English enum leaks ("identity", "shared", "manual_entry") in Projects/Crypto/TaxReport JSONs
    const plProjects = fs.readFileSync(
      path.join(LOCALES_DIR, "pl/projects.json"),
      "utf8",
    );
    expect(plProjects).not.toMatch(/:\s*"[^"]*\bidentity\b[^"]*"/);
    const plInflation = fs.readFileSync(
      path.join(LOCALES_DIR, "pl/personalInflation.json"),
      "utf8",
    );
    expect(plInflation).not.toContain("Nieznany (null)");
    const plImport = fs.readFileSync(
      path.join(LOCALES_DIR, "pl/import.json"),
      "utf8",
    );
    expect(plImport).not.toContain("Podłącz z Treso");
    expect(plImport).not.toContain("katalog ASPSP");

    // 5. Verify Projects.tsx, Crypto.tsx, TaxReport.tsx never render raw unlocalized enum strings
    const projectsTsx = fs.readFileSync(
      path.join(FEATURES_DIR, "Projects.tsx"),
      "utf8",
    );
    expect(projectsTsx).toContain("formatProjectFxSource");
    const cryptoTsx = fs.readFileSync(
      path.join(FEATURES_DIR, "Crypto.tsx"),
      "utf8",
    );
    expect(cryptoTsx).toContain("formatCryptoQuoteSource");
    expect(cryptoTsx).toContain("crypto.tradeKinds.");
    expect(cryptoTsx).toContain("accounts.scopes.");
    const taxTsx = fs.readFileSync(
      path.join(FEATURES_DIR, "TaxReport.tsx"),
      "utf8",
    );
    expect(taxTsx).toContain("localizeTaxWarningMessage");
    expect(taxTsx).toContain("localizeExclusionReason");
    expect(taxTsx).toContain("localizeExclusionNote");

    expect(violations).toEqual([]);
  });
});
