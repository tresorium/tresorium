import { assertIsoDay, assertPgBigInt } from "./money.js";
import type { Period } from "./reports.js";
import { type Day, ValidationError } from "./types.js";

export const RESERVE_KINDS = ["zus", "pit", "vat"] as const;
export type ReserveKind = (typeof RESERVE_KINDS)[number];

export const BUSINESS_RESERVES_CALC_VERSION = "business-reserves-v1" as const;

const RESERVE_KIND_SET: ReadonlySet<string> = new Set(RESERVE_KINDS);

export function isReserveKind(value: unknown): value is ReserveKind {
  return typeof value === "string" && RESERVE_KIND_SET.has(value);
}

export interface Reserves {
  readonly balance: bigint;
  readonly unpaid: Record<ReserveKind, bigint>;
  readonly known: bigint;
  readonly available: bigint;
  readonly pendingDocuments: number;
}

export interface ReserveComponentInput {
  readonly kind: ReserveKind;
  readonly amountMinor: bigint;
  readonly paidMinor: bigint;
}

export interface ComputeBusinessReservesInput {
  readonly balance: bigint;
  readonly reserves: readonly ReserveComponentInput[];
  readonly known: bigint;
  readonly pendingDocuments: number;
}

/**
 * Pure BigInt business reserve calculation (§15.3 / M3v2-56):
 *   unpaid[kind] = sum(max(0n, reserve.amountMinor - reserve.paidMinor))
 *   available    = balance - (unpaid.zus + unpaid.pit + unpaid.vat) - known
 *
 * Paying a reserve reduces BOTH `balance` and `unpaid[kind]` by the exact
 * payment amount, leaving `available` strictly invariant.
 * Negative `available` values are preserved verbatim so cash deficits stay visible.
 */
export function computeBusinessReserves(
  input: ComputeBusinessReservesInput,
): Reserves {
  const balance = assertPgBigInt(input.balance, "reserves.balance");
  const known = assertPgBigInt(input.known, "reserves.known");
  if (known < 0n) {
    throw new ValidationError("Known obligations total cannot be negative", {
      code: "INVALID_KNOWN_OBLIGATIONS",
    });
  }
  if (
    !Number.isInteger(input.pendingDocuments) ||
    input.pendingDocuments < 0
  ) {
    throw new ValidationError(
      "Pending documents count must be a non-negative integer",
      { code: "INVALID_PENDING_DOCUMENTS" },
    );
  }

  const unpaid: Record<ReserveKind, bigint> = {
    zus: 0n,
    pit: 0n,
    vat: 0n,
  };

  for (const item of input.reserves) {
    if (!isReserveKind(item.kind)) {
      throw new ValidationError(`Invalid reserve kind: ${String(item.kind)}`, {
        code: "INVALID_RESERVE_KIND",
      });
    }
    const amount = assertPgBigInt(item.amountMinor, "reserve.amountMinor");
    const paid = assertPgBigInt(item.paidMinor, "reserve.paidMinor");
    if (amount < 0n) {
      throw new ValidationError("Reserve amount cannot be negative", {
        code: "INVALID_RESERVE_AMOUNT",
      });
    }
    if (paid < 0n) {
      throw new ValidationError("Reserve paid amount cannot be negative", {
        code: "INVALID_RESERVE_PAID",
      });
    }
    const remaining = amount > paid ? amount - paid : 0n;
    unpaid[item.kind] += remaining;
  }

  const unpaidTotal = unpaid.zus + unpaid.pit + unpaid.vat;
  const available = assertPgBigInt(
    balance - unpaidTotal - known,
    "reserves.available",
  );

  return {
    balance,
    unpaid,
    known,
    available,
    pendingDocuments: input.pendingDocuments,
  };
}

/**
 * Parses a calendar month key (`YYYY-MM`) or half-open range (`YYYY-MM-DD..YYYY-MM-DD`)
 * into a canonical half-open `[from, to)` `Period`.
 */
export function parseBusinessPeriodParam(raw: string): Period {
  const trimmed = raw.trim();
  const ymMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(trimmed);
  if (ymMatch) {
    const year = Number.parseInt(ymMatch[1]!, 10);
    const month = Number.parseInt(ymMatch[2]!, 10);
    const from = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01` as Day;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const to = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01` as Day;
    return { from: assertIsoDay(from), to: assertIsoDay(to) };
  }
  const rangeMatch = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
  if (rangeMatch) {
    const from = assertIsoDay(rangeMatch[1]!);
    const to = assertIsoDay(rangeMatch[2]!);
    if (from >= to) {
      throw new ValidationError("Period start must be strictly before end", {
        code: "INVALID_PERIOD",
      });
    }
    return { from, to };
  }
  throw new ValidationError(
    "Invalid business period format: expected YYYY-MM or YYYY-MM-DD..YYYY-MM-DD",
    { code: "INVALID_PERIOD" },
  );
}
