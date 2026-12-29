import type { Money } from "@tresorium/core";

const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const NUMBER_FORMAT_CACHE = new Map<string, Intl.NumberFormat>();

function getCurrencyFormatter(
  locale: string,
  currency: string,
): Intl.NumberFormat {
  const normalizedLocale = locale.trim() || "en-US";
  const key = `${normalizedLocale}::${currency}`;
  const cached = NUMBER_FORMAT_CACHE.get(key);
  if (cached) return cached;

  const formatter = new Intl.NumberFormat(normalizedLocale, {
    style: "currency",
    currency,
  });
  if (NUMBER_FORMAT_CACHE.size < 128) {
    NUMBER_FORMAT_CACHE.set(key, formatter);
  }
  return formatter;
}

/**
 * Formats an exact minor-unit `bigint` `Money` value using `Intl.NumberFormat`
 * without converting through IEEE-754 floating-point `number`.
 */
export function formatMoney(m: Money, locale: string): string {
  if (typeof m.minor !== "bigint") {
    throw new TypeError("Money.minor must be a bigint");
  }
  const currency = String(m.currency ?? "")
    .trim()
    .toUpperCase();
  if (!CURRENCY_CODE_RE.test(currency)) {
    throw new RangeError(
      `Invalid ISO-4217 currency code: "${String(m.currency)}"`,
    );
  }

  const formatter = getCurrencyFormatter(locale, currency);
  const scale = formatter.resolvedOptions().maximumFractionDigits ?? 2;

  const isNegative = m.minor < 0n;
  const absMinor = isNegative ? -m.minor : m.minor;
  const digits = absMinor.toString(10);

  let decimalString: string;
  if (scale <= 0) {
    decimalString = digits;
  } else if (digits.length <= scale) {
    decimalString = `0.${digits.padStart(scale, "0")}`;
  } else {
    const splitAt = digits.length - scale;
    decimalString = `${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }

  const signed =
    isNegative && absMinor !== 0n ? `-${decimalString}` : decimalString;
  return formatter.format(signed as Intl.StringNumericLiteral);
}

export function getCurrencyMinorDigits(currency: string): number {
  const normalized = String(currency ?? "")
    .trim()
    .toUpperCase();
  if (!CURRENCY_CODE_RE.test(normalized)) return 2;
  const formatter = getCurrencyFormatter("en-US", normalized);
  return formatter.resolvedOptions().maximumFractionDigits ?? 2;
}

export function getLocaleDecimalSeparator(locale: string): "." | "," {
  const normalized = locale.trim() || "en-US";
  try {
    const parts = new Intl.NumberFormat(normalized).formatToParts(1.1);
    const dec = parts.find((p) => p.type === "decimal")?.value;
    return dec === "," ? "," : ".";
  } catch {
    return ".";
  }
}

/**
 * Parses a human-entered non-negative currency amount (accepting either `,` or
 * `.` decimal separators and space/NBSP thousands grouping) into exact `bigint`
 * minor units without ever touching IEEE-754 floating point.
 */
export function parseLocaleDecimalToMinor(
  raw: string,
  currency: string,
): bigint | null {
  const cleaned = raw
    .trim()
    .replace(/[\s\u00A0\u202F'_]/g, "");
  if (!cleaned || cleaned.startsWith("-") || cleaned.startsWith("+")) {
    return null;
  }

  const scale = getCurrencyMinorDigits(currency);

  // Normalize separator: if both `.` and `,` appear, treat the last one as decimal
  let normalized = cleaned;
  const lastComma = normalized.lastIndexOf(",");
  const lastDot = normalized.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      normalized = normalized.replaceAll(".", "").replace(",", ".");
    } else {
      normalized = normalized.replaceAll(",", "");
    }
  } else if (lastComma >= 0) {
    // Reject multiple commas
    if (normalized.indexOf(",") !== lastComma) return null;
    normalized = normalized.replace(",", ".");
  } else if (lastDot >= 0) {
    if (normalized.indexOf(".") !== lastDot) return null;
  }

  const match = /^(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return null;

  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  if (fracPart.length > scale) {
    return null;
  }
  const paddedFrac = scale > 0 ? fracPart.padEnd(scale, "0") : "";
  try {
    return BigInt(`${intPart}${paddedFrac}`);
  } catch {
    return null;
  }
}

/**
 * Parses a percentage string (`0`..`100`, up to 2 decimal places, accepting `,`
 * or `.`) into exact integer basis points (`0`..`10000`).
 */
export function parsePercentageToBps(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s\u00A0%]/g, "").replace(",", ".");
  if (!cleaned || cleaned.startsWith("-") || cleaned.startsWith("+")) {
    return null;
  }
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const frac = Number.parseInt((match[2] ?? "").padEnd(2, "0"), 10);
  const bps = whole * 100 + frac;
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    return null;
  }
  return bps;
}

/**
 * Formats integer basis points (`6000` -> `"60"`, `3350` -> `"33,5"` in pl-PL)
 * cleanly for percentage form inputs.
 */
export function formatBpsAsPercentage(bps: number, locale: string): string {
  const sep = getLocaleDecimalSeparator(locale);
  const clamped = Math.max(0, Math.round(bps));
  const whole = Math.floor(clamped / 100);
  const rem = clamped % 100;
  if (rem === 0) return String(whole);
  const frac = String(rem).padStart(2, "0").replace(/0+$/, "");
  return `${whole}${sep}${frac}`;
}

/**
 * Formats exact minor-unit `bigint` as an editable decimal input value using
 * the active locale's decimal separator (`"100,50"` in pl-PL, `"100.50"` in en-US).
 */
export function formatMinorForInput(
  minor: bigint,
  currency: string,
  locale: string,
): string {
  const scale = getCurrencyMinorDigits(currency);
  const sep = getLocaleDecimalSeparator(locale);
  const isNeg = minor < 0n;
  const abs = isNeg ? -minor : minor;
  const digits = abs.toString(10);
  if (scale <= 0) {
    return `${isNeg && abs !== 0n ? "-" : ""}${digits}`;
  }
  const padded = digits.padStart(scale + 1, "0");
  const splitAt = padded.length - scale;
  return `${isNeg && abs !== 0n ? "-" : ""}${padded.slice(0, splitAt)}${sep}${padded.slice(splitAt)}`;
}

/**
 * Formats a dot-decimal string for locale-appropriate input display/placeholders.
 */
export function formatDecimalForInput(rawDecimal: string, locale: string): string {
  const sep = getLocaleDecimalSeparator(locale);
  return sep === "," ? rawDecimal.replace(".", ",") : rawDecimal.replace(",", ".");
}

/**
 * Formats a half-open ISO day range `[fromIso, toExclusiveIso)` as a calm,
 * inclusive human date range using `Intl.DateTimeFormat` (zero `[from, to)` brackets).
 */
export function formatHumanDateRange(
  fromIso: string,
  toExclusiveIso: string,
  locale: string,
): string {
  const fromDate = new Date(`${fromIso}T00:00:00Z`);
  const endDate = new Date(`${toExclusiveIso}T00:00:00Z`);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return `${fromIso} – ${toExclusiveIso}`;
  }
  // Convert exclusive end day to inclusive last day
  endDate.setUTCDate(endDate.getUTCDate() - 1);
  const normalizedLocale = locale.trim() || "en-US";
  try {
    const sameYear = fromDate.getUTCFullYear() === endDate.getUTCFullYear();
    const sameMonth = sameYear && fromDate.getUTCMonth() === endDate.getUTCMonth();
    if (sameMonth) {
      const monthFmt = new Intl.DateTimeFormat(normalizedLocale, {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      });
      return `${fromDate.getUTCDate()}–${endDate.getUTCDate()} ${monthFmt.format(endDate)}`;
    }
    const dayFmt = new Intl.DateTimeFormat(normalizedLocale, {
      day: "numeric",
      month: "short",
      year: sameYear ? undefined : "numeric",
      timeZone: "UTC",
    });
    const endFmt = new Intl.DateTimeFormat(normalizedLocale, {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    return `${dayFmt.format(fromDate)} – ${endFmt.format(endDate)}`;
  } catch {
    return `${fromIso} – ${endDate.toISOString().slice(0, 10)}`;
  }
}
