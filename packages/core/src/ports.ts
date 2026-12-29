import type { ReserveKind } from "./business.js";
import type {
  CalculationReport,
  CalculationReportSource,
  Period,
} from "./reports.js";
import type { PackRule, RulePack } from "./rules-types.js";
import {
  type Ctx,
  type Currency,
  type Day,
  type Id,
  type Instant,
  type Money,
  NotConfiguredError,
  type Qty,
  type Ratio,
  type Visibility,
} from "./types.js";
import type { Book, FractionalQty, LotMatchKind } from "./wealth/fifo.js";
import type {
  InstrumentKind,
  PortfolioAssetClass,
  PortfolioTaxWrapper,
  Trade,
} from "./wealth/trades.js";

export {
  assertValidRatio,
  ConflictError,
  type Ctx,
  type Currency,
  type Day,
  DomainError,
  ForbiddenError,
  type Id,
  type Instant,
  isRole,
  isUuid,
  isVisibility,
  isWorkspaceKind,
  MEMBERSHIP_STATUSES,
  type MembershipStatus,
  type Money,
  NotConfiguredError,
  NotFoundError,
  type Qty,
  type Ratio,
  ROLES,
  type Role,
  type Scope,
  UnauthorizedError,
  ValidationError,
  VIEWS,
  type View,
  VISIBILITIES,
  type Visibility,
  WORKSPACE_KINDS,
  type WorkspaceKind,
} from "./types.js";

export type GrantLimitKey = "members" | "connections" | "storageBytes";

export type GrantStatus = "active" | "expired" | "suspended";

export type Grant = {
  revision: bigint;
  expiresAt: Instant | null;
  limits: Record<GrantLimitKey, bigint | null>;
  ownerUserId?: Id;
  planCode?: string;
  status?: GrantStatus;
  graceUntil?: Instant | null;
  maxOwnedWorkspaces?: number | null;
  storageUsedBytes?: bigint;
};

export interface EntitlementProvider {
  get(workspaceId: Id): Promise<Grant>;
}

/**
 * Default self-host entitlement adapter: returns unlimited (null) quotas and
 * never initiates outbound requests to any Control Plane.
 */
export class SelfHostEntitlementProvider implements EntitlementProvider {
  async get(_workspaceId: Id): Promise<Grant> {
    return {
      revision: 0n,
      expiresAt: null,
      limits: {
        members: null,
        connections: null,
        storageBytes: null,
      },
    };
  }
}

export type BankRef = {
  id: Id;
  provider: string;
};

export type BankRow = {
  sourceId: string | null;
  booked: Day;
  occurred: Day | null;
  amount: Money;
  payee: string;
  title: string;
};

export type Page = {
  rows: BankRow[];
  next: string | null;
  balance: Money | null;
  pendingCount?: number;
  pendingRows?: BankRow[];
};

export interface BankSyncProvider {
  begin(ctx: Ctx, bank: string, state: string): Promise<{ url: string }>;
  complete(
    ctx: Ctx,
    code: string,
    state: string,
  ): Promise<{ ref: BankRef; validUntil: Instant }>;
  pull(
    ctx: Ctx,
    ref: BankRef,
    since: Day,
    cursor: string | null,
  ): Promise<Page>;
  revoke(ctx: Ctx, ref: BankRef): Promise<void>;
}

/**
 * Default bank-sync adapter when no bank integration is configured:
 * always rejects with NOT_CONFIGURED and performs zero outbound network I/O.
 */
export class UnconfiguredBankSyncProvider implements BankSyncProvider {
  private fail(): never {
    throw new NotConfiguredError("Bank sync provider is not configured", {
      code: "NOT_CONFIGURED",
    });
  }

  async begin(
    _ctx: Ctx,
    _bank: string,
    _state: string,
  ): Promise<{ url: string }> {
    return this.fail();
  }

  async complete(
    _ctx: Ctx,
    _code: string,
    _state: string,
  ): Promise<{ ref: BankRef; validUntil: Instant }> {
    return this.fail();
  }

  async pull(
    _ctx: Ctx,
    _ref: BankRef,
    _since: Day,
    _cursor: string | null,
  ): Promise<Page> {
    return this.fail();
  }

  async revoke(_ctx: Ctx, _ref: BankRef): Promise<void> {
    return this.fail();
  }
}

// =============================================================================
// M3v2-39 · Neutral BrokerSyncProvider Port & Transport Contract
// =============================================================================

export type BrokerGrant = {
  readonly method: "oauth" | "report" | "api";
  readonly secret: Uint8Array;
};

export type BrokerRef = {
  readonly id: Id;
  readonly provider: string;
};

export type BrokerAccount = {
  readonly remoteRef: string;
  readonly label: string;
  readonly kind: string;
};

export type PermissionProof = {
  readonly ref: BrokerRef;
  readonly verified: boolean;
  readonly grants: readonly string[];
  readonly accounts: readonly string[];
  readonly checkedAt: Instant;
  readonly evidence: string;
};

export type BrokerCapabilities = {
  readonly accounts: readonly string[];
  readonly events: readonly string[];
  readonly historyFrom: Day | null;
  readonly gaps: readonly string[];
  readonly remoteRevoke: boolean;
};

export type BrokerEventKind =
  | "fill"
  | "cash"
  | "dividend"
  | "fee"
  | "transfer"
  | "unsupported";

export type BrokerEvent = {
  readonly externalId: string;
  readonly version: number;
  readonly kind: BrokerEventKind;
  readonly at: Instant;
  readonly trade: Trade | null;
  readonly cash: Money | null;
  readonly withheld: Money | null;
  readonly fee: { readonly asset: string; readonly qty: Qty } | null;
};

export type BrokerPage = {
  readonly account: string;
  readonly period: Period;
  readonly rows: readonly BrokerEvent[];
  readonly next: string | null;
  readonly gaps: readonly string[];
};

export type BrokerPosition = {
  readonly instrument: string;
  readonly qty: Qty;
  readonly asOf: Instant;
};

export type BrokerBalance = {
  readonly amount: Money;
  readonly asOf: Instant;
};

export interface BrokerSyncProvider extends Plugin {
  capabilities(): BrokerCapabilities;
  connect(ctx: Ctx, input: BrokerGrant): Promise<BrokerRef>;
  verifyPermissions(ctx: Ctx, ref: BrokerRef): Promise<PermissionProof>;
  listAccounts(ctx: Ctx, ref: BrokerRef): Promise<BrokerAccount[]>;
  pullEvents(
    ctx: Ctx,
    ref: BrokerRef,
    account: string,
    period: Period,
    cursor: string | null,
  ): Promise<BrokerPage>;
  pullPositions(
    ctx: Ctx,
    ref: BrokerRef,
    account: string,
  ): Promise<BrokerPosition[]>;
  pullBalances(
    ctx: Ctx,
    ref: BrokerRef,
    account: string,
  ): Promise<BrokerBalance[]>;
  revoke(ctx: Ctx, ref: BrokerRef): Promise<void>;
}

export type BrokerTransportRequest = {
  readonly host: string;
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly body?: Uint8Array;
  readonly headers: Record<string, string>;
  readonly operation?: string;
};

export type BrokerTransport = (
  request: BrokerTransportRequest,
) => Promise<Uint8Array>;

export type QuoteBasis = "raw" | "adjusted" | "fixing";

export type Quote = {
  instrument: string;
  currency: Currency;
  value: Ratio;
  at: Instant;
  source: string;
  basis: QuoteBasis;
};

export interface PriceProvider {
  spot(instrument: string, currency: Currency): Promise<Quote>;
  history(
    instrument: string,
    currency: Currency,
    from: Day,
    to: Day,
  ): Promise<Quote[]>;
}

export type Grid = readonly (readonly string[])[];

export type Plugin = {
  id: string;
  version: string;
};

export type Extension<I, O> = Plugin & {
  run(input: I): O;
};

export type BankParser = Plugin & {
  parse(grid: Grid): BankRow[];
};

export type BrokerParser = Extension<Grid, Trade[]>;

export const RETIREMENT_WRAPPER_KINDS = [
  "ike",
  "ikze",
  "oipe",
  "ppe",
  "ppk",
] as const;
export type RetirementWrapperKind = (typeof RETIREMENT_WRAPPER_KINDS)[number];

export const EMPLOYMENT_PROFILES = ["employee", "self_employed"] as const;
export type EmploymentProfile = (typeof EMPLOYMENT_PROFILES)[number];

export const CONTRIBUTION_PARTIES = ["employee", "employer", "self"] as const;
export type ContributionParty = (typeof CONTRIBUTION_PARTIES)[number];

const RETIREMENT_WRAPPER_KIND_SET: ReadonlySet<string> = new Set(
  RETIREMENT_WRAPPER_KINDS,
);
const EMPLOYMENT_PROFILE_SET: ReadonlySet<string> = new Set(
  EMPLOYMENT_PROFILES,
);
const CONTRIBUTION_PARTY_SET: ReadonlySet<string> = new Set(
  CONTRIBUTION_PARTIES,
);

export function isRetirementWrapperKind(
  value: unknown,
): value is RetirementWrapperKind {
  return typeof value === "string" && RETIREMENT_WRAPPER_KIND_SET.has(value);
}

export function isEmploymentProfile(
  value: unknown,
): value is EmploymentProfile {
  return typeof value === "string" && EMPLOYMENT_PROFILE_SET.has(value);
}

export function isContributionParty(value: unknown): value is ContributionParty {
  return typeof value === "string" && CONTRIBUTION_PARTY_SET.has(value);
}

export type LimitErrorCode = "MISSING_PAYROLL" | "MISSING_LIMIT";
export type LimitStatus = "ok" | "missing_payroll" | "missing_limit";
export type LimitRuleKind = "fixed_amount" | "payroll_percent";
export type LimitBasis = "projected_avg_wage" | "gross_payroll";

export interface PayrollPeriodEntry {
  readonly period: string;
  readonly payrollMinor: bigint | null;
  readonly employeePaidMinor: bigint;
  readonly employerPaidMinor: bigint;
  readonly employeeRateBps?: number;
  readonly employerRateBps?: number;
}

export interface PaidBreakdown {
  readonly total: Money;
  readonly employee?: Money;
  readonly employer?: Money;
}

export interface WrapperLimitOverride {
  readonly allowedMinor?: bigint | null;
  readonly employeeRateBps?: number | null;
  readonly employerRateBps?: number | null;
  readonly maxTotalRateBps?: number | null;
  readonly currency?: Currency;
  readonly ruleKind?: LimitRuleKind;
  readonly basis?: LimitBasis;
  readonly source?: string;
  readonly sourceUrl?: string;
  readonly effectiveFrom?: Day;
  readonly version?: number | string;
}

export interface ContributionYear {
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile;
  readonly paid: Money | PaidBreakdown;
  readonly payroll?: Money | readonly PayrollPeriodEntry[] | null;
  readonly limitsOverride?: WrapperLimitOverride | null;
}

export interface LimitSourceMetadata {
  readonly citation: string;
  readonly url: string;
  readonly effectiveFrom: Day;
  readonly version: string;
  readonly ruleKind: LimitRuleKind;
  readonly basis: LimitBasis;
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile | "all";
}

export interface PeriodLimitDetail {
  readonly period: string;
  readonly payrollMinor: bigint | null;
  readonly employeeAllowed: bigint | null;
  readonly employerAllowed: bigint | null;
  readonly totalAllowed: bigint | null;
  readonly employeePaid: bigint;
  readonly employerPaid: bigint;
  readonly totalPaid: bigint;
  readonly missingPayroll: boolean;
}

export interface LimitResult {
  readonly status: LimitStatus;
  readonly code: LimitErrorCode | null;
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile;
  readonly currency: Currency;
  readonly allowed: bigint | null;
  readonly paid: bigint;
  readonly remaining: bigint | null;
  readonly excess: bigint | null;
  readonly source: LimitSourceMetadata | null;
  readonly employeeAllowed: bigint | null;
  readonly employerAllowed: bigint | null;
  readonly employeePaid: bigint;
  readonly employerPaid: bigint;
  readonly employeeRemaining: bigint | null;
  readonly employerRemaining: bigint | null;
  readonly employeeExcess: bigint | null;
  readonly employerExcess: bigint | null;
  readonly periodLimitsSum: bigint | null;
  readonly missingPayrollPeriods: readonly string[];
  readonly periods?: readonly PeriodLimitDetail[];
  readonly incompleteCoverage: boolean;
}

export type MacroObservationKind =
  | "cpi_yoy"
  | "cpi_q1_q3_yoy"
  | "nbp_ref_rate"
  | (string & {});

export interface Observation {
  readonly kind: MacroObservationKind;
  readonly period: string;
  readonly publishedAt: Day;
  readonly effectiveFrom: Day;
  readonly value: Ratio;
  readonly valueBps: bigint;
  readonly source: string;
  readonly sourceUrl?: string;
  readonly revision: number;
}

export type MacroProvider = Extension<Day, Promise<Observation[]>>;

export interface BondEarlyRedemptionTerms {
  readonly allowed: boolean;
  readonly forfeitInterest?: boolean;
  readonly feeMinorPerUnit: bigint;
  readonly minHoldDays?: number;
  readonly cutoffDaysBeforeMaturity?: number;
  readonly settlementBusinessDays?: number;
  readonly capFeeAtAccrued?: boolean;
}

export interface BondIssueTerms {
  readonly series: string;
  readonly country?: string;
  readonly family: string;
  readonly nominalMinor: bigint;
  readonly currency: Currency;
  readonly termMonths: number;
  readonly periodMonths: number;
  readonly firstPeriodRateBps: number;
  readonly indexKind: string;
  readonly marginBps: number;
  readonly minRateBps: number;
  readonly cpiDeflationFloorBps?: number;
  readonly cpiLagMonths?: number;
  readonly dayCountBasis: string;
  readonly payoutMode: string;
  readonly earlyRedemption: BondEarlyRedemptionTerms;
  readonly saleStartOn: Day;
  readonly saleEndOn: Day;
  readonly sourceUrl: string;
  readonly letterRef: string;
  readonly version: string;
}

export interface BondPeriodValuation {
  readonly index: number;
  readonly startOn: Day;
  readonly endOn: Day;
  readonly rateBps: number;
  readonly baseMinorPerUnit: bigint;
  readonly accruedMinorPerUnit: bigint;
  readonly payoutMinorPerUnit: bigint;
  readonly capitalizedMinorPerUnit: bigint;
  readonly accruedDays: number;
  readonly periodDays: number;
  readonly rateFixDay: Day | null;
  readonly macroPeriod: string | null;
  readonly macroPublishedAt: Day | null;
  readonly status: "completed" | "current" | "upcoming";
}

export interface BondSourceProvenance {
  readonly series: string;
  readonly letterRef: string;
  readonly sourceUrl: string;
  readonly version: string;
  readonly macroSources: readonly string[];
}

export interface BondInput {
  readonly series: string;
  readonly units: number;
  readonly boughtOn: Day;
  readonly asOf: Day;
  readonly redeemOn?: Day | null;
  readonly requestOn?: Day | null;
  readonly macroObservations?: readonly Observation[];
  readonly issueTermsOverride?: BondIssueTerms | null;
}

export interface BondValue {
  readonly series: string;
  readonly family: string;
  readonly units: number;
  readonly principal: bigint;
  readonly accrued: bigint;
  readonly paid: bigint;
  readonly capitalized: bigint;
  readonly fee: bigint;
  readonly redemption: bigint;
  readonly netValue: bigint;
  readonly currentRateBps: number;
  readonly maturityOn: Day;
  readonly settlementOn: Day | null;
  readonly periods: readonly BondPeriodValuation[];
  readonly sources: BondSourceProvenance;
}

export type TaxAccountAssetKind =
  | PortfolioAssetClass
  | "crypto_wallet"
  | "physical_metal";

export type TaxExclusionReason =
  | "OTHER_TAXPAYER"
  | "UNASSIGNED_SHARED_POSITION"
  | "PREFERENTIAL_WRAPPER"
  | "OKI_REGIME"
  | "OTHER_WRAPPER"
  | "CRYPTO_WALLET_EXCLUDED"
  | "PHYSICAL_METALS_EXCLUDED"
  | "SEPARATE_ASSET_REGIME"
  | "DOMESTIC_TAX_WITHHELD_AT_SOURCE"
  | (string & {});

export type TaxWarningCode =
  | "DRAFT_NOT_FOR_FILING"
  | "UNASSIGNED_SHARED_POSITION"
  | "MISSING_TAX_FX"
  | "STALE_LOT_RUN"
  | "UNDOCUMENTED_FOREIGN_TAX_CREDIT"
  | "UNKNOWN_TREATY_LIMIT"
  | "CRYPTO_WALLET_EXCLUDED"
  | "PHYSICAL_METALS_EXCLUDED"
  | "CRYPTO_SEPARATE_REGIME"
  | "UNCLASSIFIED_WRAPPER"
  | (string & {});

export interface TaxSourceReference {
  readonly title: string;
  readonly url: string;
}

export interface TaxDividendInput {
  readonly id: Id;
  readonly portfolioId?: Id;
  readonly instrumentId?: Id | null;
  readonly instrumentSymbol?: string | null;
  readonly instrumentIsin?: string | null;
  readonly country: string;
  readonly payDay: Day;
  readonly withholdingTaxDay?: Day | null;
  readonly grossMinor?: bigint | null;
  readonly grossCurrency?: Currency | null;
  readonly withheldMinor?: bigint | null;
  readonly withheldCurrency?: Currency | null;
  readonly grossBaseMinor: bigint | null;
  readonly withheldBaseMinor: bigint | null;
  readonly feeBaseMinor?: bigint | null;
  readonly fxPending?: boolean;
  readonly treatyDocumented?: boolean;
  readonly treatyCapBps?: number | null;
}

export interface TaxInstrumentMeta {
  readonly symbol: string;
  readonly isin?: string | null;
  readonly kind?: InstrumentKind;
}

export interface TaxNonSecuritiesEntry {
  readonly id: Id;
  readonly name?: string;
  readonly kind: "crypto_wallet" | "physical_metal";
  readonly ownerUserId: Id | null;
  readonly visibility: Visibility;
  readonly assignedTaxpayerId?: Id | null;
}

export interface TaxAccountInput {
  readonly accountId: Id;
  readonly name?: string;
  readonly ownerUserId: Id | null;
  readonly assignedTaxpayerId?: Id | null;
  readonly visibility: Visibility;
  readonly taxWrapper: PortfolioTaxWrapper;
  readonly assetClass?: TaxAccountAssetKind;
  readonly isCryptoRpcWallet?: boolean;
  readonly isPhysicalMetal?: boolean;
  readonly book?: Book | null;
  readonly dividends?: readonly TaxDividendInput[] | null;
  readonly wrapperLimit?: LimitResult | null;
  readonly instrumentMeta?: Readonly<Record<Id, TaxInstrumentMeta>>;
  readonly pendingFxTradeIds?: readonly Id[];
  readonly staleLotRun?: boolean;
}

export interface TaxYear {
  readonly year: number;
  readonly ownerId: Id;
  readonly baseCurrency?: Currency;
  readonly accounts: readonly TaxAccountInput[];
  readonly nonSecurities?: readonly TaxNonSecuritiesEntry[];
  readonly documentedDividendIds?: readonly Id[];
}

export interface TaxMatchEntry {
  readonly accountId: Id;
  readonly accountName: string | null;
  readonly sellTradeId: Id;
  readonly buyTradeId: Id;
  readonly lotId: Id;
  readonly instrumentId: Id;
  readonly instrumentSymbol: string;
  readonly instrumentIsin: string | null;
  readonly kind: LotMatchKind;
  readonly matchedQty: Qty;
  readonly fractionalQty: FractionalQty | null;
  readonly acquiredDay: Day;
  readonly sellDay: Day;
  readonly proceedsPln: bigint | null;
  readonly costBasisPln: bigint | null;
  readonly sellFeePln: bigint | null;
  readonly totalCostPln: bigint | null;
  readonly gainPln: bigint | null;
  readonly fxPending: boolean;
  readonly sellFxTableNumber: string | null;
  readonly sellFxEffectiveDay: Day | null;
  readonly sellFxRate: Ratio | null;
  readonly buyFxTableNumber: string | null;
  readonly buyFxEffectiveDay: Day | null;
  readonly buyFxRate: Ratio | null;
}

export interface TaxForeignDividendEntry {
  readonly dividendId: Id;
  readonly accountId: Id;
  readonly accountName: string | null;
  readonly instrumentId: Id | null;
  readonly instrumentSymbol: string | null;
  readonly country: string;
  readonly payDay: Day;
  readonly grossPln: bigint | null;
  readonly withheldPln: bigint | null;
  readonly domesticTaxPln: bigint | null;
  readonly treatyDocumented: boolean;
  readonly treatyCapBps: number | null;
  readonly treatyLimitPln: bigint | null;
  readonly creditedTaxPln: bigint | null;
  readonly taxDuePln: bigint | null;
  readonly fxPending: boolean;
}

export interface TaxForeignSummary {
  readonly complete: boolean;
  readonly items: readonly TaxForeignDividendEntry[];
  readonly grossPln: bigint | null;
  readonly withheldPln: bigint | null;
  readonly domesticTaxPln: bigint | null;
  readonly creditedTaxPln: bigint | null;
  readonly taxDuePln: bigint | null;
}

export interface TaxExclusionEntry {
  readonly accountId: Id | null;
  readonly itemId: Id | null;
  readonly name: string | null;
  readonly ownerUserId: Id | null;
  readonly visibility: Visibility | null;
  readonly taxWrapper: PortfolioTaxWrapper | null;
  readonly assetClass: TaxAccountAssetKind | null;
  readonly reason: TaxExclusionReason;
  readonly isolatedProceedsPln: bigint | null;
  readonly isolatedGainPln: bigint | null;
  readonly isolatedDividendsCount: number;
  readonly isolatedForeignWithheldPln?: bigint | null;
  readonly note: string;
}

export interface TaxWarningEntry {
  readonly code: TaxWarningCode;
  readonly message: string;
  readonly itemIds: readonly Id[];
}

export interface TaxSummary {
  readonly year: number;
  readonly ownerId: Id;
  readonly currency: Currency;
  readonly complete: boolean;
  readonly draftOnly: true;
  readonly filingSupported: false;
  readonly regulationsVersion: string;
  readonly sources: readonly TaxSourceReference[];
  readonly proceeds: bigint | null;
  readonly costs: bigint | null;
  readonly costBasis: bigint | null;
  readonly sellFees: bigint | null;
  readonly gain: bigint | null;
  readonly taxableBase: bigint | null;
  readonly estimate: bigint | null;
  readonly totalEstimate: bigint | null;
  readonly matches: readonly TaxMatchEntry[];
  readonly foreign: TaxForeignSummary;
  readonly exclusions: readonly TaxExclusionEntry[];
  readonly warnings: readonly TaxWarningEntry[];
  readonly missingFxItemIds: readonly Id[];
}

export const OKI_GROUPS = [
  "savings",
  "investment",
  "non_exempt",
  "unclassified",
] as const;
export type OkiGroup = (typeof OKI_GROUPS)[number];

const OKI_GROUP_SET: ReadonlySet<string> = new Set(OKI_GROUPS);

export function isOkiGroup(value: unknown): value is OkiGroup {
  return typeof value === "string" && OKI_GROUP_SET.has(value);
}

export const OKI_ACCOUNT_FORMS = [
  "brokerage",
  "bank_deposit",
  "treasury_bonds",
  "investment_fund",
  "insurance",
  "other",
] as const;
export type OkiAccountForm = (typeof OKI_ACCOUNT_FORMS)[number];

const OKI_ACCOUNT_FORM_SET: ReadonlySet<string> = new Set(OKI_ACCOUNT_FORMS);

export function isOkiAccountForm(value: unknown): value is OkiAccountForm {
  return typeof value === "string" && OKI_ACCOUNT_FORM_SET.has(value);
}

export const OKI_CASH_KINDS = [
  "pln_cash",
  "foreign_cash",
  "pln_deposit",
  "foreign_deposit",
  "settlement_receivable",
] as const;
export type OkiCashKind = (typeof OKI_CASH_KINDS)[number];

const OKI_CASH_KIND_SET: ReadonlySet<string> = new Set(OKI_CASH_KINDS);

export function isOkiCashKind(value: unknown): value is OkiCashKind {
  return typeof value === "string" && OKI_CASH_KIND_SET.has(value);
}

/**
 * Enforces Polish OKI Act art. 26 statutory group compatibility for cash/deposit kinds:
 * - `foreign_cash` & `foreign_deposit` may ONLY be `non_exempt` or `unclassified`
 *   (foreign currency cash/deposits never qualify for the PLN savings or investment exemption).
 * - `pln_cash` & `pln_deposit` may ONLY be `savings`, `non_exempt`, or `unclassified`
 *   (PLN cash/deposits never qualify as investment assets).
 * - `settlement_receivable` may take any valid `OkiGroup`.
 */
export function isAllowedOkiCashKindGroup(
  cashKind: OkiCashKind,
  group: OkiGroup,
): boolean {
  if (!isOkiCashKind(cashKind) || !isOkiGroup(group)) {
    return false;
  }
  if (cashKind === "foreign_cash" || cashKind === "foreign_deposit") {
    return group === "non_exempt" || group === "unclassified";
  }
  if (cashKind === "pln_cash" || cashKind === "pln_deposit") {
    return (
      group === "savings" ||
      group === "non_exempt" ||
      group === "unclassified"
    );
  }
  return true;
}

export const OKI_CASH_EVENT_KINDS = [
  "deposit",
  "withdrawal",
  "receivable",
  "transfer_in",
  "transfer_out",
] as const;
export type OkiCashEventKind = (typeof OKI_CASH_EVENT_KINDS)[number];

const OKI_CASH_EVENT_KIND_SET: ReadonlySet<string> = new Set(
  OKI_CASH_EVENT_KINDS,
);

export function isOkiCashEventKind(value: unknown): value is OkiCashEventKind {
  return typeof value === "string" && OKI_CASH_EVENT_KIND_SET.has(value);
}

export const OKI_VALUATION_BASES = [
  "eod_cash",
  "receivable",
  "market_close",
  "issue_price",
  "linear_discount",
  "fund_unit",
  "savings_bond_art24",
  "transfer_carry",
] as const;
export type OkiValuationBasis = (typeof OKI_VALUATION_BASES)[number];

const OKI_VALUATION_BASIS_SET: ReadonlySet<string> = new Set(
  OKI_VALUATION_BASES,
);

export function isOkiValuationBasis(
  value: unknown,
): value is OkiValuationBasis {
  return typeof value === "string" && OKI_VALUATION_BASIS_SET.has(value);
}

export interface OkiDay {
  readonly portfolioId: Id;
  readonly day: Day;
  readonly group: OkiGroup;
  readonly minor: bigint | null;
  readonly sourceDay: Day | null;
  readonly missing: string[];
}

export interface OkiEvidence {
  readonly article: string;
  readonly valid: Period;
  readonly source: string;
  readonly confirmed: boolean;
  readonly group: OkiGroup;
}

export interface OkiAccount {
  readonly portfolioId: Id;
  readonly taxpayerId: Id;
  readonly opened: Day;
  readonly closed: Day | null;
  readonly fundException: boolean;
}

export type OkiTaxableGroup = Exclude<OkiGroup, "unclassified">;

export type OkiTotals = Record<Exclude<OkiGroup, "unclassified">, Ratio>;

export interface OkiMovement {
  readonly day: Day;
  readonly deposit: bigint;
  readonly withdrawal: bigint;
}

export interface OkiAverageResult {
  readonly annual: OkiTotals;
  readonly held: OkiTotals;
  readonly correction: bigint;
  readonly warning: boolean;
}

export interface OkiRules {
  readonly year: number;
  readonly savings: bigint;
  readonly total: bigint;
  readonly rateBps: bigint;
  readonly version: string;
  readonly source: string;
}

export interface OkiResult {
  readonly usedSavings: bigint;
  readonly usedInvestment: bigint;
  readonly base: bigint;
  readonly tax: bigint;
}

export const OKI_STATEMENT_KINDS = [
  "oki_in",
  "account_reconciliation",
  "external_manual",
] as const;
export type OkiStatementKind = (typeof OKI_STATEMENT_KINDS)[number];

const OKI_STATEMENT_KIND_SET: ReadonlySet<string> = new Set(
  OKI_STATEMENT_KINDS,
);

export function isOkiStatementKind(value: unknown): value is OkiStatementKind {
  return typeof value === "string" && OKI_STATEMENT_KIND_SET.has(value);
}

export interface OkiSummary {
  readonly annual: OkiResult;
  readonly held: OkiResult;
  readonly forecast: OkiResult | null;
  readonly foreignWithheld: bigint;
  readonly differences: bigint[];
  readonly warning: boolean;
}

export interface OkiClassifierPlugin extends Plugin {
  readonly classify: (day: Day, evidence: readonly OkiEvidence[]) => OkiGroup;
}

export interface RentalRevenue {
  readonly propertyRef: string;
  readonly day: Day;
  readonly minor: bigint;
  readonly related: boolean;
}

export interface RentalTax {
  readonly tax: bigint;
  readonly byProperty: Record<string, bigint>;
}

export interface RentalTaxOptions {
  readonly verifiedMixedExcessSplit?: boolean;
  readonly verifiedRelatedExcessMinor?: bigint;
  readonly asOf?: Day;
  readonly extraMissing?: readonly string[];
  readonly extraSources?: readonly CalculationReportSource[];
}

export interface RentalTaxCalculatorPlugin extends Plugin {
  readonly calculate: (
    year: number,
    rows: readonly RentalRevenue[],
    jointElection: boolean,
    options?: RentalTaxOptions,
  ) => CalculationReport<RentalTax>;
}

export interface BusinessLegalSource {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly publishedOn: Day;
  readonly verifiedOn: Day;
}

export interface BusinessInput {
  readonly period: Period;
  readonly profile: string;
  readonly version: string;
  readonly revenue: bigint;
  readonly cost: bigint;
  readonly outputVat: bigint;
  readonly inputVat: bigint;
  readonly social: bigint;
  readonly health: bigint;
  readonly advances: bigint;
  readonly corrections: Record<ReserveKind, bigint>;
  readonly ytdRevenue?: bigint;
  readonly ytdCost?: bigint;
  readonly ytdSocial?: bigint;
  readonly ytdHealth?: bigint;
  readonly vatCarryIn?: bigint;
  readonly settledPayments?: Partial<Record<ReserveKind, bigint>>;
  readonly deriveZusFromProfile?: boolean;
  readonly includeSickness?: boolean;
  readonly accidentRateBps?: bigint;
  readonly priorAnnualSocialBase?: bigint;
  readonly confirmedFpFsMinor?: bigint;
  readonly environment?: "production" | "development" | "test";
  readonly asOf?: Day;
}

export interface BusinessEstimateBreakdown {
  readonly profileId: string;
  readonly ruleVersion: string;
  readonly year: number;
  readonly form: string;
  readonly vatStatus: "exempt" | "monthly" | "quarterly";
  readonly zusProfile: string;
  readonly socialTotalMinor: bigint;
  readonly deductibleSocialMinor: bigint;
  readonly nonDeductibleFpFsMinor: bigint;
  readonly healthMinor: bigint;
  readonly deductibleHealthMinor: bigint;
  readonly cumulativeRevenueMinor: bigint;
  readonly taxableBaseRawMinor: bigint;
  readonly taxableBaseMinor: bigint;
  readonly cumulativePitMinor: bigint;
  readonly priorAdvancesMinor: bigint;
  readonly pitCorrectionMinor: bigint;
  readonly outputVatMinor: bigint;
  readonly inputVatMinor: bigint;
  readonly vatCarryInMinor: bigint;
  readonly vatCorrectionMinor: bigint;
  readonly vatDueMinor: bigint;
  readonly vatCarryForwardMinor: bigint;
  readonly settledPayments: Record<ReserveKind, bigint>;
  readonly legalSources: readonly BusinessLegalSource[];
}

export interface BusinessEstimateDetailed {
  readonly report: CalculationReport<Record<ReserveKind, bigint>>;
  readonly breakdown: BusinessEstimateBreakdown | null;
  readonly legalSources: readonly BusinessLegalSource[];
}

export interface BusinessProfileCatalogItem {
  readonly id: string;
  readonly version: string;
  readonly year: number;
  readonly form: string;
  readonly vatStatus: "exempt" | "monthly" | "quarterly";
  readonly periodicity: "monthly" | "quarterly";
  readonly zusProfile: string;
  readonly currency: Currency;
  readonly rateBps: number;
  readonly verified: boolean;
  readonly legalSources: readonly BusinessLegalSource[];
}

export interface VehicleTax {
  readonly gross: bigint;
  readonly deductibleVat: bigint;
  readonly costBase: bigint;
  readonly kup: bigint;
}

export type MixedVehicleOwnershipKind =
  | "business_asset_mixed"
  | "exclusive_business_vat26"
  | "private_vehicle"
  | "leasing_agreement";

export type MixedVehicleExpenseKind =
  | "operating"
  | "purchase"
  | "leasing"
  | "insurance"
  | "other";

export type MixedVehicleVatPayerStatus = "active_vat" | "exempt" | "unknown";

export type MixedVehiclePitForm = "skala" | "liniowy" | "ryczalt" | "other";

export interface MixedVehicleEligibilityInput {
  readonly year: number;
  readonly netMinor: bigint;
  readonly vatMinor: bigint;
  readonly vehicleOwnership: MixedVehicleOwnershipKind;
  readonly expenseKind: MixedVehicleExpenseKind;
  readonly vatPayerStatus: MixedVehicleVatPayerStatus;
  readonly pitForm: MixedVehiclePitForm;
  readonly confirmed: boolean;
}

export interface MixedVehiclePerspectives {
  readonly cashflowMinor: bigint;
  readonly deductibleVatMinor: bigint;
  readonly costBaseMinor: bigint;
  readonly kupMinor: bigint;
  readonly economicAfterRecoveredVatMinor: bigint;
}

export interface MixedVehicleEvaluationResult {
  readonly eligible: boolean;
  readonly profileVersion: string;
  readonly tax: VehicleTax | null;
  readonly perspectives: MixedVehiclePerspectives | null;
  readonly vatDeductionBps: number | null;
  readonly kupDeductionBps: number | null;
  readonly reasons: readonly string[];
  readonly legalSources: readonly BusinessLegalSource[];
}

export type Wrapper = Extension<ContributionYear, LimitResult>;
export type BondEngine = Extension<BondInput, BondValue>;
export type TaxEstimator = Extension<TaxYear, TaxSummary>;

export type { PackRule, RulePack } from "./rules-types.js";

export interface CountryPack {
  country: string;
  bankCsvParsers: BankParser[];
  brokerParsers: BrokerParser[];
  taxWrappers: Wrapper[];
  bondValuationEngines: BondEngine[];
  fxProviders: PriceProvider[];
  macroDataProviders: MacroProvider[];
  taxEstimators: TaxEstimator[];
  okiClassifier?: OkiClassifierPlugin;
  rentalTaxCalculator?: RentalTaxCalculatorPlugin;
  businessExtensions?: Extension<unknown, unknown>[];
  rulePacks?: readonly RulePack[];
}
