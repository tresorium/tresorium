import { allocateLargestRemainder } from "./ledger.js";
import { assertIsoDay, assertPgBigInt, normalizeCurrency } from "./money.js";
import {
  type Currency,
  type Day,
  type Id,
  ValidationError,
} from "./types.js";

export const ALLOWANCE_CADENCES = [
  "none",
  "weekly",
  "biweekly",
  "monthly",
] as const;
export type AllowanceCadence = (typeof ALLOWANCE_CADENCES)[number];

export const ALLOWANCE_ENTRY_KINDS = [
  "grant",
  "expense",
  "cash_payout",
  "adjustment",
] as const;
export type AllowanceEntryKind = (typeof ALLOWANCE_ENTRY_KINDS)[number];

export const ALLOWANCE_ENTRY_STATES = [
  "draft",
  "approved",
  "reconciled",
  "rejected",
  "voided",
] as const;
export type AllowanceEntryState = (typeof ALLOWANCE_ENTRY_STATES)[number];

export const ALLOWANCE_GUARDIAN_STATUSES = ["active", "revoked"] as const;
export type AllowanceGuardianStatus =
  (typeof ALLOWANCE_GUARDIAN_STATUSES)[number];

export const ALLOWANCE_BPS_TOTAL = 10_000n as const;
export const ALLOWANCE_MAX_JARS = 20 as const;

export interface Jar {
  readonly id: Id;
  readonly bps: bigint;
  readonly balance: bigint;
  readonly name?: string;
  readonly goalMinor?: bigint | null;
}

export function isAllowanceCadence(value: unknown): value is AllowanceCadence {
  return (
    typeof value === "string" &&
    (ALLOWANCE_CADENCES as readonly string[]).includes(value)
  );
}

export function isAllowanceEntryKind(
  value: unknown,
): value is AllowanceEntryKind {
  return (
    typeof value === "string" &&
    (ALLOWANCE_ENTRY_KINDS as readonly string[]).includes(value)
  );
}

export function isAllowanceEntryState(
  value: unknown,
): value is AllowanceEntryState {
  return (
    typeof value === "string" &&
    (ALLOWANCE_ENTRY_STATES as readonly string[]).includes(value)
  );
}

export function normalizeAllowanceAlias(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 80) {
    throw new ValidationError(
      "Allowance program alias must be between 1 and 80 characters",
      { code: "INVALID_ALLOWANCE_ALIAS" },
    );
  }
  return trimmed;
}

export function normalizeAllowanceCurrency(raw: string): Currency {
  return normalizeCurrency(raw);
}

export function validateAllowanceJarBps(jarBps: readonly bigint[]): void {
  if (jarBps.length < 1 || jarBps.length > ALLOWANCE_MAX_JARS) {
    throw new ValidationError(
      `Allowance program must define between 1 and ${ALLOWANCE_MAX_JARS} jars`,
      { code: "INVALID_ALLOWANCE_JARS" },
    );
  }
  let sum = 0n;
  for (let i = 0; i < jarBps.length; i += 1) {
    const bps = jarBps[i]!;
    if (bps <= 0n || bps > ALLOWANCE_BPS_TOTAL) {
      throw new ValidationError(
        `Jar #${i + 1} allocation bps must be between 1 and 10000`,
        { code: "INVALID_ALLOWANCE_BPS" },
      );
    }
    sum += bps;
  }
  if (sum !== ALLOWANCE_BPS_TOTAL) {
    throw new ValidationError(
      `Allowance jar basis points must sum to exactly 10000 (got ${sum.toString(10)})`,
      { code: "ALLOWANCE_BPS_SUM_MISMATCH" },
    );
  }
}

/**
 * Splits a positive allowance grant amount (in minor units) across jars using
 * exact largest-remainder `bigint` arithmetic (`allocateLargestRemainder`).
 * Guarantees `jarBps` sums to `10_000n` and output parts sum to `totalMinor`.
 */
export function partitionAllowanceAmount(
  totalMinor: bigint,
  jarBps: readonly bigint[],
): bigint[] {
  const safeTotal = assertPgBigInt(totalMinor, "allowance.amountMinor");
  if (safeTotal <= 0n) {
    throw new ValidationError("Allowance grant amount must be strictly positive", {
      code: "INVALID_ALLOWANCE_AMOUNT",
    });
  }
  validateAllowanceJarBps(jarBps);

  const parts = allocateLargestRemainder(safeTotal, jarBps);
  let sum = 0n;
  for (const part of parts) {
    sum += part;
  }
  if (sum !== safeTotal) {
    throw new ValidationError(
      "Allowance partition failed exact minor-unit conservation check",
      { code: "ALLOWANCE_PARTITION_INVARIANT" },
    );
  }
  return parts;
}

function daysInUtcMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function addUtcDays(isoDay: Day, deltaDays: number): Day {
  const safe = assertIsoDay(isoDay);
  const [y, m, d] = safe.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return assertIsoDay(dt.toISOString().slice(0, 10));
}

function addUtcMonths(isoDay: Day, deltaMonths: number): Day {
  const safe = assertIsoDay(isoDay);
  const [y, m, d] = safe.split("-").map(Number) as [number, number, number];
  const totalMonths = y * 12 + (m - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth1 = (totalMonths % 12) + 1;
  const clampedDay = Math.min(d, daysInUtcMonth(nextYear, nextMonth1));
  const mm = String(nextMonth1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return assertIsoDay(`${nextYear}-${mm}-${dd}`);
}

export function computeNextAllowanceDate(
  fromDay: Day,
  cadence: AllowanceCadence,
): Day | null {
  const safe = assertIsoDay(fromDay);
  switch (cadence) {
    case "none":
      return null;
    case "weekly":
      return addUtcDays(safe, 7);
    case "biweekly":
      return addUtcDays(safe, 14);
    case "monthly":
      return addUtcMonths(safe, 1);
  }
}

export function formatAllowanceOccurrence(
  day: Day,
  cadence: AllowanceCadence,
): string {
  const safe = assertIsoDay(day);
  if (cadence === "monthly") {
    return safe.slice(0, 7);
  }
  if (cadence === "none") {
    return `once:${safe}`;
  }
  return safe;
}
