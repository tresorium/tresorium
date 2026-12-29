import {
  assertPgBigInt,
  type BusinessLegalSource,
  type Extension,
  type MixedVehicleEligibilityInput,
  type MixedVehicleEvaluationResult,
  type MixedVehicleExpenseKind,
  type MixedVehicleOwnershipKind,
  type MixedVehiclePerspectives,
  type MixedVehiclePitForm,
  type MixedVehicleVatPayerStatus,
  roundRatio,
  ValidationError,
  type VehicleTax,
} from "@tresorium/core";

export type { VehicleTax } from "@tresorium/core";

export const PL_VEHICLE_MIXED_PROFILE_VERSION =
  "pl-vehicle-mixed-2026.1" as const;
export const PL_VEHICLE_MIXED_VAT_BPS = 5_000 as const;
export const PL_VEHICLE_MIXED_KUP_BPS = 7_500 as const;
export const PL_VEHICLE_MIXED_VERIFIED_YEARS: readonly number[] =
  Object.freeze([2026]);

export const PL_VEHICLE_TAX_LEGAL_SOURCES: readonly BusinessLegalSource[] =
  Object.freeze([
    Object.freeze({
      id: "pl_vat_art_86a_2026",
      title:
        "Ustawa o podatku od towarów i usług — art. 86a ust. 1 i ust. 2 (50% odliczenia VAT, t.j. Dz.U. 2026 poz. 1263)",
      url: "https://eli.gov.pl/eli/DU/2026/1263/ogl",
      publishedOn: "2026-09-01",
      verifiedOn: "2026-12-22",
    }),
    Object.freeze({
      id: "pl_pit_art_23_46a_2026",
      title:
        "Ustawa o podatku dochodowym od osób fizycznych — art. 23 ust. 1 pkt 46a, ust. 5a i 5f (75% KUP, Dz.U. 2026 poz. 592)",
      url: "https://eli.gov.pl/api/acts/DU/2026/592/text/T/D20260592L.pdf",
      publishedOn: "2026-06-05",
      verifiedOn: "2026-12-22",
    }),
  ]);

/**
 * Pure M3v2-58 contract: conditional 50% VAT (5000 bps) + 75% KUP (7500 bps)
 * on net + non-deductible 50% VAT for a confirmed eligible mixed-use Polish
 * business passenger vehicle operating expense.
 *
 * Returns `null` when `eligible` is `false` — never applied automatically.
 */
export function mixedVehicleCost(
  net: bigint,
  vat: bigint,
  eligible: boolean,
): VehicleTax | null {
  assertPgBigInt(net, "net");
  assertPgBigInt(vat, "vat");
  if (net < 0n || vat < 0n) {
    throw new ValidationError("Net and VAT amounts cannot be negative", {
      code: "INVALID_VEHICLE_TAX_AMOUNT",
    });
  }
  if (!eligible) {
    return null;
  }
  const gross = assertPgBigInt(net + vat, "gross");
  const deductibleVat = roundRatio(vat * BigInt(PL_VEHICLE_MIXED_VAT_BPS), 10_000n);
  const nonDeductibleVat = vat - deductibleVat;
  const costBase = assertPgBigInt(net + nonDeductibleVat, "costBase");
  const kup = roundRatio(costBase * BigInt(PL_VEHICLE_MIXED_KUP_BPS), 10_000n);
  return {
    gross,
    deductibleVat,
    costBase,
    kup,
  };
}

/**
 * Computes side-by-side financial perspectives for a mixed-use vehicle expense:
 * - Cashflow: `-gross` (full cash outflow)
 * - Tax: `deductibleVat` (50%), `costBase` (`net + non-deductible VAT`), `kup` (75% of `costBase`)
 * - Economic vehicle cost after recovered VAT: `gross - deductibleVat` (NEVER subtracting KUP again!)
 */
export function buildVehicleCostPerspectives(
  tax: VehicleTax,
): MixedVehiclePerspectives {
  return {
    cashflowMinor: -tax.gross,
    deductibleVatMinor: tax.deductibleVat,
    costBaseMinor: tax.costBase,
    kupMinor: tax.kup,
    economicAfterRecoveredVatMinor: tax.gross - tax.deductibleVat,
  };
}

/**
 * Evaluates all statutory eligibility conditions for the Polish 50% VAT / 75% KUP
 * mixed-use business passenger vehicle profile (art. 86a VAT + art. 23 ust. 1 pkt 46a PIT).
 *
 * Strictly rejects private cars, leasing, vehicle purchases, insurance caps,
 * ryczałt (no KUP), VAT-exempt taxpayers, unconfirmed requests, and unverified years.
 */
export function evaluateMixedVehicleProfile(
  input: MixedVehicleEligibilityInput,
): MixedVehicleEvaluationResult {
  assertPgBigInt(input.netMinor, "netMinor");
  assertPgBigInt(input.vatMinor, "vatMinor");
  if (input.netMinor < 0n || input.vatMinor < 0n) {
    throw new ValidationError("Net and VAT amounts cannot be negative", {
      code: "INVALID_VEHICLE_TAX_AMOUNT",
    });
  }

  const reasons: string[] = [];

  if (!input.confirmed) {
    reasons.push("profile_confirmation_required");
  }
  if (!PL_VEHICLE_MIXED_VERIFIED_YEARS.includes(input.year)) {
    reasons.push(`unverified_tax_year:${input.year}`);
  }
  if (input.vehicleOwnership !== "business_asset_mixed") {
    reasons.push(`ineligible_vehicle_ownership:${input.vehicleOwnership}`);
  }
  if (input.expenseKind !== "operating") {
    reasons.push(`ineligible_expense_kind:${input.expenseKind}`);
  }
  if (input.vatPayerStatus !== "active_vat") {
    reasons.push(`ineligible_vat_status:${input.vatPayerStatus}`);
  }
  if (input.pitForm !== "skala" && input.pitForm !== "liniowy") {
    reasons.push(`ineligible_pit_form_no_kup:${input.pitForm}`);
  }

  const eligible = reasons.length === 0;
  const tax = mixedVehicleCost(input.netMinor, input.vatMinor, eligible);
  return {
    eligible,
    profileVersion: PL_VEHICLE_MIXED_PROFILE_VERSION,
    tax,
    perspectives: tax ? buildVehicleCostPerspectives(tax) : null,
    vatDeductionBps: eligible ? PL_VEHICLE_MIXED_VAT_BPS : null,
    kupDeductionBps: eligible ? PL_VEHICLE_MIXED_KUP_BPS : null,
    reasons,
    legalSources: PL_VEHICLE_TAX_LEGAL_SOURCES,
  };
}

const OWNERSHIP_SET: ReadonlySet<string> = new Set<MixedVehicleOwnershipKind>([
  "business_asset_mixed",
  "exclusive_business_vat26",
  "private_vehicle",
  "leasing_agreement",
]);
const EXPENSE_KIND_SET: ReadonlySet<string> = new Set<MixedVehicleExpenseKind>([
  "operating",
  "purchase",
  "leasing",
  "insurance",
  "other",
]);
const VAT_STATUS_SET: ReadonlySet<string> = new Set<MixedVehicleVatPayerStatus>(
  ["active_vat", "exempt", "unknown"],
);
const PIT_FORM_SET: ReadonlySet<string> = new Set<MixedVehiclePitForm>([
  "skala",
  "liniowy",
  "ryczalt",
  "other",
]);

export function parseMixedVehicleEligibilityInput(
  raw: unknown,
): MixedVehicleEligibilityInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Mixed vehicle input must be an object", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.year !== "number" || !Number.isInteger(obj.year)) {
    throw new ValidationError("Mixed vehicle input requires integer year", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  const parseMinor = (v: unknown, field: string): bigint => {
    if (typeof v === "bigint") return assertPgBigInt(v, field);
    if (typeof v === "string" && /^\d+$/.test(v.trim())) {
      return assertPgBigInt(BigInt(v.trim()), field);
    }
    throw new ValidationError(`${field} must be a non-negative bigint`, {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  };
  if (
    typeof obj.vehicleOwnership !== "string" ||
    !OWNERSHIP_SET.has(obj.vehicleOwnership)
  ) {
    throw new ValidationError("Invalid vehicleOwnership", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  if (
    typeof obj.expenseKind !== "string" ||
    !EXPENSE_KIND_SET.has(obj.expenseKind)
  ) {
    throw new ValidationError("Invalid expenseKind", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  if (
    typeof obj.vatPayerStatus !== "string" ||
    !VAT_STATUS_SET.has(obj.vatPayerStatus)
  ) {
    throw new ValidationError("Invalid vatPayerStatus", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  if (typeof obj.pitForm !== "string" || !PIT_FORM_SET.has(obj.pitForm)) {
    throw new ValidationError("Invalid pitForm", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  if (typeof obj.confirmed !== "boolean") {
    throw new ValidationError("confirmed must be boolean", {
      code: "INVALID_VEHICLE_TAX_INPUT",
    });
  }
  return {
    year: obj.year,
    netMinor: parseMinor(obj.netMinor, "netMinor"),
    vatMinor: parseMinor(obj.vatMinor, "vatMinor"),
    vehicleOwnership: obj.vehicleOwnership as MixedVehicleOwnershipKind,
    expenseKind: obj.expenseKind as MixedVehicleExpenseKind,
    vatPayerStatus: obj.vatPayerStatus as MixedVehicleVatPayerStatus,
    pitForm: obj.pitForm as MixedVehiclePitForm,
    confirmed: obj.confirmed,
  };
}

export const plVehicleMixedCostExtension: Extension<unknown, unknown> =
  Object.freeze({
    id: "pl-vehicle-mixed-cost",
    version: PL_VEHICLE_MIXED_PROFILE_VERSION,
    run(input: unknown): MixedVehicleEvaluationResult {
      return evaluateMixedVehicleProfile(parseMixedVehicleEligibilityInput(input));
    },
  });
