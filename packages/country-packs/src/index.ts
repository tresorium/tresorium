import {
  type BankRow,
  ConflictError,
  type CountryPack,
  type PackRule,
  type Plugin,
  registerBrokerParser,
  type RuleFilters,
  type RulePack,
  ValidationError,
} from "@tresorium/core";
import { trialPack, validateRuleFilters } from "@tresorium/core/rules";

export const COUNTRY_PACKS_PACKAGE = "@tresorium/country-packs" as const;

const ISO_ALPHA2_LOWER_REGEX = /^[a-z]{2}$/;
const STABLE_ID_REGEX = /^[a-z0-9][a-z0-9._-]*$/i;
const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PG_INT32_MIN = -2_147_483_648;
const PG_INT32_MAX = 2_147_483_647;

const compiledPackRegistry = new Map<string, CountryPack>();

export function normalizeCountryCode(country: string): string {
  if (typeof country !== "string") {
    throw new ValidationError("Country code must be a string", {
      code: "INVALID_COUNTRY_CODE",
    });
  }
  const normalized = country.trim().toLowerCase();
  if (!ISO_ALPHA2_LOWER_REGEX.test(normalized)) {
    throw new ValidationError(
      `Invalid ISO-3166 alpha-2 country code: '${country}'`,
      {
        code: "INVALID_COUNTRY_CODE",
      },
    );
  }
  return normalized;
}

function assertPluginArray(
  items: unknown,
  collectionName: string,
  extraCheck?: (item: Record<string, unknown>, index: number) => void,
): void {
  if (!Array.isArray(items)) {
    throw new ValidationError(
      `CountryPack.${collectionName} must be an array`,
      { code: "INVALID_COUNTRY_PACK" },
    );
  }
  items.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new ValidationError(
        `CountryPack.${collectionName}[${index}] must be an object`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      candidate.id.trim().length === 0 ||
      typeof candidate.version !== "string" ||
      candidate.version.trim().length === 0
    ) {
      throw new ValidationError(
        `CountryPack.${collectionName}[${index}] must declare non-empty id and version`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
    extraCheck?.(candidate, index);
  });
}

function assertFxProviders(items: unknown): void {
  if (!Array.isArray(items)) {
    throw new ValidationError("CountryPack.fxProviders must be an array", {
      code: "INVALID_COUNTRY_PACK",
    });
  }
  items.forEach((raw, index) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof (raw as { spot?: unknown }).spot !== "function" ||
      typeof (raw as { history?: unknown }).history !== "function"
    ) {
      throw new ValidationError(
        `CountryPack.fxProviders[${index}] must implement PriceProvider`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  });
}

function makeProbeAmountMinor(filters: RuleFilters): bigint {
  const min = filters.minAmountMinor ?? null;
  const max = filters.maxAmountMinor ?? null;
  if (min !== null && max !== null) {
    if (max < 0n) return max;
    if (min < 0n) return min;
    return -1000n;
  }
  if (max !== null && max < -1000n) {
    return max;
  }
  if (min !== null && min > -1000n && min < 0n) {
    return min;
  }
  return -1000n;
}

function makeRuleProbeRow(text: string, filters: RuleFilters): BankRow {
  const amountMinor = makeProbeAmountMinor(filters);
  const useTitle =
    filters.regexField === "title" &&
    (filters.payee === undefined || filters.payee === null);
  return {
    sourceId: null,
    booked: "2026-01-15",
    occurred: "2026-01-15",
    amount: { minor: amountMinor, currency: "PLN" },
    payee: useTitle ? "" : text,
    title: useTitle ? text : "",
  };
}

function assertNonEmptyStringArray(
  value: unknown,
  label: string,
  options: { readonly allowEmpty: boolean },
): readonly string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${label} must be an array`, {
      code: "INVALID_COUNTRY_PACK",
    });
  }
  if (!options.allowEmpty && value.length === 0) {
    throw new ValidationError(`${label} must not be empty`, {
      code: "INVALID_COUNTRY_PACK",
    });
  }
  return Object.freeze(
    value.map((entry, idx) => {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ValidationError(`${label}[${idx}] must be a non-empty string`, {
          code: "INVALID_COUNTRY_PACK",
        });
      }
      return entry;
    }),
  );
}

function validateAndFreezePackRule(
  rawRule: unknown,
  packIndex: number,
  ruleIndex: number,
  seenRuleIds: Set<string>,
): PackRule {
  const label = `CountryPack.rulePacks[${packIndex}].rules[${ruleIndex}]`;
  if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) {
    throw new ValidationError(`${label} must be an object`, {
      code: "INVALID_COUNTRY_PACK",
    });
  }
  const candidate = rawRule as Record<string, unknown>;
  const id = candidate.id;
  if (
    typeof id !== "string" ||
    id !== id.trim() ||
    !STABLE_ID_REGEX.test(id)
  ) {
    throw new ValidationError(
      `${label}.id must be a stable non-empty identifier without whitespace`,
      { code: "INVALID_COUNTRY_PACK" },
    );
  }
  if (seenRuleIds.has(id)) {
    throw new ValidationError(`${label}.id '${id}' is duplicated`, {
      code: "INVALID_COUNTRY_PACK",
    });
  }
  seenRuleIds.add(id);

  const priority = candidate.priority;
  if (
    typeof priority !== "number" ||
    !Number.isInteger(priority) ||
    priority < PG_INT32_MIN ||
    priority > PG_INT32_MAX
  ) {
    throw new ValidationError(
      `${label}.priority must be a 32-bit integer`,
      { code: "INVALID_COUNTRY_PACK" },
    );
  }

  const categoryKey = candidate.categoryKey;
  if (
    typeof categoryKey !== "string" ||
    categoryKey.trim().length === 0 ||
    categoryKey !== categoryKey.trim()
  ) {
    throw new ValidationError(
      `${label}.categoryKey must be a non-empty trimmed string`,
      { code: "INVALID_COUNTRY_PACK" },
    );
  }

  const description = candidate.description;
  if (typeof description !== "string" || description.trim().length === 0) {
    throw new ValidationError(
      `${label}.description must be a non-empty string`,
      { code: "INVALID_COUNTRY_PACK" },
    );
  }

  const validatedFilters = validateRuleFilters(
    candidate.filters as RuleFilters,
  );
  const frozenFilters: RuleFilters = Object.freeze({ ...validatedFilters });
  const examples = assertNonEmptyStringArray(
    candidate.examples,
    `${label}.examples`,
    { allowEmpty: false },
  );
  const reject = assertNonEmptyStringArray(
    candidate.reject,
    `${label}.reject`,
    { allowEmpty: true },
  );

  return Object.freeze({
    id,
    priority,
    categoryKey,
    filters: frozenFilters,
    description: description.trim(),
    examples,
    reject,
  });
}

function validateAndFreezeRulePacks(items: unknown): readonly RulePack[] {
  assertPluginArray(items, "rulePacks");
  const seenPackIds = new Set<string>();
  const frozenPacks: RulePack[] = [];

  (items as readonly Record<string, unknown>[]).forEach((rawPack, packIdx) => {
    const id = rawPack.id as string;
    const version = rawPack.version as string;
    if (id !== id.trim() || !STABLE_ID_REGEX.test(id)) {
      throw new ValidationError(
        `CountryPack.rulePacks[${packIdx}].id must be a stable identifier`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
    if (seenPackIds.has(id)) {
      throw new ValidationError(
        `CountryPack.rulePacks[${packIdx}].id '${id}' is duplicated`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
    seenPackIds.add(id);

    if (version !== version.trim() || !SEMVER_REGEX.test(version)) {
      throw new ValidationError(
        `CountryPack.rulePacks[${packIdx}].version must be a valid SemVer string`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }

    if (!Array.isArray(rawPack.rules)) {
      throw new ValidationError(
        `CountryPack.rulePacks[${packIdx}].rules must be an array`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }

    const seenRuleIds = new Set<string>();
    const frozenRules = Object.freeze(
      rawPack.rules.map((rawRule, ruleIdx) =>
        validateAndFreezePackRule(rawRule, packIdx, ruleIdx, seenRuleIds),
      ),
    );

    const frozenRulePack: RulePack = Object.freeze({
      id,
      version,
      rules: frozenRules,
    });

    for (const rule of frozenRules) {
      const isolatedPack: RulePack = { id, version, rules: [rule] };
      const exampleRows = rule.examples.map((example) =>
        makeRuleProbeRow(example, rule.filters),
      );
      const ownPreview = trialPack(exampleRows, isolatedPack);
      const packPreview = trialPack(exampleRows, frozenRulePack);

      rule.examples.forEach((example, idx) => {
        if (ownPreview.ruleIds[idx] !== rule.id) {
          throw new ValidationError(
            `RulePack '${id}' rule '${rule.id}' example '${example}' failed to match its own rule`,
            { code: "INVALID_COUNTRY_PACK" },
          );
        }
        if (packPreview.ruleIds[idx] !== rule.id) {
          throw new ValidationError(
            `RulePack '${id}' rule '${rule.id}' example '${example}' matched '${packPreview.ruleIds[idx] ?? "null"}' instead of '${rule.id}'`,
            { code: "INVALID_COUNTRY_PACK" },
          );
        }
      });

      if (rule.reject.length > 0) {
        const rejectRows = rule.reject.map((rejectCase) =>
          makeRuleProbeRow(rejectCase, rule.filters),
        );
        const rejectPreview = trialPack(rejectRows, frozenRulePack);
        rule.reject.forEach((rejectCase, idx) => {
          if (rejectPreview.ruleIds[idx] !== null) {
            throw new ValidationError(
              `RulePack '${id}' rule '${rule.id}' reject case '${rejectCase}' unexpectedly matched '${rejectPreview.ruleIds[idx]}'`,
              { code: "INVALID_COUNTRY_PACK" },
            );
          }
        });
      }
    }

    frozenPacks.push(frozenRulePack);
  });

  return Object.freeze(frozenPacks);
}

/**
 * Registers a statically compiled CountryPack in memory.
 * Never loads, parses, or evaluates untrusted files at runtime.
 */
export function registerPack(pack: CountryPack): void {
  if (!pack || typeof pack !== "object") {
    throw new ValidationError("CountryPack must be a non-null object", {
      code: "INVALID_COUNTRY_PACK",
    });
  }

  const normalizedCountry = normalizeCountryCode(pack.country);
  if (compiledPackRegistry.has(normalizedCountry)) {
    throw new ConflictError(
      `Country pack '${normalizedCountry}' is already registered`,
      { code: "DUPLICATE_COUNTRY_PACK" },
    );
  }

  assertPluginArray(pack.bankCsvParsers, "bankCsvParsers", (item, index) => {
    if (typeof item.parse !== "function") {
      throw new ValidationError(
        `CountryPack.bankCsvParsers[${index}] must implement parse(grid)`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  });
  assertPluginArray(pack.brokerParsers, "brokerParsers", (item, index) => {
    if (typeof item.run !== "function") {
      throw new ValidationError(
        `CountryPack.brokerParsers[${index}] must implement run(grid)`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  });
  assertPluginArray(pack.taxWrappers, "taxWrappers", (item, index) => {
    if (typeof item.run !== "function") {
      throw new ValidationError(
        `CountryPack.taxWrappers[${index}] must implement run(input)`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  });
  assertPluginArray(pack.bondValuationEngines, "bondValuationEngines");
  assertFxProviders(pack.fxProviders);
  assertPluginArray(
    pack.macroDataProviders,
    "macroDataProviders",
    (item, index) => {
      if (typeof item.run !== "function") {
        throw new ValidationError(
          `CountryPack.macroDataProviders[${index}] must implement run(asOf)`,
          { code: "INVALID_COUNTRY_PACK" },
        );
      }
    },
  );
  assertPluginArray(pack.taxEstimators, "taxEstimators", (item, index) => {
    if (typeof item.run !== "function") {
      throw new ValidationError(
        `CountryPack.taxEstimators[${index}] must implement run(input)`,
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  });

  if (pack.businessExtensions !== undefined) {
    assertPluginArray(
      pack.businessExtensions,
      "businessExtensions",
      (item, index) => {
        if (typeof item.run !== "function") {
          throw new ValidationError(
            `CountryPack.businessExtensions[${index}] must implement run(input)`,
            { code: "INVALID_COUNTRY_PACK" },
          );
        }
      },
    );
  }

  if (pack.okiClassifier !== undefined) {
    const oki = pack.okiClassifier as unknown as Record<string, unknown>;
    if (
      !oki ||
      typeof oki !== "object" ||
      typeof oki.id !== "string" ||
      oki.id.trim().length === 0 ||
      typeof oki.version !== "string" ||
      oki.version.trim().length === 0 ||
      typeof oki.classify !== "function"
    ) {
      throw new ValidationError(
        "CountryPack.okiClassifier must be a Plugin implementing classify(day, evidence)",
        { code: "INVALID_COUNTRY_PACK" },
      );
    }
  }

  let frozenRulePacks: readonly RulePack[] | undefined;
  if (pack.rulePacks !== undefined) {
    frozenRulePacks = validateAndFreezeRulePacks(pack.rulePacks);
  }

  const frozenPack: CountryPack = Object.freeze({
    country: normalizedCountry,
    bankCsvParsers: [...pack.bankCsvParsers],
    brokerParsers: [...pack.brokerParsers],
    taxWrappers: [...pack.taxWrappers],
    bondValuationEngines: [...pack.bondValuationEngines],
    fxProviders: [...pack.fxProviders],
    macroDataProviders: [...pack.macroDataProviders],
    taxEstimators: [...pack.taxEstimators],
    ...(pack.okiClassifier !== undefined
      ? { okiClassifier: pack.okiClassifier }
      : {}),
    ...(pack.businessExtensions !== undefined
      ? { businessExtensions: [...pack.businessExtensions] }
      : {}),
    ...(frozenRulePacks !== undefined ? { rulePacks: frozenRulePacks } : {}),
  });

  compiledPackRegistry.set(normalizedCountry, frozenPack);
  for (const brokerParser of frozenPack.brokerParsers) {
    registerBrokerParser(brokerParser);
  }
}

export function getPack(country: string): CountryPack | undefined {
  if (typeof country !== "string") return undefined;
  const normalized = country.trim().toLowerCase();
  if (!ISO_ALPHA2_LOWER_REGEX.test(normalized)) return undefined;
  return compiledPackRegistry.get(normalized);
}

export function hasPack(country: string): boolean {
  return getPack(country) !== undefined;
}

export function listPacks(): readonly CountryPack[] {
  return [...compiledPackRegistry.values()].sort((a, b) =>
    a.country.localeCompare(b.country),
  );
}

/**
 * Clears the in-memory compiled pack registry for isolated test suites only.
 */
export function resetPacksForTesting(): void {
  compiledPackRegistry.clear();
}

export * from "../pl/banks.js";
export * from "../pl/brokers.js";
export * from "../pl/business.js";
export * from "../pl/fx.js";
export * from "../pl/macro.js";
export * from "../pl/oki.js";
export * from "../pl/pit38.js";
export * from "../pl/rulePacks.js";
export * from "../pl/taxFx.js";
export * from "../pl/vehicleTax.js";
export * from "../pl/wrappers.js";
export type { CountryPack, PackRule, Plugin, RulePack };
