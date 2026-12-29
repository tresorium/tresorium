import {
  ASSET_COST_KINDS,
  assertNoCardSecretsInText,
  BUDGET_PERIOD_KINDS,
  getRequiredModules,
  GOAL_FUNDING_MODES,
  METAL_DISPLAY_UNITS,
  METAL_FORMS,
  MODULE_KEYS,
  type ModuleKey,
  PROPERTY_ASSET_KINDS,
  SUPPORTED_CURRENCIES,
  TRESO_EXCLUDED_SECURITY_MODULES,
  type Visibility,
  type Wave3ProposalKind,
} from "@tresorium/core";
import {
  Badge,
  formatMinorForInput,
  parseLocaleDecimalToMinor,
  PRIVACY_MASK_TEXT,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import type {
  BuildOverridesResult,
  TresoReferenceAccount,
  TresoReferenceAsset,
  TresoReferenceCategory,
  TresoReferenceData,
  TresoReferencePortfolio,
} from "../ActionPreviewCard.js";
import type { AiProposalViewDto } from "../tresoChatStore.js";

const SELECT_NONE = "__none__";
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_DECIMAL_RE = /^\d+(?:[.,]\d{1,12})?$/;

const EXCLUDED_SECURITY_SET: ReadonlySet<string> = new Set(
  TRESO_EXCLUDED_SECURITY_MODULES,
);

const TOGGLEABLE_MODULES: readonly ModuleKey[] = MODULE_KEYS.filter(
  (m) => !EXCLUDED_SECURITY_SET.has(m),
);

export interface Wave3DraftState {
  // propose_manual_valuation
  readonly valuationPriceDecimal: string;
  readonly valuationDay: string;
  readonly valuationCurrency: string;
  readonly valuationMic: string;
  // propose_crypto_holding
  readonly cryptoQuantityAtoms: string;
  readonly cryptoQuantityScale: number;
  readonly cryptoCostBasisDecimal: string;
  readonly cryptoCostBasisCurrency: string;
  readonly cryptoAcquiredAt: string;
  readonly cryptoTaxDay: string;
  readonly cryptoNotes: string;
  // propose_metal_holding
  readonly metalName: string;
  readonly metalForm: string;
  readonly metalUnits: string;
  readonly metalGrossWeight: string;
  readonly metalGrossUnit: string;
  readonly metalPurity: string;
  readonly metalAcquiredOn: string;
  readonly metalCostDecimal: string;
  readonly metalCostCurrency: string;
  readonly metalNotes: string;
  // propose_bond_lot
  readonly bondSeries: string;
  readonly bondUnits: string;
  readonly bondBoughtOn: string;
  readonly bondPortfolioId: string;
  readonly bondNotes: string;
  // propose_portfolio_trade
  readonly tradeOccurredAt: string;
  readonly tradeTaxDay: string;
  readonly tradeQuantityAtoms: string;
  readonly tradeQuantityScale: number | null;
  readonly tradeGrossDecimal: string;
  readonly tradeGrossCurrency: string;
  readonly tradeFeeDecimal: string;
  readonly tradeFeeCurrency: string;
  readonly tradeSettlementAccountId: string;
  readonly tradePostCashMovement: boolean;
  // propose_property_asset
  readonly propertyAssetKind: string;
  readonly propertyName: string;
  readonly propertyCurrency: string;
  readonly propertyAcquiredOn: string;
  readonly propertyCostDecimal: string;
  readonly propertyNotes: string;
  // propose_asset_cost
  readonly assetCostAssetId: string;
  readonly assetCostKind: string;
  readonly assetCostHasTx: boolean;
  readonly assetCostAccountId: string;
  readonly assetCostAmountDecimal: string;
  readonly assetCostCurrency: string;
  readonly assetCostBookedOn: string;
  readonly assetCostPayee: string;
  readonly assetCostCategoryId: string;
  // propose_business_cost
  readonly businessHasTx: boolean;
  readonly businessAssetId: string;
  readonly businessAccountId: string;
  readonly businessBookedOn: string;
  readonly businessPayee: string;
  readonly businessCategoryId: string;
  readonly businessNetDecimal: string;
  readonly businessVatDecimal: string;
  readonly businessDeductibleVatDecimal: string;
  readonly businessKupDecimal: string;
  readonly businessCostCenter: string;
  readonly businessCurrency: string;
  // propose_budget_update
  readonly budgetName: string;
  readonly budgetLimitDecimal: string;
  readonly budgetPeriodKind: string;
  readonly budgetRollover: boolean;
  readonly budgetArchived: boolean;
  // propose_goal_update
  readonly goalName: string;
  readonly goalTargetDecimal: string;
  readonly goalCurrency: string;
  readonly goalTargetOn: string;
  readonly goalFundingMode: string;
  readonly goalDedicatedAccountId: string;
  readonly goalNotes: string;
  readonly goalArchived: boolean;
  readonly initialGoalName: string;
  readonly initialGoalTargetDecimal: string;
  readonly initialGoalCurrency: string;
  readonly initialGoalTargetOn: string;
  readonly initialGoalFundingMode: string;
  readonly initialGoalDedicatedAccountId: string;
  readonly initialGoalNotes: string;
  readonly initialGoalArchived: boolean;
  // propose_rule_update
  readonly ruleName: string;
  readonly rulePattern: string;
  readonly ruleMatchField: "payee" | "title" | "both" | "";
  readonly ruleCategoryId: string;
  readonly rulePriority: string;
  readonly ruleEnabled: boolean;
  readonly initialRuleName: string;
  readonly initialRulePattern: string;
  readonly initialRuleMatchField: "payee" | "title" | "both" | "";
  readonly initialRuleCategoryId: string;
  readonly initialRulePriority: string;
  readonly initialRuleEnabled: boolean;
  // propose_workspace_modules
  readonly beforeEnabledModules: readonly ModuleKey[];
  readonly enableModules: readonly ModuleKey[];
  readonly disableModules: readonly ModuleKey[];
  readonly initialEnableModules: readonly ModuleKey[];
  readonly initialDisableModules: readonly ModuleKey[];
  readonly autoAddedParentModules: readonly ModuleKey[];
}

function isStrictlyPositiveDecimal(value: string): boolean {
  return POSITIVE_DECIMAL_RE.test(value) && !/^0+(?:[.,]0+)?$/.test(value);
}

function asRecord(val: unknown): Readonly<Record<string, unknown>> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Readonly<Record<string, unknown>>;
  }
  return {};
}

function asStr(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

function asModuleArray(val: unknown): ModuleKey[] {
  if (!Array.isArray(val)) return [];
  const allowed = new Set<string>(TOGGLEABLE_MODULES);
  return val.filter(
    (item): item is ModuleKey =>
      typeof item === "string" && allowed.has(item),
  );
}

function formatAbsMinor(
  raw: unknown,
  currency: string,
  fmtLocale: string,
): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) return "";
  try {
    const big = BigInt(trimmed);
    return formatMinorForInput(big < 0n ? -big : big, currency, fmtLocale);
  } catch {
    return "";
  }
}

function checkNoCardSecrets(values: ReadonlyArray<string>): boolean {
  for (const val of values) {
    if (!val) continue;
    try {
      assertNoCardSecretsInText(val, "field");
    } catch {
      return false;
    }
  }
  return true;
}

export function createInitialWave3Draft(
  proposal: AiProposalViewDto,
  baseCurrency: string,
  fmtLocale: string,
): Wave3DraftState {
  const payload = asRecord(proposal.actionPayload);
  const before = asRecord(payload.before);

  const currency = asStr(payload.currency ?? before.currency) || baseCurrency;
  const costBasisCurrency = asStr(payload.costBasisCurrency) || baseCurrency;
  const metalCostCurrency = asStr(payload.costCurrency) || baseCurrency;
  const tradeGrossCurrency = asStr(payload.grossCurrency) || baseCurrency;
  const tradeFeeCurrency = asStr(payload.feeCurrency) || baseCurrency;
  const goalCurrency =
    asStr(payload.currency ?? before.currency) || baseCurrency;

  const mfRaw = payload.matchField ?? before.matchField;
  const ruleMatchField: "payee" | "title" | "both" | "" =
    mfRaw === "payee" || mfRaw === "title" || mfRaw === "both" ? mfRaw : "";

  const goalName = asStr(payload.name ?? before.name);
  const goalTargetDecimal = formatAbsMinor(
    payload.targetMinor ?? before.targetMinor,
    goalCurrency,
    fmtLocale,
  );
  const goalTargetOn = asStr(
    payload.targetOn !== undefined ? payload.targetOn : before.targetOn,
  );
  const goalFundingMode = asStr(
    payload.fundingMode ?? before.fundingMode,
    "envelope",
  );
  const goalDedicatedAccountId = asStr(
    payload.dedicatedAccountId !== undefined
      ? payload.dedicatedAccountId
      : before.dedicatedAccountId,
  );
  const goalNotes = asStr(
    payload.notes !== undefined ? payload.notes : before.notes,
  );
  const goalArchived =
    payload.archived !== undefined
      ? payload.archived === true
      : before.archived === true;

  const ruleName = asStr(payload.name ?? before.name);
  const rulePattern = asStr(payload.pattern ?? before.pattern);
  const ruleCategoryId = asStr(payload.categoryId ?? before.categoryId);
  const rulePriority = String(payload.priority ?? before.priority ?? 100);
  const ruleEnabled =
    payload.enabled !== undefined
      ? payload.enabled === true
      : before.enabled !== false;

  const initialEnableModules = asModuleArray(payload.enableModules);
  const initialDisableModules = asModuleArray(payload.disableModules);
  const initialAutoAdded = asModuleArray(payload.autoAddedParentModules);
  let beforeEnabledModules: ModuleKey[];
  if (Array.isArray(payload.beforeEnabledModules)) {
    beforeEnabledModules = asModuleArray(payload.beforeEnabledModules);
  } else {
    const enableSet = new Set<ModuleKey>(initialEnableModules);
    const autoSet = new Set<ModuleKey>(initialAutoAdded);
    const inferred = new Set<ModuleKey>();
    for (const mod of initialEnableModules) {
      for (const parent of getRequiredModules(mod)) {
        if (!enableSet.has(parent) && !autoSet.has(parent)) {
          inferred.add(parent);
        }
      }
    }
    beforeEnabledModules = MODULE_KEYS.filter((k) => inferred.has(k));
  }
  const autoAddedParentModules = recomputeAutoAddedParentModules(
    beforeEnabledModules,
    initialEnableModules,
    initialDisableModules,
  );

  return {
    valuationPriceDecimal: asStr(payload.priceDecimal),
    valuationDay: asStr(payload.valuationDay),
    valuationCurrency: currency,
    valuationMic: asStr(payload.mic),
    cryptoQuantityAtoms: asStr(payload.quantityAtoms),
    cryptoQuantityScale:
      typeof payload.quantityScale === "number" ? payload.quantityScale : 8,
    cryptoCostBasisDecimal: formatAbsMinor(
      payload.costBasisMinor,
      costBasisCurrency,
      fmtLocale,
    ),
    cryptoCostBasisCurrency: costBasisCurrency,
    cryptoAcquiredAt: asStr(payload.acquiredAt),
    cryptoTaxDay: asStr(payload.taxDay),
    cryptoNotes: asStr(payload.notes),
    metalName: asStr(payload.name),
    metalForm: asStr(payload.form, "coin"),
    metalUnits:
      typeof payload.units === "number" ? String(payload.units) : "1",
    metalGrossWeight: asStr(payload.grossWeight),
    metalGrossUnit: asStr(payload.grossUnit, "g"),
    metalPurity: asStr(payload.purityPerMille),
    metalAcquiredOn: asStr(payload.acquiredOn),
    metalCostDecimal: formatAbsMinor(
      payload.costMinor,
      metalCostCurrency,
      fmtLocale,
    ),
    metalCostCurrency,
    metalNotes: asStr(payload.notes),
    bondSeries: asStr(payload.series),
    bondUnits: typeof payload.units === "number" ? String(payload.units) : "1",
    bondBoughtOn: asStr(payload.boughtOn),
    bondPortfolioId: asStr(payload.portfolioId),
    bondNotes: asStr(payload.notes),
    tradeOccurredAt: asStr(payload.occurredAt),
    tradeTaxDay: asStr(payload.taxDay),
    tradeQuantityAtoms: asStr(payload.quantityAtoms),
    tradeQuantityScale:
      typeof payload.quantityScale === "number" ? payload.quantityScale : null,
    tradeGrossDecimal: formatAbsMinor(
      payload.grossMinor,
      tradeGrossCurrency,
      fmtLocale,
    ),
    tradeGrossCurrency,
    tradeFeeDecimal: formatAbsMinor(
      payload.feeMinor,
      tradeFeeCurrency,
      fmtLocale,
    ),
    tradeFeeCurrency,
    tradeSettlementAccountId: asStr(payload.settlementAccountId),
    tradePostCashMovement: payload.postCashMovement === true,
    propertyAssetKind: asStr(payload.assetKind, "real_estate"),
    propertyName: asStr(payload.name),
    propertyCurrency: currency,
    propertyAcquiredOn: asStr(payload.acquiredOn),
    propertyCostDecimal: formatAbsMinor(
      payload.acquisitionCostMinor,
      currency,
      fmtLocale,
    ),
    propertyNotes: asStr(payload.notes),
    assetCostAssetId: asStr(payload.assetId),
    assetCostKind: asStr(payload.kind, "maintenance"),
    assetCostHasTx: Boolean(payload.transactionId),
    assetCostAccountId: asStr(payload.accountId),
    assetCostAmountDecimal: formatAbsMinor(
      payload.amountMinor,
      currency,
      fmtLocale,
    ),
    assetCostCurrency: currency,
    assetCostBookedOn: asStr(payload.bookedOn),
    assetCostPayee: asStr(payload.payee),
    assetCostCategoryId: asStr(payload.categoryId),
    businessHasTx: Boolean(payload.transactionId),
    businessAssetId: asStr(payload.assetId),
    businessAccountId: asStr(payload.accountId),
    businessBookedOn: asStr(payload.bookedOn),
    businessPayee: asStr(payload.payee),
    businessCategoryId: asStr(payload.categoryId),
    businessNetDecimal: formatAbsMinor(payload.netMinor, currency, fmtLocale),
    businessVatDecimal: formatAbsMinor(payload.vatMinor, currency, fmtLocale),
    businessDeductibleVatDecimal: formatAbsMinor(
      payload.deductibleVatMinor,
      currency,
      fmtLocale,
    ),
    businessKupDecimal: formatAbsMinor(payload.kupMinor, currency, fmtLocale),
    businessCostCenter: asStr(payload.costCenter),
    businessCurrency: currency,
    budgetName: asStr(payload.name ?? before.name),
    budgetLimitDecimal: formatAbsMinor(
      payload.limitMinor ?? before.limitMinor,
      baseCurrency,
      fmtLocale,
    ),
    budgetPeriodKind: asStr(
      payload.periodKind ?? before.periodKind,
      "monthly",
    ),
    budgetRollover:
      payload.rollover !== undefined
        ? payload.rollover === true
        : before.rollover === true,
    budgetArchived:
      payload.archived !== undefined
        ? payload.archived === true
        : before.archived === true,
    goalName,
    goalTargetDecimal,
    goalCurrency,
    goalTargetOn,
    goalFundingMode,
    goalDedicatedAccountId,
    goalNotes,
    goalArchived,
    initialGoalName: goalName,
    initialGoalTargetDecimal: goalTargetDecimal,
    initialGoalCurrency: goalCurrency,
    initialGoalTargetOn: goalTargetOn,
    initialGoalFundingMode: goalFundingMode,
    initialGoalDedicatedAccountId: goalDedicatedAccountId,
    initialGoalNotes: goalNotes,
    initialGoalArchived: goalArchived,
    ruleName,
    rulePattern,
    ruleMatchField,
    ruleCategoryId,
    rulePriority,
    ruleEnabled,
    initialRuleName: ruleName,
    initialRulePattern: rulePattern,
    initialRuleMatchField: ruleMatchField,
    initialRuleCategoryId: ruleCategoryId,
    initialRulePriority: rulePriority,
    initialRuleEnabled: ruleEnabled,
    beforeEnabledModules,
    enableModules: initialEnableModules,
    disableModules: initialDisableModules,
    initialEnableModules,
    initialDisableModules,
    autoAddedParentModules,
  };
}

export function recomputeAutoAddedParentModules(
  beforeEnabledModules: readonly ModuleKey[],
  enableModules: readonly ModuleKey[],
  disableModules: readonly ModuleKey[],
): ModuleKey[] {
  const currentSet = new Set<ModuleKey>(beforeEnabledModules);
  const enableSet = new Set<ModuleKey>(enableModules);
  const disableSet = new Set<ModuleKey>(disableModules);
  const autoSet = new Set<ModuleKey>();
  for (const mod of enableModules) {
    for (const parent of getRequiredModules(mod)) {
      if (
        !currentSet.has(parent) &&
        !enableSet.has(parent) &&
        !disableSet.has(parent)
      ) {
        autoSet.add(parent);
      }
    }
  }
  return MODULE_KEYS.filter((k) => autoSet.has(k));
}

export function toggleWorkspaceModuleDraft(
  prev: Wave3DraftState,
  bucket: "enable" | "disable",
  modKey: ModuleKey,
): Wave3DraftState {
  if (bucket === "enable") {
    const exists = prev.enableModules.includes(modKey);
    const nextEnable = exists
      ? prev.enableModules.filter((m) => m !== modKey)
      : [...prev.enableModules, modKey];
    const nextDisable = prev.disableModules.filter((m) => m !== modKey);
    return {
      ...prev,
      enableModules: nextEnable,
      disableModules: nextDisable,
      autoAddedParentModules: recomputeAutoAddedParentModules(
        prev.beforeEnabledModules,
        nextEnable,
        nextDisable,
      ),
    };
  }
  const exists = prev.disableModules.includes(modKey);
  const nextDisable = exists
    ? prev.disableModules.filter((m) => m !== modKey)
    : [...prev.disableModules, modKey];
  const nextEnable = prev.enableModules.filter((m) => m !== modKey);
  return {
    ...prev,
    disableModules: nextDisable,
    enableModules: nextEnable,
    autoAddedParentModules: recomputeAutoAddedParentModules(
      prev.beforeEnabledModules,
      nextEnable,
      nextDisable,
    ),
  };
}

export function applyWave3ScopeToggle(
  w3: Wave3DraftState,
  nextVisibility: Visibility,
  referenceData: TresoReferenceData,
): Wave3DraftState {
  const validAccIds = new Set(
    referenceData.accounts
      .filter((a) => !a.archivedAt && a.visibility === nextVisibility)
      .map((a) => a.id),
  );
  const validCatIds = new Set(
    referenceData.categories
      .filter((c) => !c.archivedAt && c.visibility === nextVisibility)
      .map((c) => c.id),
  );
  const validPortfolioIds = new Set(
    (referenceData.portfolios ?? [])
      .filter((p) => !p.archivedAt && p.visibility === nextVisibility)
      .map((p) => p.id),
  );
  const validAssetIds = new Set(
    (referenceData.assets ?? [])
      .filter((a) => !a.archivedAt && a.visibility === nextVisibility)
      .map((a) => a.id),
  );
  return {
    ...w3,
    bondPortfolioId: validPortfolioIds.has(w3.bondPortfolioId)
      ? w3.bondPortfolioId
      : "",
    tradeSettlementAccountId: validAccIds.has(w3.tradeSettlementAccountId)
      ? w3.tradeSettlementAccountId
      : "",
    assetCostAssetId: validAssetIds.has(w3.assetCostAssetId)
      ? w3.assetCostAssetId
      : "",
    assetCostAccountId: validAccIds.has(w3.assetCostAccountId)
      ? w3.assetCostAccountId
      : "",
    assetCostCategoryId: validCatIds.has(w3.assetCostCategoryId)
      ? w3.assetCostCategoryId
      : "",
    businessAssetId: validAssetIds.has(w3.businessAssetId)
      ? w3.businessAssetId
      : "",
    businessAccountId: validAccIds.has(w3.businessAccountId)
      ? w3.businessAccountId
      : "",
    businessCategoryId: validCatIds.has(w3.businessCategoryId)
      ? w3.businessCategoryId
      : "",
    goalDedicatedAccountId: validAccIds.has(w3.goalDedicatedAccountId)
      ? w3.goalDedicatedAccountId
      : "",
    ruleCategoryId: validCatIds.has(w3.ruleCategoryId) ? w3.ruleCategoryId : "",
  };
}

export function buildWave3ApprovalOverrides(params: {
  readonly proposal: AiProposalViewDto;
  readonly w3: Wave3DraftState;
  readonly scopeVisibility: Visibility;
  readonly allowVis: boolean;
  readonly baseCurrency: string;
}): BuildOverridesResult {
  const { proposal, w3, scopeVisibility, allowVis, baseCurrency } = params;
  const kind = proposal.proposalKind as Wave3ProposalKind;
  const payload = asRecord(proposal.actionPayload);

  switch (kind) {
    case "propose_manual_valuation": {
      const cleanedPrice = w3.valuationPriceDecimal.trim().replace(",", ".");
      if (!isStrictlyPositiveDecimal(cleanedPrice)) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(w3.valuationDay.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      const overrides: Record<string, unknown> = {
        priceDecimal: cleanedPrice,
        valuationDay: w3.valuationDay.trim(),
        currency: w3.valuationCurrency || baseCurrency,
        mic: w3.valuationMic.trim() || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_crypto_holding": {
      if (!checkNoCardSecrets([w3.cryptoNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (!/^\d{1,19}$/.test(w3.cryptoQuantityAtoms.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const overrides: Record<string, unknown> = {
        quantityAtoms: w3.cryptoQuantityAtoms.trim(),
        quantityScale: w3.cryptoQuantityScale,
        notes: w3.cryptoNotes.trim() || null,
      };
      if (w3.cryptoAcquiredAt.trim().length >= 10) {
        overrides.acquiredAt = w3.cryptoAcquiredAt.trim();
      }
      if (ISO_DAY_RE.test(w3.cryptoTaxDay.trim())) {
        overrides.taxDay = w3.cryptoTaxDay.trim();
      }
      if (w3.cryptoCostBasisDecimal.trim().length > 0) {
        const cb = parseLocaleDecimalToMinor(
          w3.cryptoCostBasisDecimal,
          w3.cryptoCostBasisCurrency || baseCurrency,
        );
        if (cb === null || cb < 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.costBasisMinor = cb.toString(10);
        overrides.costBasisCurrency = w3.cryptoCostBasisCurrency || baseCurrency;
      }
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_metal_holding": {
      if (!checkNoCardSecrets([w3.metalName, w3.metalNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w3.metalName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const unitsNum = Number.parseInt(w3.metalUnits.trim(), 10);
      if (!Number.isInteger(unitsNum) || unitsNum < 1 || unitsNum > 100_000) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const cleanedWeight = w3.metalGrossWeight.trim().replace(",", ".");
      if (!isStrictlyPositiveDecimal(cleanedWeight)) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const costMinor = parseLocaleDecimalToMinor(
        w3.metalCostDecimal,
        w3.metalCostCurrency || baseCurrency,
      );
      if (costMinor === null || costMinor < 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(w3.metalAcquiredOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      const overrides: Record<string, unknown> = {
        name: w3.metalName.trim(),
        form: w3.metalForm,
        units: unitsNum,
        grossWeight: cleanedWeight,
        grossUnit: w3.metalGrossUnit,
        acquiredOn: w3.metalAcquiredOn.trim(),
        costMinor: costMinor.toString(10),
        costCurrency: w3.metalCostCurrency || baseCurrency,
        notes: w3.metalNotes.trim() || null,
      };
      const cleanedPurity = w3.metalPurity.trim().replace(",", ".");
      if (cleanedPurity && isStrictlyPositiveDecimal(cleanedPurity)) {
        overrides.purityPerMille = cleanedPurity;
      }
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_bond_lot": {
      if (!checkNoCardSecrets([w3.bondSeries, w3.bondNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w3.bondSeries.trim().length < 3) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const unitsNum = Number.parseInt(w3.bondUnits.trim(), 10);
      if (!Number.isInteger(unitsNum) || unitsNum < 1 || unitsNum > 1_000_000) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(w3.bondBoughtOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      const overrides: Record<string, unknown> = {
        series: w3.bondSeries.trim().toUpperCase(),
        units: unitsNum,
        boughtOn: w3.bondBoughtOn.trim(),
        portfolioId: w3.bondPortfolioId || null,
        notes: w3.bondNotes.trim() || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_portfolio_trade": {
      const overrides: Record<string, unknown> = {
        postCashMovement: w3.tradePostCashMovement,
        settlementAccountId: w3.tradeSettlementAccountId || null,
      };
      if (w3.tradeOccurredAt.trim().length >= 10) {
        overrides.occurredAt = w3.tradeOccurredAt.trim();
      }
      if (ISO_DAY_RE.test(w3.tradeTaxDay.trim())) {
        overrides.taxDay = w3.tradeTaxDay.trim();
      }
      if (w3.tradeQuantityAtoms.trim().length > 0) {
        if (!/^[1-9]\d{0,18}$/.test(w3.tradeQuantityAtoms.trim())) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.quantityAtoms = w3.tradeQuantityAtoms.trim();
        if (w3.tradeQuantityScale !== null) {
          overrides.quantityScale = w3.tradeQuantityScale;
        }
      }
      if (w3.tradeGrossDecimal.trim().length > 0) {
        const gross = parseLocaleDecimalToMinor(
          w3.tradeGrossDecimal,
          w3.tradeGrossCurrency || baseCurrency,
        );
        if (gross === null || gross <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.grossMinor = gross.toString(10);
        overrides.grossCurrency = w3.tradeGrossCurrency || baseCurrency;
      }
      if (w3.tradeFeeDecimal.trim().length > 0) {
        const fee = parseLocaleDecimalToMinor(
          w3.tradeFeeDecimal,
          w3.tradeFeeCurrency || baseCurrency,
        );
        if (fee === null || fee < 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.feeMinor = fee.toString(10);
        overrides.feeCurrency = w3.tradeFeeCurrency || baseCurrency;
      }
      return { ok: true, overrides };
    }

    case "propose_property_asset": {
      if (!checkNoCardSecrets([w3.propertyName, w3.propertyNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (w3.propertyName.trim().length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const cost = parseLocaleDecimalToMinor(
        w3.propertyCostDecimal,
        w3.propertyCurrency || baseCurrency,
      );
      if (cost === null || cost < 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      if (!ISO_DAY_RE.test(w3.propertyAcquiredOn.trim())) {
        return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
      }
      const overrides: Record<string, unknown> = {
        assetKind: w3.propertyAssetKind,
        name: w3.propertyName.trim(),
        currency: w3.propertyCurrency || baseCurrency,
        acquiredOn: w3.propertyAcquiredOn.trim(),
        acquisitionCostMinor: cost.toString(10),
        notes: w3.propertyNotes.trim() || null,
      };
      if (allowVis) {
        overrides.scopeVisibility = scopeVisibility;
      }
      return { ok: true, overrides };
    }

    case "propose_asset_cost": {
      if (!checkNoCardSecrets([w3.assetCostPayee])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      if (!w3.assetCostAssetId) {
        return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
      }
      const overrides: Record<string, unknown> = {
        assetId: w3.assetCostAssetId,
        kind: w3.assetCostKind,
      };
      if (!w3.assetCostHasTx) {
        if (!w3.assetCostAccountId) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.accountRequired",
          };
        }
        const amt = parseLocaleDecimalToMinor(
          w3.assetCostAmountDecimal,
          w3.assetCostCurrency || baseCurrency,
        );
        if (amt === null || amt <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        if (!ISO_DAY_RE.test(w3.assetCostBookedOn.trim())) {
          return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
        }
        overrides.accountId = w3.assetCostAccountId;
        overrides.amountMinor = amt.toString(10);
        overrides.bookedOn = w3.assetCostBookedOn.trim();
        overrides.payee = w3.assetCostPayee.trim() || null;
        overrides.categoryId = w3.assetCostCategoryId || null;
      }
      return { ok: true, overrides };
    }

    case "propose_business_cost": {
      if (!checkNoCardSecrets([w3.businessPayee, w3.businessCostCenter])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const ccy = w3.businessCurrency || baseCurrency;
      const net = parseLocaleDecimalToMinor(w3.businessNetDecimal, ccy);
      const vat = parseLocaleDecimalToMinor(w3.businessVatDecimal, ccy);
      if (net === null || net < 0n || vat === null || vat < 0n || net + vat <= 0n) {
        return { ok: false, errorKey: "tresoAction.validation.amountRequired" };
      }
      const overrides: Record<string, unknown> = {
        netMinor: net.toString(10),
        vatMinor: vat.toString(10),
        assetId: w3.businessAssetId || null,
        costCenter: w3.businessCostCenter.trim() || null,
      };
      if (w3.businessDeductibleVatDecimal.trim().length > 0) {
        const dVat = parseLocaleDecimalToMinor(
          w3.businessDeductibleVatDecimal,
          ccy,
        );
        if (dVat === null || dVat < 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.deductibleVatMinor = dVat.toString(10);
      }
      if (w3.businessKupDecimal.trim().length > 0) {
        const kup = parseLocaleDecimalToMinor(w3.businessKupDecimal, ccy);
        if (kup === null || kup < 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.kupMinor = kup.toString(10);
      }
      if (!w3.businessHasTx) {
        if (!w3.businessAccountId) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.accountRequired",
          };
        }
        if (!ISO_DAY_RE.test(w3.businessBookedOn.trim())) {
          return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
        }
        overrides.accountId = w3.businessAccountId;
        overrides.bookedOn = w3.businessBookedOn.trim();
        overrides.payee = w3.businessPayee.trim() || null;
        overrides.categoryId = w3.businessCategoryId || null;
      }
      return { ok: true, overrides };
    }

    case "propose_budget_update": {
      if (!checkNoCardSecrets([w3.budgetName])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {
        periodKind: w3.budgetPeriodKind,
        rollover: w3.budgetRollover,
        archived: w3.budgetArchived,
      };
      if (w3.budgetName.trim()) overrides.name = w3.budgetName.trim();
      if (w3.budgetLimitDecimal.trim().length > 0) {
        const limit = parseLocaleDecimalToMinor(
          w3.budgetLimitDecimal,
          baseCurrency,
        );
        if (limit === null || limit <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.limitMinor = limit.toString(10);
      }
      return { ok: true, overrides };
    }

    case "propose_goal_update": {
      if (!checkNoCardSecrets([w3.goalName, w3.goalNotes])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {};
      if (w3.goalName.trim() !== w3.initialGoalName.trim()) {
        if (w3.goalName.trim().length === 0) {
          return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
        }
        overrides.name = w3.goalName.trim();
      }
      const targetChanged =
        w3.goalTargetDecimal.trim() !== w3.initialGoalTargetDecimal.trim() ||
        (w3.goalCurrency || baseCurrency) !==
          (w3.initialGoalCurrency || baseCurrency);
      if (targetChanged) {
        const target = parseLocaleDecimalToMinor(
          w3.goalTargetDecimal,
          w3.goalCurrency || baseCurrency,
        );
        if (target === null || target <= 0n) {
          return {
            ok: false,
            errorKey: "tresoAction.validation.amountRequired",
          };
        }
        overrides.targetMinor = target.toString(10);
        overrides.currency = w3.goalCurrency || baseCurrency;
      }
      if (w3.goalTargetOn.trim() !== w3.initialGoalTargetOn.trim()) {
        if (w3.goalTargetOn.trim().length === 0) {
          overrides.targetOn = null;
        } else if (ISO_DAY_RE.test(w3.goalTargetOn.trim())) {
          overrides.targetOn = w3.goalTargetOn.trim();
        } else {
          return { ok: false, errorKey: "tresoAction.validation.dateRequired" };
        }
      }
      if (w3.goalFundingMode !== w3.initialGoalFundingMode) {
        overrides.fundingMode = w3.goalFundingMode;
      }
      if (w3.goalDedicatedAccountId !== w3.initialGoalDedicatedAccountId) {
        overrides.dedicatedAccountId = w3.goalDedicatedAccountId || null;
      }
      if (w3.goalNotes.trim() !== w3.initialGoalNotes.trim()) {
        overrides.notes = w3.goalNotes.trim() || null;
      }
      if (w3.goalArchived !== w3.initialGoalArchived) {
        overrides.archived = w3.goalArchived;
      }
      return { ok: true, overrides };
    }

    case "propose_rule_update": {
      if (!checkNoCardSecrets([w3.ruleName, w3.rulePattern])) {
        return { ok: false, errorKey: "assistant.errors.cardSecretForbidden" };
      }
      const overrides: Record<string, unknown> = {};
      if (w3.ruleName.trim() !== w3.initialRuleName.trim()) {
        if (w3.ruleName.trim().length === 0) {
          return { ok: false, errorKey: "tresoAction.validation.nameRequired" };
        }
        overrides.name = w3.ruleName.trim();
      }
      if (w3.rulePriority.trim() !== w3.initialRulePriority.trim()) {
        const prio = Number.parseInt(w3.rulePriority.trim(), 10);
        if (Number.isInteger(prio) && prio >= 1 && prio <= 10000) {
          overrides.priority = prio;
        }
      }
      if (w3.ruleEnabled !== w3.initialRuleEnabled) {
        overrides.enabled = w3.ruleEnabled;
      }
      if (w3.ruleCategoryId !== w3.initialRuleCategoryId && w3.ruleCategoryId) {
        overrides.categoryId = w3.ruleCategoryId;
      }
      // Strictly omit untouched pattern & matchField so non-text / regex filters are NEVER destroyed!
      const patternChanged =
        w3.rulePattern.trim() !== w3.initialRulePattern.trim();
      const matchFieldChanged =
        w3.ruleMatchField !== w3.initialRuleMatchField &&
        w3.ruleMatchField !== "";
      if (patternChanged) {
        if (w3.rulePattern.trim().length > 0) {
          overrides.pattern = w3.rulePattern.trim();
        }
      }
      if (matchFieldChanged) {
        overrides.matchField = w3.ruleMatchField;
      }
      return { ok: true, overrides };
    }

    case "propose_workspace_modules": {
      if (w3.enableModules.length === 0 && w3.disableModules.length === 0) {
        return { ok: false, errorKey: "tresoAction.validation.moduleRequired" };
      }
      return {
        ok: true,
        overrides: {
          enableModules: [...w3.enableModules],
          disableModules: [...w3.disableModules],
        },
      };
    }
  }
}

export interface Wave3ActionFieldsProps {
  readonly kind: Wave3ProposalKind;
  readonly draft: Wave3DraftState;
  readonly onChange: (updater: (prev: Wave3DraftState) => Wave3DraftState) => void;
  readonly isPrivacyHidden: boolean;
  readonly fieldGridClass: string;
  readonly fieldCardGridClass: string;
  readonly fieldFullSpanClass: string;
  readonly scopedAccounts: readonly TresoReferenceAccount[];
  readonly scopedCategories: readonly TresoReferenceCategory[];
  readonly scopedPortfolios: readonly TresoReferencePortfolio[];
  readonly scopedAssets: readonly TresoReferenceAsset[];
}

const INPUT_CLASS =
  "min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 text-xs text-[var(--tr-fg)] md:min-h-[34px]";
const MONO_INPUT_CLASS =
  "min-h-[44px] w-full rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg)] md:min-h-[34px]";
const MASKED_BOX_CLASS =
  "flex min-h-[34px] w-full items-center rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-2.5 py-1 font-mono text-xs text-[var(--tr-fg-muted)]";

export function Wave3ActionFields({
  kind,
  draft,
  onChange,
  isPrivacyHidden,
  fieldCardGridClass,
  fieldFullSpanClass,
  scopedAccounts,
  scopedCategories,
  scopedPortfolios,
  scopedAssets,
}: Wave3ActionFieldsProps): React.JSX.Element | null {
  const { t } = useTranslation();

  switch (kind) {
    case "propose_manual_valuation":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-manual-valuation"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.price")} ({draft.valuationCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.valuationPriceDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    valuationPriceDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.price")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.currency")}
            </label>
            <Select
              value={draft.valuationCurrency}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, valuationCurrency: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.currency")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SUPPORTED_CURRENCIES.map((ccy) => (
                  <SelectItem key={ccy} value={ccy}>
                    {ccy}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.valuationDay")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.valuationDay}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, valuationDay: e.target.value }))
              }
              aria-label={t("tresoAction.fields.valuationDay")}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_crypto_holding":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-crypto-holding"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.quantityAtoms")}
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="numeric"
                value={draft.cryptoQuantityAtoms}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    cryptoQuantityAtoms: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.quantityAtoms")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.costBasis")} (
              {draft.cryptoCostBasisCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.cryptoCostBasisDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    cryptoCostBasisDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.costBasis")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.dateLabel")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.cryptoTaxDay || draft.cryptoAcquiredAt.slice(0, 10)}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  cryptoAcquiredAt: e.target.value,
                  cryptoTaxDay: e.target.value,
                }))
              }
              aria-label={t("quickEntry.dateLabel")}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_metal_holding":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-metal-holding"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.metalName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, metalName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.form")}
            </label>
            <Select
              value={draft.metalForm}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, metalForm: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.form")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {METAL_FORMS.map((mf) => (
                  <SelectItem key={mf} value={mf}>
                    {t(`tresoAction.metalForms.${mf}`, { defaultValue: mf })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.units")}
            </label>
            <input
              type="number"
              min={1}
              max={100000}
              value={draft.metalUnits}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, metalUnits: e.target.value }))
              }
              aria-label={t("tresoAction.fields.units")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.weight")}
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                inputMode="decimal"
                value={draft.metalGrossWeight}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    metalGrossWeight: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.weight")}
                className={MONO_INPUT_CLASS}
              />
              <Select
                value={draft.metalGrossUnit}
                onValueChange={(val) =>
                  onChange((prev) => ({ ...prev, metalGrossUnit: val }))
                }
              >
                <SelectTrigger aria-label={t("tresoAction.fields.weightUnit")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METAL_DISPLAY_UNITS.map((u) => (
                    <SelectItem key={u} value={u}>
                      {u}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.costBasis")} ({draft.metalCostCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.metalCostDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    metalCostDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.costBasis")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
        </div>
      );

    case "propose_bond_lot":
      return (
        <div className={fieldCardGridClass} data-testid="wave3-fields-bond-lot">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.series")}
            </label>
            <input
              type="text"
              value={draft.bondSeries}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, bondSeries: e.target.value }))
              }
              aria-label={t("tresoAction.fields.series")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.units")}
            </label>
            <input
              type="number"
              min={1}
              max={1000000}
              value={draft.bondUnits}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, bondUnits: e.target.value }))
              }
              aria-label={t("tresoAction.fields.units")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.dateLabel")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.bondBoughtOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, bondBoughtOn: e.target.value }))
              }
              aria-label={t("quickEntry.dateLabel")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          {scopedPortfolios.length > 0 ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.portfolio")}
              </label>
              <Select
                value={draft.bondPortfolioId || SELECT_NONE}
                onValueChange={(val) =>
                  onChange((prev) => ({
                    ...prev,
                    bondPortfolioId: val === SELECT_NONE ? "" : val,
                  }))
                }
              >
                <SelectTrigger aria-label={t("tresoAction.fields.portfolio")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE}>
                    {t("tresoAction.fields.noneSelected")}
                  </SelectItem>
                  {scopedPortfolios.map((pf) => (
                    <SelectItem key={pf.id} value={pf.id}>
                      {`${pf.name} (${pf.currency})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
      );

    case "propose_portfolio_trade":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-portfolio-trade"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.amountLabel")} ({draft.tradeGrossCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.tradeGrossDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    tradeGrossDecimal: e.target.value,
                  }))
                }
                aria-label={t("quickEntry.amountLabel")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.dateLabel")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.tradeTaxDay || draft.tradeOccurredAt.slice(0, 10)}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  tradeOccurredAt: e.target.value,
                  tradeTaxDay: e.target.value,
                }))
              }
              aria-label={t("quickEntry.dateLabel")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.accountLabel")}
            </label>
            <Select
              value={draft.tradeSettlementAccountId || SELECT_NONE}
              onValueChange={(val) =>
                onChange((prev) => ({
                  ...prev,
                  tradeSettlementAccountId: val === SELECT_NONE ? "" : val,
                }))
              }
            >
              <SelectTrigger aria-label={t("quickEntry.accountLabel")}>
                <SelectValue placeholder={t("tresoAction.pickAccount")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_NONE}>
                  {t("tresoAction.fields.noneSelected")}
                </SelectItem>
                {scopedAccounts.map((acc) => (
                  <SelectItem key={acc.id} value={acc.id}>
                    {`${acc.name} (${acc.currency})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label
            className={`flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)] ${fieldFullSpanClass}`}
          >
            <input
              type="checkbox"
              checked={draft.tradePostCashMovement}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  tradePostCashMovement: e.target.checked,
                }))
              }
            />
            <span>{t("tresoAction.fields.postCashMovement")}</span>
          </label>
        </div>
      );

    case "propose_property_asset":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-property-asset"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.propertyName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, propertyName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.kind")}
            </label>
            <Select
              value={draft.propertyAssetKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, propertyAssetKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROPERTY_ASSET_KINDS.map((pk) => (
                  <SelectItem key={pk} value={pk}>
                    {t(`tresoAction.propertyKinds.${pk}`, { defaultValue: pk })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.costBasis")} ({draft.propertyCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.propertyCostDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    propertyCostDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.costBasis")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("quickEntry.dateLabel")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.propertyAcquiredOn}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  propertyAcquiredOn: e.target.value,
                }))
              }
              aria-label={t("quickEntry.dateLabel")}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </div>
      );

    case "propose_asset_cost":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-asset-cost"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.asset")}
            </label>
            <Select
              value={draft.assetCostAssetId || SELECT_NONE}
              onValueChange={(val) =>
                onChange((prev) => ({
                  ...prev,
                  assetCostAssetId: val === SELECT_NONE ? "" : val,
                }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.asset")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_NONE}>
                  {t("tresoAction.fields.noneSelected")}
                </SelectItem>
                {scopedAssets.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.kind")}
            </label>
            <Select
              value={draft.assetCostKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, assetCostKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ASSET_COST_KINDS.map((ck) => (
                  <SelectItem key={ck} value={ck}>
                    {t(`tresoAction.assetCostKinds.${ck}`, { defaultValue: ck })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {!draft.assetCostHasTx ? (
            <>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.amountLabel")} ({draft.assetCostCurrency})
                </label>
                {isPrivacyHidden ? (
                  <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
                ) : (
                  <input
                    type="text"
                    inputMode="decimal"
                    value={draft.assetCostAmountDecimal}
                    onChange={(e) =>
                      onChange((prev) => ({
                        ...prev,
                        assetCostAmountDecimal: e.target.value,
                      }))
                    }
                    aria-label={t("quickEntry.amountLabel")}
                    className={MONO_INPUT_CLASS}
                  />
                )}
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                  {t("quickEntry.accountLabel")}
                </label>
                <Select
                  value={draft.assetCostAccountId || SELECT_NONE}
                  onValueChange={(val) =>
                    onChange((prev) => ({
                      ...prev,
                      assetCostAccountId: val === SELECT_NONE ? "" : val,
                    }))
                  }
                >
                  <SelectTrigger aria-label={t("quickEntry.accountLabel")}>
                    <SelectValue placeholder={t("tresoAction.pickAccount")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_NONE}>
                      {t("tresoAction.pickAccount")}
                    </SelectItem>
                    {scopedAccounts.map((acc) => (
                      <SelectItem key={acc.id} value={acc.id}>
                        {`${acc.name} (${acc.currency})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </>
          ) : null}
        </div>
      );

    case "propose_business_cost":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-business-cost"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.netAmount")} ({draft.businessCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.businessNetDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    businessNetDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.netAmount")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.vatAmount")} ({draft.businessCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.businessVatDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    businessVatDecimal: e.target.value,
                  }))
                }
                aria-label={t("tresoAction.fields.vatAmount")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.costCenter")}
            </label>
            <input
              type="text"
              value={draft.businessCostCenter}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  businessCostCenter: e.target.value,
                }))
              }
              aria-label={t("tresoAction.fields.costCenter")}
              className={INPUT_CLASS}
            />
          </div>
          {!draft.businessHasTx ? (
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("quickEntry.accountLabel")}
              </label>
              <Select
                value={draft.businessAccountId || SELECT_NONE}
                onValueChange={(val) =>
                  onChange((prev) => ({
                    ...prev,
                    businessAccountId: val === SELECT_NONE ? "" : val,
                  }))
                }
              >
                <SelectTrigger aria-label={t("quickEntry.accountLabel")}>
                  <SelectValue placeholder={t("tresoAction.pickAccount")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SELECT_NONE}>
                    {t("tresoAction.pickAccount")}
                  </SelectItem>
                  {scopedAccounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.id}>
                      {`${acc.name} (${acc.currency})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
      );

    case "propose_budget_update":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-budget-update"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.name")}
            </label>
            <input
              type="text"
              value={draft.budgetName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, budgetName: e.target.value }))
              }
              aria-label={t("tresoAction.fields.name")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.limit")}
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.budgetLimitDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    budgetLimitDecimal: e.target.value,
                  }))
                }
                aria-label={t("assistant.proposalFields.limit")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.period")}
            </label>
            <Select
              value={draft.budgetPeriodKind}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, budgetPeriodKind: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.period")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BUDGET_PERIOD_KINDS.map((pk) => (
                  <SelectItem key={pk} value={pk}>
                    {t(`tresoAction.cadences.${pk}`, { defaultValue: pk })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)]">
            <input
              type="checkbox"
              checked={draft.budgetRollover}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  budgetRollover: e.target.checked,
                }))
              }
            />
            <span>{t("tresoAction.fields.rollover")}</span>
          </label>
        </div>
      );

    case "propose_goal_update":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-goal-update"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.goalName")}
            </label>
            <input
              type="text"
              value={draft.goalName}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, goalName: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.goalName")}
              className={INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.target")} ({draft.goalCurrency})
            </label>
            {isPrivacyHidden ? (
              <div className={MASKED_BOX_CLASS}>{PRIVACY_MASK_TEXT}</div>
            ) : (
              <input
                type="text"
                inputMode="decimal"
                value={draft.goalTargetDecimal}
                onChange={(e) =>
                  onChange((prev) => ({
                    ...prev,
                    goalTargetDecimal: e.target.value,
                  }))
                }
                aria-label={t("assistant.proposalFields.target")}
                className={MONO_INPUT_CLASS}
              />
            )}
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.targetDate")}
            </label>
            <input
              type="text"
              inputMode="numeric"
              placeholder="YYYY-MM-DD"
              maxLength={10}
              value={draft.goalTargetOn}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, goalTargetOn: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.targetDate")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoAction.fields.fundingMode")}
            </label>
            <Select
              value={draft.goalFundingMode}
              onValueChange={(val) =>
                onChange((prev) => ({ ...prev, goalFundingMode: val }))
              }
            >
              <SelectTrigger aria-label={t("tresoAction.fields.fundingMode")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GOAL_FUNDING_MODES.map((fm) => (
                  <SelectItem key={fm} value={fm}>
                    {t(`tresoAction.goalFundingModes.${fm}`, {
                      defaultValue: fm,
                    })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      );

    case "propose_rule_update":
      return (
        <div
          className={fieldCardGridClass}
          data-testid="wave3-fields-rule-update"
        >
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("assistant.proposalFields.pattern")}
            </label>
            <input
              type="text"
              value={draft.rulePattern}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, rulePattern: e.target.value }))
              }
              aria-label={t("assistant.proposalFields.pattern")}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
              {t("tresoProposal.categoryLabel")}
            </label>
            <Select
              value={draft.ruleCategoryId || SELECT_NONE}
              onValueChange={(val) =>
                onChange((prev) => ({
                  ...prev,
                  ruleCategoryId: val === SELECT_NONE ? "" : val,
                }))
              }
            >
              <SelectTrigger aria-label={t("tresoProposal.categoryLabel")}>
                <SelectValue placeholder={t("pickers.selectedCategory")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_NONE}>
                  {t("pickers.selectedCategory")}
                </SelectItem>
                {scopedCategories.map((cat) => (
                  <SelectItem key={cat.id} value={cat.id}>
                    {cat.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label
            className={`flex min-h-[34px] cursor-pointer items-center gap-2 text-[11px] font-medium text-[var(--tr-fg)] ${fieldFullSpanClass}`}
          >
            <input
              type="checkbox"
              checked={draft.ruleEnabled}
              onChange={(e) =>
                onChange((prev) => ({ ...prev, ruleEnabled: e.target.checked }))
              }
            />
            <span>{t("tresoAction.fields.ruleEnabled")}</span>
          </label>
        </div>
      );

    case "propose_workspace_modules": {
      const enableCandidates: readonly ModuleKey[] = [
        ...new Set([...draft.initialEnableModules, ...draft.enableModules]),
      ];
      const disableCandidates: readonly ModuleKey[] = [
        ...new Set([...draft.initialDisableModules, ...draft.disableModules]),
      ];
      return (
        <div
          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5"
          data-testid="wave3-fields-workspace-modules"
        >
          {enableCandidates.length > 0 ? (
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.enableModules")}
              </span>
              <div className="flex flex-wrap gap-1">
                {enableCandidates.map((mod) => {
                  const selected = draft.enableModules.includes(mod);
                  return (
                    <button
                      key={`en-${mod}`}
                      type="button"
                      data-testid={`workspace-module-enable-${mod}`}
                      aria-pressed={selected}
                      onClick={() =>
                        onChange((prev) =>
                          toggleWorkspaceModuleDraft(prev, "enable", mod),
                        )
                      }
                      className={`inline-flex min-h-[32px] items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
                        selected
                          ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] line-through opacity-70"
                      }`}
                    >
                      +{" "}
                      {t(`modules.${mod}.title`, { defaultValue: mod })}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          {disableCandidates.length > 0 ? (
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[var(--tr-fg-muted)]">
                {t("tresoAction.fields.disableModules")}
              </span>
              <div className="flex flex-wrap gap-1">
                {disableCandidates.map((mod) => {
                  const selected = draft.disableModules.includes(mod);
                  return (
                    <button
                      key={`dis-${mod}`}
                      type="button"
                      data-testid={`workspace-module-disable-${mod}`}
                      aria-pressed={selected}
                      onClick={() =>
                        onChange((prev) =>
                          toggleWorkspaceModuleDraft(prev, "disable", mod),
                        )
                      }
                      className={`inline-flex min-h-[32px] items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
                        selected
                          ? "border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
                          : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] line-through opacity-70"
                      }`}
                    >
                      −{" "}
                      {t(`modules.${mod}.title`, { defaultValue: mod })}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          {draft.autoAddedParentModules.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant="outline" className="text-[10px]">
                {t("tresoAction.fields.autoAddedParents", {
                  modules: draft.autoAddedParentModules
                    .map((m) => t(`modules.${m}.title`, { defaultValue: m }))
                    .join(", "),
                })}
              </Badge>
            </div>
          ) : null}
        </div>
      );
    }
  }
}
