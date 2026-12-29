import { assertIsoDay } from "./money.js";
import { addCalendarDays, daysInCalendarMonth } from "./subscriptions.js";
import {
  type Day,
  type Id,
  type Money,
  ValidationError,
} from "./types.js";

export const CONTRACT_KINDS = [
  "life_insurance",
  "home_insurance",
  "auto_insurance",
  "telecom",
  "utilities",
  "lease",
  "loyalty",
  "other",
] as const;

export type ContractKind = (typeof CONTRACT_KINDS)[number];

export const CONTRACT_NOTICE_UNITS = ["days", "months", "manual"] as const;
export type ContractNoticeUnit = (typeof CONTRACT_NOTICE_UNITS)[number];

export const CONTRACT_DECISIONS = [
  "undecided",
  "keep",
  "cancel",
  "renewed",
] as const;
export type ContractDecision = (typeof CONTRACT_DECISIONS)[number];

export const CONTRACT_SUGGESTION_SOURCES = ["ocr", "ai"] as const;
export type ContractSuggestionSource =
  (typeof CONTRACT_SUGGESTION_SOURCES)[number];

export const CONTRACT_PAYMENT_CADENCES = [
  "once",
  "monthly",
  "quarterly",
  "semiannual",
  "annual",
] as const;
export type ContractPaymentCadence = (typeof CONTRACT_PAYMENT_CADENCES)[number];

export const CONTRACT_REMINDER_KINDS = ["open", "last"] as const;
export type ContractReminderKind = (typeof CONTRACT_REMINDER_KINDS)[number];

export const CONTRACT_REMINDER_STATUSES = [
  "scheduled",
  "sent",
  "cancelled",
  "dismissed",
] as const;
export type ContractReminderStatus =
  (typeof CONTRACT_REMINDER_STATUSES)[number];

export const CONTRACT_CALCULATION_METHODS = [
  "override",
  "months",
  "days",
  "manual",
] as const;
export type ContractCalculationMethod =
  (typeof CONTRACT_CALCULATION_METHODS)[number];

export const DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS: readonly number[] =
  Object.freeze([45]);

export const DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS: readonly number[] =
  Object.freeze([30, 7, 0]);

export const CONTRACT_DEADLINES_CALC_VERSION = "contracts.deadlines.v1" as const;

const CONTRACT_KIND_SET: ReadonlySet<string> = new Set(CONTRACT_KINDS);
const CONTRACT_NOTICE_UNIT_SET: ReadonlySet<string> = new Set(
  CONTRACT_NOTICE_UNITS,
);
const CONTRACT_DECISION_SET: ReadonlySet<string> = new Set(CONTRACT_DECISIONS);
const CONTRACT_PAYMENT_CADENCE_SET: ReadonlySet<string> = new Set(
  CONTRACT_PAYMENT_CADENCES,
);

export const MAX_NOTICE_DAYS = 3650 as const;
export const MAX_NOTICE_MONTHS = 120 as const;

export interface Notice {
  readonly ends: Day;
  readonly opens: Day;
  readonly count: number;
  readonly unit: ContractNoticeUnit;
  readonly override: Day | null;
}

export interface Deadline {
  readonly id: Id;
  readonly opens: Day;
  readonly last: Day | null;
  readonly renewal: Money | null;
}

export interface ValidateNoticeWindowInput {
  readonly startsOn: Day;
  readonly endsOn: Day | null;
  readonly noticeOpens: Day | null;
  readonly noticeCount: number | null;
  readonly noticeUnit: ContractNoticeUnit;
  readonly noticeOverride: Day | null;
  readonly noticeSentOn?: Day | null;
  readonly noticeConfirmedOn?: Day | null;
}

export interface ValidatedNoticeWindow {
  readonly startsOn: Day;
  readonly endsOn: Day | null;
  readonly noticeOpens: Day | null;
  readonly noticeCount: number | null;
  readonly noticeUnit: ContractNoticeUnit;
  readonly noticeOverride: Day | null;
  readonly last: Day | null;
  readonly calculationMethod: ContractCalculationMethod;
}

export function isContractKind(value: unknown): value is ContractKind {
  return typeof value === "string" && CONTRACT_KIND_SET.has(value);
}

export function isContractNoticeUnit(
  value: unknown,
): value is ContractNoticeUnit {
  return typeof value === "string" && CONTRACT_NOTICE_UNIT_SET.has(value);
}

export function isContractDecision(value: unknown): value is ContractDecision {
  return typeof value === "string" && CONTRACT_DECISION_SET.has(value);
}

export function isContractPaymentCadence(
  value: unknown,
): value is ContractPaymentCadence {
  return typeof value === "string" && CONTRACT_PAYMENT_CADENCE_SET.has(value);
}

/**
 * Subtracts `months` whole calendar months from an ISO day (`YYYY-MM-DD`),
 * clamping the day-of-month to the last valid calendar day of the target month
 * (e.g. `2028-03-31` minus 1 month -> `2028-02-29`, `2027-03-31` minus 1 month -> `2027-02-28`).
 * Never approximates a calendar month as 30 days.
 */
export function subtractCalendarMonths(day: Day, months: number): Day {
  const validDay = assertIsoDay(day);
  if (!Number.isInteger(months) || months < 0 || months > MAX_NOTICE_MONTHS) {
    throw new ValidationError(
      `Notice month count must be an integer between 0 and ${MAX_NOTICE_MONTHS}`,
      { code: "INVALID_NOTICE_COUNT", details: { months } },
    );
  }
  const year = Number.parseInt(validDay.slice(0, 4), 10);
  const month = Number.parseInt(validDay.slice(5, 7), 10);
  const dom = Number.parseInt(validDay.slice(8, 10), 10);

  const totalMonths = year * 12 + (month - 1) - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths - targetYear * 12 + 1;
  if (targetYear < 1 || targetYear > 9999) {
    throw new ValidationError("Computed calendar date is out of supported range", {
      code: "INVALID_DAY",
    });
  }
  const clampedDom = Math.min(dom, daysInCalendarMonth(targetYear, targetMonth));
  return assertIsoDay(
    `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDom).padStart(2, "0")}`,
  );
}

/**
 * Pure M3v2-25 notice calendar deadline calculator.
 * - `override` always takes precedence over computed `months` / `days` and works with `manual`.
 * - `unit === "manual"` without `override` returns `null`.
 * - `unit === "months"` subtracts true calendar months with last-day clamping (never 30 days).
 * - `unit === "days"` subtracts exact calendar days.
 * - Enforces window ordering: `opens <= ends` and, when non-null, `opens <= last <= ends`.
 */
export function deadline(n: Notice): Day | null {
  if (!n || typeof n !== "object") {
    throw new ValidationError("Notice input must be an object", {
      code: "INVALID_NOTICE",
    });
  }

  const ends = assertIsoDay(n.ends);
  const opens = assertIsoDay(n.opens);
  if (opens > ends) {
    throw new ValidationError(
      `Notice window opens (${opens}) cannot follow contract end date (${ends})`,
      { code: "INVALID_NOTICE_WINDOW", details: { opens, ends } },
    );
  }

  if (!isContractNoticeUnit(n.unit)) {
    throw new ValidationError(`Unsupported notice unit: "${String(n.unit)}"`, {
      code: "INVALID_NOTICE_UNIT",
    });
  }

  if (n.override !== null) {
    const override = assertIsoDay(n.override);
    if (override < opens || override > ends) {
      throw new ValidationError(
        `Notice override (${override}) must fall within [${opens}, ${ends}]`,
        { code: "INVALID_NOTICE_WINDOW", details: { opens, ends, override } },
      );
    }
    return override;
  }

  if (n.unit === "manual") {
    return null;
  }

  if (n.unit === "days") {
    if (
      !Number.isInteger(n.count) ||
      n.count < 1 ||
      n.count > MAX_NOTICE_DAYS
    ) {
      throw new ValidationError(
        `Notice day count must be an integer between 1 and ${MAX_NOTICE_DAYS}`,
        { code: "INVALID_NOTICE_COUNT", details: { count: n.count } },
      );
    }
    const computed = addCalendarDays(ends, -n.count);
    if (opens > computed) {
      throw new ValidationError(
        `Notice window opens (${opens}) cannot follow computed deadline (${computed})`,
        { code: "INVALID_NOTICE_WINDOW", details: { opens, last: computed, ends } },
      );
    }
    return computed;
  }

  // unit === "months"
  if (
    !Number.isInteger(n.count) ||
    n.count < 1 ||
    n.count > MAX_NOTICE_MONTHS
  ) {
    throw new ValidationError(
      `Notice month count must be an integer between 1 and ${MAX_NOTICE_MONTHS}`,
      { code: "INVALID_NOTICE_COUNT", details: { count: n.count } },
    );
  }
  const computed = subtractCalendarMonths(ends, n.count);
  if (opens > computed) {
    throw new ValidationError(
      `Notice window opens (${opens}) cannot follow computed deadline (${computed})`,
      { code: "INVALID_NOTICE_WINDOW", details: { opens, last: computed, ends } },
    );
  }
  return computed;
}

/**
 * Validates full contract term + notice window invariants (for API creation, updates,
 * and archive restore validation).
 */
export function validateNoticeWindow(
  input: ValidateNoticeWindowInput,
): ValidatedNoticeWindow {
  const startsOn = assertIsoDay(input.startsOn);
  const endsOn = input.endsOn !== null ? assertIsoDay(input.endsOn) : null;
  const noticeOpens =
    input.noticeOpens !== null ? assertIsoDay(input.noticeOpens) : null;
  const noticeOverride =
    input.noticeOverride !== null ? assertIsoDay(input.noticeOverride) : null;
  const noticeSentOn =
    input.noticeSentOn !== undefined && input.noticeSentOn !== null
      ? assertIsoDay(input.noticeSentOn)
      : null;
  const noticeConfirmedOn =
    input.noticeConfirmedOn !== undefined && input.noticeConfirmedOn !== null
      ? assertIsoDay(input.noticeConfirmedOn)
      : null;

  if (!isContractNoticeUnit(input.noticeUnit)) {
    throw new ValidationError(
      `Unsupported notice unit: "${String(input.noticeUnit)}"`,
      { code: "INVALID_NOTICE_UNIT" },
    );
  }

  if (endsOn !== null && endsOn < startsOn) {
    throw new ValidationError(
      `Contract end date (${endsOn}) cannot precede start date (${startsOn})`,
      { code: "INVALID_NOTICE_WINDOW", details: { startsOn, endsOn } },
    );
  }

  if (noticeConfirmedOn !== null) {
    if (noticeSentOn === null) {
      throw new ValidationError(
        "noticeConfirmedOn requires noticeSentOn to be set",
        { code: "NOTICE_SENT_REQUIRED" },
      );
    }
    if (noticeConfirmedOn < noticeSentOn) {
      throw new ValidationError(
        `noticeConfirmedOn (${noticeConfirmedOn}) cannot precede noticeSentOn (${noticeSentOn})`,
        {
          code: "INVALID_NOTICE_WINDOW",
          details: { noticeSentOn, noticeConfirmedOn },
        },
      );
    }
  }

  let normalizedCount: number | null = input.noticeCount;
  if (input.noticeUnit === "manual") {
    if (normalizedCount !== null && normalizedCount !== 0) {
      throw new ValidationError(
        "noticeCount must be null when noticeUnit is 'manual'",
        { code: "INVALID_NOTICE_COUNT" },
      );
    }
    normalizedCount = null;
  } else {
    if (endsOn === null) {
      throw new ValidationError(
        `endsOn is required when noticeUnit is '${input.noticeUnit}'`,
        { code: "INVALID_NOTICE_WINDOW" },
      );
    }
    const maxCount =
      input.noticeUnit === "days" ? MAX_NOTICE_DAYS : MAX_NOTICE_MONTHS;
    if (
      normalizedCount === null ||
      !Number.isInteger(normalizedCount) ||
      normalizedCount < 1 ||
      normalizedCount > maxCount
    ) {
      throw new ValidationError(
        `noticeCount must be an integer between 1 and ${maxCount} for unit '${input.noticeUnit}'`,
        { code: "INVALID_NOTICE_COUNT", details: { noticeCount: normalizedCount } },
      );
    }
  }

  if (noticeOpens !== null && endsOn !== null && noticeOpens > endsOn) {
    throw new ValidationError(
      `Notice window opens (${noticeOpens}) cannot follow endsOn (${endsOn})`,
      { code: "INVALID_NOTICE_WINDOW", details: { noticeOpens, endsOn } },
    );
  }

  if (noticeOverride !== null) {
    if (noticeOpens !== null && noticeOverride < noticeOpens) {
      throw new ValidationError(
        `Notice override (${noticeOverride}) cannot precede noticeOpens (${noticeOpens})`,
        {
          code: "INVALID_NOTICE_WINDOW",
          details: { noticeOpens, noticeOverride },
        },
      );
    }
    if (endsOn !== null && noticeOverride > endsOn) {
      throw new ValidationError(
        `Notice override (${noticeOverride}) cannot follow endsOn (${endsOn})`,
        { code: "INVALID_NOTICE_WINDOW", details: { endsOn, noticeOverride } },
      );
    }
  }

  let last: Day | null;
  if (noticeOverride !== null) {
    last = noticeOverride;
  } else if (input.noticeUnit === "manual") {
    last = null;
  } else {
    // Delegate directly to `deadline()` so single source of truth computes exact calendar math
    const effectiveOpens = noticeOpens ?? (endsOn! < startsOn ? endsOn! : startsOn);
    if (noticeOpens !== null) {
      last = deadline({
        ends: endsOn!,
        opens: noticeOpens,
        count: normalizedCount!,
        unit: input.noticeUnit,
        override: null,
      });
    } else {
      // When noticeOpens is omitted, compute raw deadline without false opens > last rejection
      // against startsOn if e.g. a very short contract has notice window predating start,
      // then enforce last <= endsOn.
      const rawLast =
        input.noticeUnit === "days"
          ? addCalendarDays(endsOn!, -normalizedCount!)
          : subtractCalendarMonths(endsOn!, normalizedCount!);
      last = deadline({
        ends: endsOn!,
        opens: rawLast < effectiveOpens ? rawLast : effectiveOpens,
        count: normalizedCount!,
        unit: input.noticeUnit,
        override: null,
      });
    }
  }

  if (noticeOpens !== null && last !== null && noticeOpens > last) {
    throw new ValidationError(
      `Notice window opens (${noticeOpens}) cannot follow notice deadline (${last})`,
      { code: "INVALID_NOTICE_WINDOW", details: { noticeOpens, last } },
    );
  }

  const calculationMethod: ContractCalculationMethod =
    noticeOverride !== null
      ? "override"
      : input.noticeUnit === "months"
        ? "months"
        : input.noticeUnit === "days"
          ? "days"
          : "manual";

  return {
    startsOn,
    endsOn,
    noticeOpens,
    noticeCount: normalizedCount,
    noticeUnit: input.noticeUnit,
    noticeOverride,
    last,
    calculationMethod,
  };
}
