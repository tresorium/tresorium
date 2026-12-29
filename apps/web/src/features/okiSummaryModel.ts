import {
  isAllowedOkiCashKindGroup,
  OKI_GROUPS,
  type OkiAccountForm,
  type OkiCashEventKind,
  type OkiCashKind,
  type OkiGroup,
  type OkiStatementKind,
  type Visibility,
} from "@tresorium/core";

export interface OkiResultPayload {
  readonly usedSavingsMinor: string;
  readonly usedInvestmentMinor: string;
  readonly baseMinor: string;
  readonly taxMinor: string;
}

export interface OkiSummaryValuePayload {
  readonly annual: OkiResultPayload;
  readonly held: OkiResultPayload;
  readonly forecast: OkiResultPayload | null;
  readonly foreignWithheldMinor: string;
  readonly differencesMinor: string[];
  readonly warning: boolean;
}

export interface OkiCalculationSourcePayload {
  readonly id: string;
  readonly day: string;
  readonly version: string;
}

export interface OkiSummaryReportPayload {
  readonly value: OkiSummaryValuePayload | null;
  readonly period: {
    readonly from: string;
    readonly to: string;
  };
  readonly currency: string;
  readonly complete: boolean;
  readonly missing: string[];
  readonly sources: OkiCalculationSourcePayload[];
  readonly asOf: string;
  readonly version: string;
  readonly assumptions: string[];
}

export interface OkiRulesSummaryPayload {
  readonly year: number;
  readonly savingsMinor: string;
  readonly totalMinor: string;
  readonly rateBps: string;
  readonly version: string;
  readonly source: string;
  readonly simulatedWith2027Rules: boolean;
}

export interface OkiGroupAmountsPayload {
  readonly savingsMinor: string;
  readonly investmentMinor: string;
  readonly nonExemptMinor: string;
}

export interface OkiTodayGroupsPayload {
  readonly savingsMinor: string;
  readonly investmentMinor: string;
  readonly nonExemptMinor: string;
  readonly unclassifiedMinor: string;
}

export interface OkiYearAccountBreakdownPayload {
  readonly sourceKind: "workspace" | "external_statement";
  readonly okiAccountId: string | null;
  readonly portfolioId: string | null;
  readonly portfolioName: string | null;
  readonly visibility: Visibility;
  readonly institutionName: string;
  readonly accountRef: string;
  readonly accountForm: OkiAccountForm | null;
  readonly openedOn: string | null;
  readonly closedOn: string | null;
  readonly todayValueMinor: string | null;
  readonly todayValueDay: string | null;
  readonly todayGroups: OkiTodayGroupsPayload | null;
  readonly annualMeansMinor: OkiGroupAmountsPayload | null;
  readonly heldMeansMinor: OkiGroupAmountsPayload | null;
  readonly projectionMeansMinor: OkiGroupAmountsPayload | null;
  readonly reconciledByStatementId: string | null;
  readonly reconciledStatementVersion: number | null;
  readonly warning: boolean;
  readonly complete: boolean;
  readonly missing: string[];
}

export interface OkiStatementItemPayload {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: "private";
  readonly institutionRef: string;
  readonly accountRef: string;
  readonly year: number;
  readonly version: number;
  readonly supersedesId: string | null;
  readonly statementKind: OkiStatementKind;
  readonly meanSMinor: string;
  readonly meanIMinor: string;
  readonly meanNMinor: string;
  readonly source: string;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
  readonly isActive: boolean;
  readonly matchedOkiAccountId: string | null;
  readonly versionTaxDiffMinor: string | null;
  readonly projectionTaxDiffMinor: string | null;
}

export interface OkiForeignDividendItemPayload {
  readonly dividendId: string;
  readonly portfolioId: string;
  readonly institutionName: string;
  readonly instrumentSymbol: string | null;
  readonly country: string;
  readonly payDay: string;
  readonly grossPlnMinor: string | null;
  readonly withheldPlnMinor: string | null;
  readonly fxPending: boolean;
}

export interface OkiScheduledPaymentPayload {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly occurrenceKey: string;
  readonly dueOn: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly state: "planned" | "paid" | "cancelled";
  readonly scheduledFlowId: string | null;
  readonly subscriptionId: string | null;
  readonly loanId: string | null;
  readonly okiStatementId: string | null;
  readonly okiTaxYear: number | null;
  readonly contractPaymentId: string | null;
  readonly rentDueId: string | null;
  readonly businessReserveId: string | null;
  readonly transactionId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

export type OkiSummaryStatus =
  | "simulation"
  | "incomplete"
  | "provisional"
  | "estimated"
  | "final";

export interface OkiYearSummaryPayload {
  readonly year: number;
  readonly taxpayerId: string;
  readonly country: string;
  readonly status: OkiSummaryStatus;
  readonly isSimulation: boolean;
  readonly isFinal: boolean;
  readonly paymentDeadline: string;
  readonly canWrite: boolean;
  readonly rules: OkiRulesSummaryPayload | null;
  readonly forecastCarryFromDay: string | null;
  readonly report: OkiSummaryReportPayload;
  readonly accounts: OkiYearAccountBreakdownPayload[];
  readonly statements: OkiStatementItemPayload[];
  readonly foreignDividends: OkiForeignDividendItemPayload[];
  readonly scheduledPayment: OkiScheduledPaymentPayload | null;
}

export function mapOkiErrorKey(code: string | undefined, status: number): string {
  if (code === "OKI_LEGAL_BASIS_REQUIRED") return "oki.errors.legalBasisRequired";
  if (code === "TRANSACTION_VOIDED") return "oki.errors.transactionVoided";
  if (code === "DUPLICATE_OKI_EXTERNAL_REF") return "oki.errors.duplicateExternalRef";
  if (code === "DUPLICATE_OKI_TRANSACTION_LINK")
    return "oki.errors.duplicateTransactionLink";
  if (code === "INVALID_OKI_TRANSACTION_LINK")
    return "oki.errors.invalidTransactionLink";
  if (code === "OKI_SETTLEMENT_ACCOUNT_SHARED")
    return "oki.errors.settlementAccountShared";
  if (code === "INVALID_OKI_FUND_EXCEPTION")
    return "oki.errors.invalidFundException";
  if (code === "INVALID_OKI_CASH_CLASSIFICATION")
    return "oki.errors.invalidCashClassification";
  if (code === "INVALID_OKI_TRANSFER_CUTOVER") return "oki.errors.transferCutoverRequired";
  if (code === "INVALID_OKI_CASH_KIND") return "oki.errors.invalidCashKind";
  if (code === "DUPLICATE_OKI_STATEMENT_VERSION")
    return "oki.errors.duplicateStatementVersion";
  if (code === "STATEMENT_ALREADY_SUPERSEDED")
    return "oki.errors.statementAlreadySuperseded";
  if (code === "STATEMENT_SUPERSEDED") return "oki.errors.statementSuperseded";
  if (code === "AMBIGUOUS_OKI_STATEMENT_MATCH")
    return "oki.errors.ambiguousStatementMatch";
  if (code === "STALE_OKI_VALUATION") return "oki.errors.staleValuation";
  if (
    code === "INVALID_OKI_INSTITUTION" ||
    code === "INVALID_OKI_ACCOUNT_REF" ||
    code === "INVALID_OKI_SOURCE" ||
    code === "INVALID_OKI_STATEMENT_KIND" ||
    code === "OKI_SUPERSEDES_MISMATCH" ||
    code === "INVALID_AMOUNT"
  ) {
    return "oki.errors.invalidStatement";
  }
  if (code === "OKI_FORECAST_CONSENT_REQUIRED")
    return "oki.errors.forecastConsentRequired";
  if (code === "OKI_SIMULATION_FORECAST_FORBIDDEN")
    return "oki.errors.forecastSimulationBlocked";
  if (code === "OKI_NO_TAX_DUE") return "oki.errors.forecastZeroTax";
  if (code === "OCCURRENCE_ALREADY_PAID") return "oki.errors.forecastAlreadyPaid";
  if (code === "OKI_FORECAST_INCOMPLETE" || code === "OKI_SUMMARY_UNAVAILABLE")
    return "oki.errors.forecastIncomplete";
  if (code === "MODULE_DISABLED") return "oki.errors.moduleDisabled";
  if (status === 403 || code === "FORBIDDEN") return "oki.errors.forbidden";
  if (status === 404 || code === "NOT_FOUND") return "oki.errors.notFound";
  return "oki.errors.generic";
}

export function allowedOkiGroupsForTarget(
  targetKind: "instrument" | "bond_position" | "cash",
  cashKind: OkiCashKind,
): readonly OkiGroup[] {
  if (targetKind !== "cash") {
    return OKI_GROUPS;
  }
  return OKI_GROUPS.filter((g) => isAllowedOkiCashKindGroup(cashKind, g));
}

export function defaultOkiGroupForTarget(
  targetKind: "instrument" | "bond_position" | "cash",
  cashKind: OkiCashKind,
): OkiGroup {
  if (targetKind !== "cash") {
    return "investment";
  }
  if (cashKind === "foreign_cash" || cashKind === "foreign_deposit") {
    return "non_exempt";
  }
  if (cashKind === "pln_cash" || cashKind === "pln_deposit") {
    return "savings";
  }
  return "savings";
}

export function compatibleOkiEventKindsForSignedAmount(
  signedAmountMinor: bigint,
): readonly OkiCashEventKind[] {
  return signedAmountMinor > 0n
    ? (["deposit", "transfer_in", "receivable"] as const)
    : (["withdrawal", "transfer_out"] as const);
}

export function deriveOkiAnnualView(data: OkiYearSummaryPayload): {
  readonly summary: OkiSummaryValuePayload | null;
  readonly complete: boolean;
  readonly warning: boolean;
  readonly forecastCarryFromDay: string | null;
  readonly annualTaxMinor: bigint;
  readonly hasPlannedPaymentToCancel: boolean;
} {
  const summary = data.report.value;
  const complete = data.report.complete;
  const warning = summary?.warning ?? false;
  const annualTaxMinor = summary ? BigInt(summary.annual.taxMinor) : 0n;
  const hasPlannedPaymentToCancel =
    complete &&
    annualTaxMinor === 0n &&
    data.scheduledPayment?.state === "planned";
  return {
    summary,
    complete,
    warning,
    forecastCarryFromDay: data.forecastCarryFromDay,
    annualTaxMinor,
    hasPlannedPaymentToCancel,
  };
}
