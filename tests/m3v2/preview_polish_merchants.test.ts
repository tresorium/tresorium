import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BankRow,
  CountryPack,
  PackRule,
  RulePack,
} from "../../packages/core/src/ports.js";
import {
  classify,
  classifyPackRules,
  type Rule,
  trialPack,
} from "../../packages/core/src/rules.js";
import { ValidationError } from "../../packages/core/src/types.js";
import {
  plCountryPack,
  plMerchantsRulePack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import {
  getPack,
  registerPack,
  resetPacksForTesting,
} from "../../packages/country-packs/src/index.js";
import merchantsFixture from "../fixtures/m3v2/merchants.json" with { type: "json" };

function makeRow(input: {
  payee: string;
  title: string;
  amountMinor: string;
  currency?: string;
}): BankRow {
  return {
    sourceId: null,
    booked: "2026-03-15",
    occurred: "2026-03-15",
    amount: {
      minor: BigInt(input.amountMinor),
      currency: input.currency ?? "PLN",
    },
    payee: input.payee,
    title: input.title,
  };
}

const EXPECTED_CATEGORY_KEYS = [
  "groceries",
  "fuel",
  "personal_care",
  "subscriptions",
  "transport",
  "dining",
  "online_shopping",
  "shipping",
  "telecom",
  "health",
] as const;

describe("M3v2-03 · Preview Polish merchants starter rule pack (pl-merchants 1.0.0)", () => {
  afterEach(() => {
    resetPacksForTesting();
    registerPlCountryPack();
  });

  it("matches 3 of 5 canonical expenses (Biedronka, Uber Eats, PayU, BP without context, Spotify) and excludes refunds, own transfers, and technical operations from eligible denominator", () => {
    const fiveRows = merchantsFixture.fiveExpenseBatch.map((entry) =>
      makeRow(entry),
    );
    const preview = trialPack(fiveRows, plMerchantsRulePack);

    expect([preview.eligible, preview.matched]).toEqual([5, 3]);
    expect(preview.ruleIds).toEqual(
      merchantsFixture.fiveExpenseBatch.map((entry) => entry.expectedRuleId),
    );

    // Adding Spotify refund (positive & negative reversal wording), own transfer, and technical operations
    // must keep [eligible, matched] strictly at [5, 3] and produce null ruleIds for all excluded items.
    const excludedRows = merchantsFixture.excludedDenominatorBatch.map((entry) =>
      makeRow(entry),
    );
    const combinedPreview = trialPack(
      [...fiveRows, ...excludedRows],
      plMerchantsRulePack,
    );

    expect([combinedPreview.eligible, combinedPreview.matched]).toEqual([5, 3]);
    expect(combinedPreview.ruleIds).toEqual([
      ...merchantsFixture.fiveExpenseBatch.map((entry) => entry.expectedRuleId),
      ...excludedRows.map(() => null),
    ]);
  });

  it("covers all 10 §5.1 categoryKeys and positive Polish merchant brands with deterministic priority (Uber Eats before Uber, Orlen Paczka before Orlen)", () => {
    expect(plMerchantsRulePack.id).toBe("pl-merchants");
    expect(plMerchantsRulePack.version).toBe("1.0.0");

    const presentKeys = new Set(
      plMerchantsRulePack.rules.map((r) => r.categoryKey),
    );
    for (const key of EXPECTED_CATEGORY_KEYS) {
      expect(presentKeys.has(key)).toBe(true);
    }

    const positiveRows = merchantsFixture.positiveMerchants.map((entry) =>
      makeRow({
        payee: entry.payee,
        title: entry.title,
        amountMinor: entry.amountMinor,
      }),
    );
    const result = trialPack(positiveRows, plMerchantsRulePack);
    expect(result.eligible).toBe(positiveRows.length);
    expect(result.matched).toBe(positiveRows.length);

    const ruleById = new Map(
      plMerchantsRulePack.rules.map((rule) => [rule.id, rule]),
    );
    merchantsFixture.positiveMerchants.forEach((entry, idx) => {
      const matchedRuleId = result.ruleIds[idx];
      expect(matchedRuleId, `brand ${entry.brand}`).toBe(entry.expectedRuleId);
      expect(ruleById.get(matchedRuleId!)?.categoryKey).toBe(
        entry.categoryKey,
      );
    });

    // Negative / ambiguous cases must never match any rule
    const negativeRows = merchantsFixture.negativeCases.map((entry) =>
      makeRow({
        payee: entry.payee,
        title: entry.title,
        amountMinor: entry.amountMinor,
      }),
    );
    const negResult = trialPack(negativeRows, plMerchantsRulePack);
    expect(negResult.eligible).toBe(negativeRows.length);
    expect(negResult.matched).toBe(0);
    expect(negResult.ruleIds).toEqual(negativeRows.map(() => null));
  });

  it("ensures every PackRule example matches its own rule and every reject case returns null", () => {
    for (const rule of plMerchantsRulePack.rules) {
      expect(rule.examples.length).toBeGreaterThan(0);
      const exampleRows = rule.examples.map((text) =>
        makeRow({ payee: text, title: "", amountMinor: "-2500" }),
      );
      const examplePreview = trialPack(exampleRows, plMerchantsRulePack);
      expect(examplePreview.eligible).toBe(exampleRows.length);
      expect(examplePreview.ruleIds).toEqual(exampleRows.map(() => rule.id));

      if (rule.reject.length > 0) {
        const rejectRows = rule.reject.map((text) =>
          makeRow({ payee: text, title: "", amountMinor: "-2500" }),
        );
        const rejectPreview = trialPack(rejectRows, plMerchantsRulePack);
        expect(
          rejectPreview.ruleIds,
          `reject cases for ${rule.id} must all resolve to null`,
        ).toEqual(rejectRows.map(() => null));
      }
    }
  });

  it("normalizes diacritics, separators, and bank prefixes only in pack path without altering existing user-rule classify()", () => {
    const accountId = "11111111-1111-4111-8111-111111111111";
    const catUser = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    // Existing M1 user-rule regex uses raw Polish diacritic 'ą' and '#' separator:
    // pack normalization must NOT leak into user-rule classify().
    const userRule: Rule = {
      id: "00000000-0000-4000-8000-000000000001",
      priority: 100,
      filters: {
        regex: "kartą\\s+#\\d{4}$",
        regexField: "title",
      },
      category: catUser,
    };

    const row = makeRow({
      payee: "ZAKUP PRZY UŻYCIU KARTY ŻABKA — ŁÓDŹ",
      title: "Płatność kartą #7712",
      amountMinor: "-1890",
    });

    expect(classify(row, accountId, [userRule])).toBe(catUser);
    const packResult = trialPack([row], plMerchantsRulePack);
    expect(packResult.ruleIds).toEqual(["pl-pl-groceries-zabka"]);
    expect(classifyPackRules(row, plMerchantsRulePack.rules)?.id).toBe(
      "pl-pl-groceries-zabka",
    );

    // Verify disambiguation priorities (Orlen Paczka -> shipping before Orlen -> fuel;
    // Bolt Food -> dining before Bolt -> transport) and shared helper parity
    const disambiguationRows = [
      makeRow({ payee: "ORLEN PACZKA WAW12", title: "", amountMinor: "-1499" }),
      makeRow({ payee: "BOLT FOOD WARSZAWA", title: "", amountMinor: "-4500" }),
      makeRow({
        payee: "PKO BP",
        title: "Opłata za przelew na paliwo",
        amountMinor: "-1000",
      }),
    ];
    const disambigPreview = trialPack(disambiguationRows, plMerchantsRulePack);
    expect(disambigPreview.ruleIds).toEqual([
      "pl-pl-shipping-orlen-paczka",
      "pl-pl-dining-bolt-food",
      null,
    ]);
    disambiguationRows.forEach((entry, idx) => {
      expect(
        classifyPackRules(entry, plMerchantsRulePack.rules)?.id ?? null,
      ).toBe(disambigPreview.ruleIds[idx]);
    });
  });

  it("rejects regex longer than 256 characters in both trialPack and registerPack, validates examples/reject/id/version, and deep-freezes frozenPack", () => {
    const overlongPattern = "a".repeat(257);
    const badPack: RulePack = {
      id: "bad-overlong-regex",
      version: "1.0.0",
      rules: [
        {
          id: "bad-rule-1",
          priority: 100,
          categoryKey: "groceries",
          filters: { regex: overlongPattern },
          description: "Invalid overlong regex",
          examples: ["a".repeat(257)],
          reject: [],
        },
      ],
    };

    expect(() =>
      trialPack(
        [makeRow({ payee: "Biedronka", title: "", amountMinor: "-1000" })],
        badPack,
      ),
    ).toThrow(ValidationError);

    resetPacksForTesting();

    const makeValidCustomPack = (rules: PackRule[]): CountryPack => ({
      country: "cz",
      bankCsvParsers: [],
      brokerParsers: [],
      taxWrappers: [],
      bondValuationEngines: [],
      fxProviders: [],
      macroDataProviders: [],
      taxEstimators: [],
      rulePacks: [
        {
          id: "cz-merchants",
          version: "1.0.0",
          rules,
        },
      ],
    });

    // Rejects >256 regex in registry
    expect(() =>
      registerPack(makeValidCustomPack([...badPack.rules])),
    ).toThrow(ValidationError);

    // Rejects invalid RulePack version
    expect(() =>
      registerPack({
        country: "cz",
        bankCsvParsers: [],
        brokerParsers: [],
        taxWrappers: [],
        bondValuationEngines: [],
        fxProviders: [],
        macroDataProviders: [],
        taxEstimators: [],
        rulePacks: [
          {
            id: "cz-merchants",
            version: "not-semver",
            rules: [
              {
                id: "cz-albert",
                priority: 100,
                categoryKey: "groceries",
                filters: { regex: "\\balbert\\b" },
                description: "Albert",
                examples: ["Albert Praha"],
                reject: [],
              },
            ],
          },
        ],
      }),
    ).toThrow(ValidationError);

    // Rejects example that does NOT match its own rule
    expect(() =>
      registerPack(
        makeValidCustomPack([
          {
            id: "cz-albert",
            priority: 100,
            categoryKey: "groceries",
            filters: { regex: "\\balbert\\b" },
            description: "Albert",
            examples: ["Billa Praha"],
            reject: [],
          },
        ]),
      ),
    ).toThrow(ValidationError);

    // Rejects reject case that matches a rule in the pack
    expect(() =>
      registerPack(
        makeValidCustomPack([
          {
            id: "cz-albert",
            priority: 100,
            categoryKey: "groceries",
            filters: { regex: "\\balbert\\b" },
            description: "Albert",
            examples: ["Albert Praha"],
            reject: ["Albert Market"],
          },
        ]),
      ),
    ).toThrow(ValidationError);

    // Registers valid pack, clones into frozenPack, and freezes nested objects
    const inputExamples = ["Albert Praha"];
    const inputReject = ["Billa Praha"];
    const inputRules: PackRule[] = [
      {
        id: "cz-albert",
        priority: 100,
        categoryKey: "groceries",
        filters: { regex: "\\balbert\\b" },
        description: "Albert",
        examples: inputExamples,
        reject: inputReject,
      },
    ];
    const czInput: CountryPack = makeValidCustomPack(inputRules);
    registerPack(czInput);

    // Mutate caller inputs after registration
    inputExamples.push("Mutated example");
    inputReject.push("Mutated reject");
    inputRules.push({
      id: "cz-injected",
      priority: 50,
      categoryKey: "groceries",
      filters: { regex: "\\blidl\\b" },
      description: "Injected",
      examples: ["Lidl"],
      reject: [],
    });

    const registered = getPack("cz");
    expect(registered).toBeDefined();
    expect(registered?.rulePacks).toHaveLength(1);
    expect(registered?.rulePacks?.[0]?.rules).toHaveLength(1);
    expect(registered?.rulePacks?.[0]?.rules[0]?.examples).toEqual([
      "Albert Praha",
    ]);
    expect(registered?.rulePacks?.[0]?.rules[0]?.reject).toEqual([
      "Billa Praha",
    ]);
    expect(Object.isFrozen(registered)).toBe(true);
    expect(Object.isFrozen(registered?.rulePacks)).toBe(true);
    expect(Object.isFrozen(registered?.rulePacks?.[0])).toBe(true);
    expect(Object.isFrozen(registered?.rulePacks?.[0]?.rules)).toBe(true);
    expect(Object.isFrozen(registered?.rulePacks?.[0]?.rules[0])).toBe(true);
    expect(
      Object.isFrozen(registered?.rulePacks?.[0]?.rules[0]?.filters),
    ).toBe(true);

    // Verify PL pack is registered with rulePacks
    registerPlCountryPack();
    const pl = getPack("pl");
    expect(pl?.rulePacks).toHaveLength(1);
    expect(pl?.rulePacks?.[0]?.id).toBe("pl-merchants");
    expect(pl?.rulePacks?.[0]?.version).toBe("1.0.0");
    expect(plCountryPack.rulePacks?.[0]?.id).toBe("pl-merchants");
  });

  it("keeps re2 isolated to @tresorium/core/rules and out of browser-safe entrypoints", () => {
    const rootDir = path.resolve(import.meta.dirname, "../..");
    const indexTs = fs.readFileSync(
      path.join(rootDir, "packages/core/src/index.ts"),
      "utf8",
    );
    const portsTs = fs.readFileSync(
      path.join(rootDir, "packages/core/src/ports.ts"),
      "utf8",
    );
    const rulesTypesTs = fs.readFileSync(
      path.join(rootDir, "packages/core/src/rules-types.ts"),
      "utf8",
    );

    expect(indexTs).not.toMatch(/["']\.\/rules(?:\.js)?["']/);
    expect(indexTs).not.toMatch(/["']re2["']/);
    expect(portsTs).not.toMatch(/["']re2["']/);
    expect(rulesTypesTs).not.toMatch(/["']re2["']/);
  });
});
