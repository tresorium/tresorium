import { describe, expect, it } from "vitest";
import {
  type IssueTranslator,
  presentIssue,
} from "../../apps/web/src/lib/presentIssue.js";
import {
  formatBpsAsPercentage,
  formatDecimalForInput,
  formatHumanDateRange,
  formatMinorForInput,
  parseLocaleDecimalToMinor,
  parsePercentageToBps,
} from "../../packages/ui/src/formatMoney.js";

const mockT: IssueTranslator = (key, opts) => {
  if (opts && typeof opts.defaultValue === "string") {
    return opts.defaultValue;
  }
  return key;
};

describe("Task 6: Domain-Issue Presenter, TechNote & Locale-Aware Parsers", () => {
  it("maps known domain codes to human copy without echoing UPPER_SNAKE tokens", () => {
    const payroll = presentIssue("MISSING_PAYROLL", mockT);
    expect(payroll.title).not.toContain("MISSING_PAYROLL");
    expect(payroll.explanation).not.toContain("MISSING_PAYROLL");
    expect(payroll.technicalCode).toBe("MISSING_PAYROLL");

    const limit = presentIssue("MISSING_LIMIT", mockT);
    expect(limit.title).not.toContain("MISSING_LIMIT");
    expect(limit.explanation).not.toContain("MISSING_LIMIT");

    const unknown = presentIssue("FUTURE_UNKNOWN_CODE_999", mockT);
    expect(unknown.title).not.toContain("FUTURE_UNKNOWN_CODE_999");
    expect(unknown.explanation).not.toContain("FUTURE_UNKNOWN_CODE_999");
    expect(unknown.technicalCode).toBe("FUTURE_UNKNOWN_CODE_999");
  });

  it("Review Focus #2: parses locale decimals into exact BigInt minor units and rejects invalid bounds", () => {
    expect(parseLocaleDecimalToMinor("100,50", "PLN")).toBe(10050n);
    expect(parseLocaleDecimalToMinor("100.50", "PLN")).toBe(10050n);
    expect(parseLocaleDecimalToMinor("1 250,00", "PLN")).toBe(125000n);
    expect(parseLocaleDecimalToMinor("1\u00A0250,5", "PLN")).toBe(125050n);
    expect(parseLocaleDecimalToMinor("0", "PLN")).toBe(0n);
    expect(parseLocaleDecimalToMinor("500", "JPY")).toBe(500n);
    // Rejects negative, excess decimals, non-numeric
    expect(parseLocaleDecimalToMinor("-5,00", "PLN")).toBeNull();
    expect(parseLocaleDecimalToMinor("100.555", "PLN")).toBeNull();
    expect(parseLocaleDecimalToMinor("10.5", "JPY")).toBeNull();
    expect(parseLocaleDecimalToMinor("abc", "PLN")).toBeNull();
    expect(parseLocaleDecimalToMinor("", "PLN")).toBeNull();
    // Exact BigInt beyond Number.MAX_SAFE_INTEGER (no float precision loss)
    expect(parseLocaleDecimalToMinor("9999999999999999.99", "PLN")).toBe(
      999999999999999999n,
    );
  });

  it("converts percentages to exact bps and formats back cleanly", () => {
    expect(parsePercentageToBps("60")).toBe(6000);
    expect(parsePercentageToBps("33,33")).toBe(3333);
    expect(parsePercentageToBps("0")).toBe(0);
    expect(parsePercentageToBps("100")).toBe(10000);
    expect(parsePercentageToBps("100.01")).toBeNull();
    expect(parsePercentageToBps("-1")).toBeNull();
    expect(parsePercentageToBps("12.345")).toBeNull();

    expect(formatBpsAsPercentage(6000, "pl-PL")).toBe("60");
    expect(formatBpsAsPercentage(3350, "pl-PL")).toBe("33,5");
    expect(formatBpsAsPercentage(3350, "en-US")).toBe("33.5");
  });

  it("formats editable decimal inputs and human date ranges without half-open brackets", () => {
    expect(formatMinorForInput(10050n, "PLN", "pl-PL")).toBe("100,50");
    expect(formatMinorForInput(10050n, "USD", "en-US")).toBe("100.50");
    expect(formatDecimalForInput("1234.50", "pl-PL")).toBe("1234,50");
    expect(formatDecimalForInput("1234.50", "en-US")).toBe("1234.50");

    const rangePl = formatHumanDateRange("2026-12-01", "2027-01-01", "pl-PL");
    expect(rangePl).not.toContain("[");
    expect(rangePl).not.toContain(")");
    expect(rangePl.length).toBeGreaterThan(4);
  });
});
