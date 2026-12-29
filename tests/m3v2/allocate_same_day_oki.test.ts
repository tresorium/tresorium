import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  computeOkiAverageForPortfolio,
  readOkiAccountAverage,
  readOkiMovements,
  stageOkiDays,
} from "../../apps/api/src/okiDays.js";
import {
  type CalculationReport,
  type Ctx,
  type Day,
  enumerateCalendarDays,
  gcdBigInt,
  type Id,
  type OkiAccount,
  type OkiDay,
  type OkiGroup,
  type OkiMovement,
  type OkiTotals,
  type Ratio,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  allocateOkiSameDayCorrection,
  okiAverage,
} from "../../packages/country-packs/pl/oki.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

interface FixtureDayJson {
  readonly portfolioId: Id;
  readonly day: Day;
  readonly group: OkiGroup;
  readonly minor: string | null;
  readonly sourceDay: Day | null;
  readonly missing: string[];
}

interface FixtureFlowJson {
  readonly day: Day;
  readonly deposit: string;
  readonly withdrawal: string;
}

interface FixtureRatioJson {
  readonly n: string;
  readonly d: string;
}

interface OkiDaysFixture {
  readonly portfolioId: Id;
  readonly otherPortfolioId: Id;
  readonly taxpayerId: Id;
  readonly scenarios: {
    readonly sameDayWeight3To1: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly correction: string;
        readonly allocated: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
        readonly held: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
        readonly annual: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
        readonly warning: boolean;
        readonly complete: boolean;
      };
    };
    readonly sameDayFractionalWeight1To2: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly correction: string;
        readonly allocated: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
        readonly held: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
        readonly annual: Record<Exclude<OkiGroup, "unclassified">, FixtureRatioJson>;
      };
    };
    readonly singleHeldDay2027: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly annualSavings: FixtureRatioJson;
        readonly heldSavings: FixtureRatioJson;
        readonly warning: boolean;
      };
    };
    readonly singleHeldDayLeap2028: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly annualSavings: FixtureRatioJson;
        readonly heldSavings: FixtureRatioJson;
        readonly warning: boolean;
      };
    };
    readonly outageAndMissingDay: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly annualInvestment: FixtureRatioJson;
        readonly heldInvestment: FixtureRatioJson;
        readonly complete: boolean;
        readonly warning: boolean;
      };
    };
    readonly reconcileZeroEod: {
      readonly year: number;
      readonly account: OkiAccount;
      readonly days: readonly FixtureDayJson[];
      readonly flows: readonly FixtureFlowJson[];
      readonly expected: {
        readonly value: null;
        readonly complete: boolean;
        readonly missingContains: string;
      };
    };
  };
}

const fixturePath = path.resolve(
  import.meta.dirname,
  "../fixtures/m3v2/oki-days.json",
);
const FIXTURE = JSON.parse(
  fs.readFileSync(fixturePath, "utf8"),
) as OkiDaysFixture;

function parseDays(raw: readonly FixtureDayJson[]): OkiDay[] {
  return raw.map((d) => ({
    portfolioId: d.portfolioId,
    day: d.day,
    group: d.group,
    minor: d.minor !== null ? BigInt(d.minor) : null,
    sourceDay: d.sourceDay,
    missing: [...d.missing],
  }));
}

function parseFlows(raw: readonly FixtureFlowJson[]): OkiMovement[] {
  return raw.map((f) => ({
    day: f.day,
    deposit: BigInt(f.deposit),
    withdrawal: BigInt(f.withdrawal),
  }));
}

function parseRatio(raw: FixtureRatioJson): Ratio {
  return { n: BigInt(raw.n), d: BigInt(raw.d) };
}

function addRatios(a: Ratio, b: Ratio): Ratio {
  const n = a.n * b.d + b.n * a.d;
  const d = a.d * b.d;
  if (n === 0n) return { n: 0n, d: 1n };
  const g = gcdBigInt(n, d);
  return { n: n / g, d: d / g };
}

function mulRatioByBigInt(r: Ratio, k: bigint): Ratio {
  const n = r.n * k;
  if (n === 0n) return { n: 0n, d: 1n };
  const g = gcdBigInt(n, r.d);
  return { n: n / g, d: r.d / g };
}

function sumTotals(t: OkiTotals): Ratio {
  return addRatios(addRatios(t.savings, t.investment), t.non_exempt);
}

function assertReducedRatio(r: Ratio): void {
  expect(r.d > 0n).toBe(true);
  if (r.n === 0n) {
    expect(r.d).toBe(1n);
  } else {
    expect(gcdBigInt(r.n, r.d)).toBe(1n);
  }
}

function assertTotalsReduced(t: OkiTotals): void {
  assertReducedRatio(t.savings);
  assertReducedRatio(t.investment);
  assertReducedRatio(t.non_exempt);
}

describe("M3v2-14 · allocate_same_day_oki (pure same-day correction & dual denominators)", () => {
  it("computes W = 800000n from multiple same-day deposits (1000000n) and withdrawals (800000n) with EOD 200000n and allocates 3:1 -> [600000n, 200000n]", () => {
    const sc = FIXTURE.scenarios.sameDayWeight3To1;
    const days = parseDays(sc.days);
    const flows = parseFlows(sc.flows);

    const allocated = allocateOkiSameDayCorrection(800_000n, {
      savings: 150_000n,
      investment: 50_000n,
      non_exempt: 0n,
    });
    expect(allocated).toEqual({
      savings: parseRatio(sc.expected.allocated.savings),
      investment: parseRatio(sc.expected.allocated.investment),
      non_exempt: parseRatio(sc.expected.allocated.non_exempt),
    });

    const report: CalculationReport<{
      annual: OkiTotals;
      held: OkiTotals;
      correction: bigint;
      warning: boolean;
    }> = okiAverage(sc.account, sc.year, days, flows);

    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.currency).toBe("PLN");
    expect(report.period).toEqual({ from: "2027-01-01", to: "2028-01-01" });
    expect(report.value).not.toBeNull();

    const val = report.value!;
    expect(val.correction).toBe(BigInt(sc.expected.correction));
    expect(val.warning).toBe(sc.expected.warning);

    expect(val.held).toEqual({
      savings: parseRatio(sc.expected.held.savings),
      investment: parseRatio(sc.expected.held.investment),
      non_exempt: parseRatio(sc.expected.held.non_exempt),
    });
    expect(val.annual).toEqual({
      savings: parseRatio(sc.expected.annual.savings),
      investment: parseRatio(sc.expected.annual.investment),
      non_exempt: parseRatio(sc.expected.annual.non_exempt),
    });

    assertTotalsReduced(val.held);
    assertTotalsReduced(val.annual);

    // Exact sum invariant over Q: Σ (avg_g * D) === (Σ V_g) + W
    const expectedTotal = 200_000n + 800_000n;
    expect(mulRatioByBigInt(sumTotals(val.held), 1n)).toEqual({
      n: expectedTotal,
      d: 1n,
    });
    expect(mulRatioByBigInt(sumTotals(val.annual), 365n)).toEqual({
      n: expectedTotal,
      d: 1n,
    });
  });

  it("preserves exact rational fractions for non-integer group weights (1:2 -> W/3 and 2W/3) without premature rounding", () => {
    const sc = FIXTURE.scenarios.sameDayFractionalWeight1To2;
    const days = parseDays(sc.days);
    const flows = parseFlows(sc.flows);

    const allocated = allocateOkiSameDayCorrection(100_000n, {
      savings: 100_000n,
      investment: 200_000n,
      non_exempt: 0n,
    });
    expect(allocated).toEqual({
      savings: parseRatio(sc.expected.allocated.savings),
      investment: parseRatio(sc.expected.allocated.investment),
      non_exempt: parseRatio(sc.expected.allocated.non_exempt),
    });

    const report = okiAverage(sc.account, sc.year, days, flows);
    expect(report.complete).toBe(true);
    expect(report.value).not.toBeNull();
    const val = report.value!;
    expect(val.correction).toBe(100_000n);
    expect(val.held).toEqual({
      savings: parseRatio(sc.expected.held.savings),
      investment: parseRatio(sc.expected.held.investment),
      non_exempt: parseRatio(sc.expected.held.non_exempt),
    });
    expect(val.annual).toEqual({
      savings: parseRatio(sc.expected.annual.savings),
      investment: parseRatio(sc.expected.annual.investment),
      non_exempt: parseRatio(sc.expected.annual.non_exempt),
    });
    assertTotalsReduced(val.held);
    assertTotalsReduced(val.annual);

    // Exact sum invariant over Q: (400000/3 + 800000/3) = 400000 = 300000 + 100000
    expect(mulRatioByBigInt(sumTotals(val.held), 1n)).toEqual({
      n: 400_000n,
      d: 1n,
    });
    expect(mulRatioByBigInt(sumTotals(val.annual), 365n)).toEqual({
      n: 400_000n,
      d: 1n,
    });
  });

  it("preserves exact rational sum invariant when all three statutory groups (savings, investment, non_exempt) are non-zero", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-07-01",
      closed: "2027-07-02",
      fundException: false,
    };
    const days: OkiDay[] = [
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-07-01",
        group: "savings",
        minor: 100n,
        sourceDay: "2027-07-01",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-07-01",
        group: "investment",
        minor: 200n,
        sourceDay: "2027-07-01",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-07-01",
        group: "non_exempt",
        minor: 400n,
        sourceDay: "2027-07-01",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-07-02",
        group: "savings",
        minor: 0n,
        sourceDay: "2027-07-02",
        missing: [],
      },
    ];
    const flows: OkiMovement[] = [
      { day: "2027-07-01", deposit: 1_500n, withdrawal: 1_000n },
    ];
    const report = okiAverage(account, 2027, days, flows);
    expect(report.complete).toBe(true);
    const val = report.value!;
    expect(val.correction).toBe(1_000n);
    expect(val.warning).toBe(true);
    assertTotalsReduced(val.annual);
    assertTotalsReduced(val.held);

    // Total = 700 + 1000 = 1700; heldDays = 2, annualDays = 365
    expect(mulRatioByBigInt(sumTotals(val.held), 2n)).toEqual({
      n: 1_700n,
      d: 1n,
    });
    expect(mulRatioByBigInt(sumTotals(val.annual), 365n)).toEqual({
      n: 1_700n,
      d: 1n,
    });
    expect(val.annual.savings).toEqual({ n: 340n, d: 511n });
    expect(val.annual.investment).toEqual({ n: 680n, d: 511n });
    expect(val.annual.non_exempt).toEqual({ n: 1360n, d: 511n });
  });

  it("sums W across multiple days and allocates proportionally strictly by annual group EOD sums (not day-by-day)", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-03-01",
      closed: "2027-03-03",
      fundException: false,
    };
    const days: OkiDay[] = [
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-03-01",
        group: "savings",
        minor: 100_000n,
        sourceDay: "2027-03-01",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-03-01",
        group: "investment",
        minor: 300_000n,
        sourceDay: "2027-03-01",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-03-02",
        group: "savings",
        minor: 200_000n,
        sourceDay: "2027-03-02",
        missing: [],
      },
      {
        portfolioId: FIXTURE.portfolioId,
        day: "2027-03-03",
        group: "investment",
        minor: 300_000n,
        sourceDay: "2027-03-03",
        missing: [],
      },
    ];
    const flows: OkiMovement[] = [
      { day: "2027-03-01", deposit: 50_000n, withdrawal: 20_000n }, // W_1 = 20000
      { day: "2027-03-02", deposit: 10_000n, withdrawal: 30_000n }, // W_2 = 10000
      { day: "2027-03-03", deposit: 100_000n, withdrawal: 0n }, // W_3 = 0
    ];

    const report = okiAverage(account, 2027, days, flows);
    expect(report.complete).toBe(true);
    const val = report.value!;
    // Annual EOD sums: savings = 300000n, investment = 600000n (1:2 ratio), total = 900000n
    // W = 30000n -> allocated 10000n to savings, 20000n to investment
    expect(val.correction).toBe(30_000n);
    expect(val.held.savings).toEqual({ n: 310_000n, d: 3n });
    expect(val.held.investment).toEqual({ n: 620_000n, d: 3n });
    expect(val.annual.savings).toEqual({ n: 62_000n, d: 73n });
    expect(val.annual.investment).toEqual({ n: 124_000n, d: 73n });

    expect(mulRatioByBigInt(sumTotals(val.held), 3n)).toEqual({
      n: 930_000n,
      d: 1n,
    });
    expect(mulRatioByBigInt(sumTotals(val.annual), 365n)).toEqual({
      n: 930_000n,
      d: 1n,
    });
  });

  it("single held day in 2027 with 36500n and zero flows gives annual=100n (D=365) and held=36500n (D=1) with warning=true", () => {
    const sc = FIXTURE.scenarios.singleHeldDay2027;
    const report = okiAverage(
      sc.account,
      sc.year,
      parseDays(sc.days),
      parseFlows(sc.flows),
    );
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    const val = report.value!;
    expect(val.correction).toBe(0n);
    expect(val.warning).toBe(true);
    expect(val.annual.savings).toEqual(parseRatio(sc.expected.annualSavings));
    expect(val.held.savings).toEqual(parseRatio(sc.expected.heldSavings));
    expect(val.annual.investment).toEqual({ n: 0n, d: 1n });
    expect(val.annual.non_exempt).toEqual({ n: 0n, d: 1n });
  });

  it("leap year 2028 divides annual average by 366n (not 365n)", () => {
    const sc = FIXTURE.scenarios.singleHeldDayLeap2028;
    const report = okiAverage(
      sc.account,
      sc.year,
      parseDays(sc.days),
      parseFlows(sc.flows),
    );
    expect(report.complete).toBe(true);
    expect(report.period).toEqual({ from: "2028-01-01", to: "2029-01-01" });
    const val = report.value!;
    expect(val.warning).toBe(true);
    expect(val.annual.savings).toEqual(parseRatio(sc.expected.annualSavings));
    expect(val.held.savings).toEqual(parseRatio(sc.expected.heldSavings));

    // Exact multiple of 366 gives exact integer 100/1
    const exactLeap = okiAverage(
      sc.account,
      2028,
      [
        {
          portfolioId: sc.account.portfolioId,
          day: "2028-02-29",
          group: "savings",
          minor: 36_600n,
          sourceDay: "2028-02-29",
          missing: [],
        },
      ],
      [],
    );
    expect(exactLeap.value!.annual.savings).toEqual({ n: 100n, d: 1n });
    expect(exactLeap.value!.held.savings).toEqual({ n: 36_600n, d: 1n });
  });

  it("full-year held account (opened <= year-01-01, closed null or >= year-12-31) has annual === held and warning === false", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2026-12-15",
      closed: null,
      fundException: false,
    };
    const all2027Days = enumerateCalendarDays("2027-01-01", "2027-12-31");
    expect(all2027Days.length).toBe(365);

    const days: OkiDay[] = all2027Days.map((day) => ({
      portfolioId: FIXTURE.portfolioId,
      day,
      group: "investment",
      minor: 50_000n,
      sourceDay: day,
      missing: [],
    }));
    const report = okiAverage(account, 2027, days, []);
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    const val = report.value!;
    expect(val.warning).toBe(false);
    expect(val.annual).toEqual(val.held);
    expect(val.annual.investment).toEqual({ n: 50_000n, d: 1n });

    // Also leap year 2028 full-year (opened 2028-01-01, closed 2028-12-31)
    const all2028Days = enumerateCalendarDays("2028-01-01", "2028-12-31");
    expect(all2028Days.length).toBe(366);
    const leapAccount: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2028-01-01",
      closed: "2028-12-31",
      fundException: false,
    };
    const leapDays: OkiDay[] = all2028Days.map((day) => ({
      portfolioId: FIXTURE.portfolioId,
      day,
      group: "savings",
      minor: 25_000n,
      sourceDay: day,
      missing: [],
    }));
    const leapReport = okiAverage(leapAccount, 2028, leapDays, []);
    expect(leapReport.complete).toBe(true);
    expect(leapReport.value!.warning).toBe(false);
    expect(leapReport.value!.annual).toEqual(leapReport.value!.held);
    expect(leapReport.value!.annual.savings).toEqual({ n: 25_000n, d: 1n });
  });

  it("returns partial result on outage day (minor=null or missing.length>0) and missing active calendar days, NEVER shrinking D to available priced days", () => {
    const sc = FIXTURE.scenarios.outageAndMissingDay;
    const report = okiAverage(
      sc.account,
      sc.year,
      parseDays(sc.days),
      parseFlows(sc.flows),
    );
    expect(report.complete).toBe(false);
    expect(report.missing).toContain("MISSING_MARKET_QUOTE:ETF");
    expect(report.missing).toContain("MISSING_OKI_VALUATION_DAYS");
    expect(report.value).not.toBeNull();

    const val = report.value!;
    expect(val.warning).toBe(true);
    // 2 priced days * 36500n = 73000n; heldDays = 4 (2027-06-14..17), annualDenom = 365.
    // D MUST be 365 and 4 — NEVER 2!
    expect(val.annual.investment).toEqual(
      parseRatio(sc.expected.annualInvestment),
    ); // 73000 / 365 = 200/1
    expect(val.held.investment).toEqual(parseRatio(sc.expected.heldInvestment)); // 73000 / 4 = 18250/1

    // Also non-null minor with non-empty missing array marks partial
    const partialRowReport = okiAverage(
      {
        portfolioId: FIXTURE.portfolioId,
        taxpayerId: FIXTURE.taxpayerId,
        opened: "2027-06-15",
        closed: "2027-06-15",
        fundException: false,
      },
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 36_500n,
          sourceDay: "2027-06-15",
          missing: ["MISSING_TAX_FX:USD/PLN"],
        },
      ],
      [],
    );
    expect(partialRowReport.complete).toBe(false);
    expect(partialRowReport.missing).toContain("MISSING_TAX_FX:USD/PLN");
    expect(partialRowReport.value!.annual.savings).toEqual({ n: 100n, d: 1n });
  });

  it("blocks full result when any active day has unclassified assets", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: false,
    };
    const report = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 36_500n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "unclassified",
          minor: 10_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [],
    );
    expect(report.complete).toBe(false);
    expect(report.missing).toContain("UNCLASSIFIED_OKI_ASSETS");
    expect(report.value).not.toBeNull();
    // Unclassified must NOT leak into savings/investment/non_exempt
    expect(report.value!.held.savings).toEqual({ n: 36_500n, d: 1n });
    expect(report.value!.held.investment).toEqual({ n: 0n, d: 1n });
    expect(report.value!.held.non_exempt).toEqual({ n: 0n, d: 1n });

    // If ONLY unclassified assets exist and W > 0n, cannot allocate W -> value: null + INCOMPLETE_OKI_CORRECTION_WEIGHTS (NOT RECONCILE_INSTITUTION!)
    const onlyUnclassifiedWithW = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "unclassified",
          minor: 50_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [{ day: "2027-06-15", deposit: 1_000n, withdrawal: 1_000n }],
    );
    expect(onlyUnclassifiedWithW.value).toBeNull();
    expect(onlyUnclassifiedWithW.complete).toBe(false);
    expect(onlyUnclassifiedWithW.missing).toContain("UNCLASSIFIED_OKI_ASSETS");
    expect(onlyUnclassifiedWithW.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(onlyUnclassifiedWithW.missing).not.toContain(
      "RECONCILE_INSTITUTION",
    );
    expect(
      onlyUnclassifiedWithW.assumptions.some((a) =>
        a.includes("incomplete"),
      ),
    ).toBe(true);
  });

  it("refuses W > 0n under valuation outage (both S > 0n and S === 0n), missing days (days = []), and savings + unclassified without emitting RECONCILE_INSTITUTION", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: false,
    };
    const sameDayFlow: OkiMovement[] = [
      { day: "2027-06-15", deposit: 1_000_000n, withdrawal: 800_000n },
    ];

    // 1a. Outage (investment: null) + W > 0n with S > 0n (must NOT allocate 100% of W to savings!)
    const outageWithPositiveSum = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 150_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "investment",
          minor: null,
          sourceDay: null,
          missing: ["MISSING_MARKET_QUOTE:ETF"],
        },
      ],
      sameDayFlow,
    );
    expect(outageWithPositiveSum.value).toBeNull();
    expect(outageWithPositiveSum.complete).toBe(false);
    expect(outageWithPositiveSum.missing).toContain("MISSING_MARKET_QUOTE:ETF");
    expect(outageWithPositiveSum.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(outageWithPositiveSum.missing).not.toContain(
      "RECONCILE_INSTITUTION",
    );
    expect(
      outageWithPositiveSum.assumptions.some((a) =>
        a.includes("cannot be proportionally allocated"),
      ),
    ).toBe(true);

    // 1b. Outage (investment: null) + W > 0n with S === 0n
    const outageWithZeroSum = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "investment",
          minor: null,
          sourceDay: null,
          missing: ["MISSING_MARKET_QUOTE:ETF"],
        },
      ],
      sameDayFlow,
    );
    expect(outageWithZeroSum.value).toBeNull();
    expect(outageWithZeroSum.complete).toBe(false);
    expect(outageWithZeroSum.missing).toContain("MISSING_MARKET_QUOTE:ETF");
    expect(outageWithZeroSum.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(outageWithZeroSum.missing).not.toContain("RECONCILE_INSTITUTION");

    // 2a. days = [] + W > 0n -> MISSING_OKI_VALUATION_DAYS + INCOMPLETE_OKI_CORRECTION_WEIGHTS, NO RECONCILE_INSTITUTION
    const emptyDaysWithW = okiAverage(account, 2027, [], sameDayFlow);
    expect(emptyDaysWithW.value).toBeNull();
    expect(emptyDaysWithW.complete).toBe(false);
    expect(emptyDaysWithW.missing).toContain("MISSING_OKI_VALUATION_DAYS");
    expect(emptyDaysWithW.missing).toContain("MISSING_OKI_DAY:2027-06-15");
    expect(emptyDaysWithW.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(emptyDaysWithW.missing).not.toContain("RECONCILE_INSTITUTION");

    // 2b. Partial missing calendar day + W > 0n with S > 0n
    const partialMissingDaysWithW = okiAverage(
      { ...account, opened: "2027-06-15", closed: "2027-06-16" },
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 150_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      sameDayFlow,
    );
    expect(partialMissingDaysWithW.value).toBeNull();
    expect(partialMissingDaysWithW.complete).toBe(false);
    expect(partialMissingDaysWithW.missing).toContain(
      "MISSING_OKI_VALUATION_DAYS",
    );
    expect(partialMissingDaysWithW.missing).toContain(
      "MISSING_OKI_DAY:2027-06-16",
    );
    expect(partialMissingDaysWithW.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(partialMissingDaysWithW.missing).not.toContain(
      "RECONCILE_INSTITUTION",
    );

    // 3. savings > 0n + unclassified > 0n + W > 0n
    const savingsAndUnclassifiedWithW = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 150_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "unclassified",
          minor: 50_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      sameDayFlow,
    );
    expect(savingsAndUnclassifiedWithW.value).toBeNull();
    expect(savingsAndUnclassifiedWithW.complete).toBe(false);
    expect(savingsAndUnclassifiedWithW.missing).toContain(
      "UNCLASSIFIED_OKI_ASSETS",
    );
    expect(savingsAndUnclassifiedWithW.missing).toContain(
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
    );
    expect(savingsAndUnclassifiedWithW.missing).not.toContain(
      "RECONCILE_INSTITUTION",
    );
  });

  it("handles unclassified with minor: 0n and minor: null across W === 0n and W > 0n", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: false,
    };
    const zeroUnclassifiedDay: OkiDay = {
      portfolioId: FIXTURE.portfolioId,
      day: "2027-06-15",
      group: "unclassified",
      minor: 0n,
      sourceDay: "2027-06-15",
      missing: [],
    };
    const nullUnclassifiedDay: OkiDay = {
      portfolioId: FIXTURE.portfolioId,
      day: "2027-06-15",
      group: "unclassified",
      minor: null,
      sourceDay: null,
      missing: [],
    };

    // minor: 0n with W === 0n -> partial 0/1, complete: false, UNCLASSIFIED_OKI_ASSETS
    const zeroNoW = okiAverage(account, 2027, [zeroUnclassifiedDay], []);
    expect(zeroNoW.complete).toBe(false);
    expect(zeroNoW.missing).toEqual(["UNCLASSIFIED_OKI_ASSETS"]);
    expect(zeroNoW.value).toEqual({
      annual: {
        savings: { n: 0n, d: 1n },
        investment: { n: 0n, d: 1n },
        non_exempt: { n: 0n, d: 1n },
      },
      held: {
        savings: { n: 0n, d: 1n },
        investment: { n: 0n, d: 1n },
        non_exempt: { n: 0n, d: 1n },
      },
      correction: 0n,
      warning: true,
    });

    // minor: 0n with W > 0n -> value: null, UNCLASSIFIED_OKI_ASSETS + INCOMPLETE_OKI_CORRECTION_WEIGHTS, NO RECONCILE_INSTITUTION
    const zeroWithW = okiAverage(
      account,
      2027,
      [zeroUnclassifiedDay],
      [{ day: "2027-06-15", deposit: 100n, withdrawal: 100n }],
    );
    expect(zeroWithW.value).toBeNull();
    expect(zeroWithW.complete).toBe(false);
    expect(zeroWithW.missing).toEqual([
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
      "UNCLASSIFIED_OKI_ASSETS",
    ]);

    // minor: null with W === 0n -> partial 0/1, complete: false, both UNCLASSIFIED_OKI_ASSETS and MISSING_OKI_VALUATION
    const nullNoW = okiAverage(account, 2027, [nullUnclassifiedDay], []);
    expect(nullNoW.complete).toBe(false);
    expect(nullNoW.missing).toEqual([
      "MISSING_OKI_VALUATION:2027-06-15:unclassified",
      "UNCLASSIFIED_OKI_ASSETS",
    ]);
    expect(nullNoW.value).not.toBeNull();
    expect(nullNoW.value!.held.savings).toEqual({ n: 0n, d: 1n });

    // minor: null with W > 0n -> value: null, NO RECONCILE_INSTITUTION
    const nullWithW = okiAverage(
      account,
      2027,
      [nullUnclassifiedDay],
      [{ day: "2027-06-15", deposit: 100n, withdrawal: 100n }],
    );
    expect(nullWithW.value).toBeNull();
    expect(nullWithW.complete).toBe(false);
    expect(nullWithW.missing).toEqual([
      "INCOMPLETE_OKI_CORRECTION_WEIGHTS",
      "MISSING_OKI_VALUATION:2027-06-15:unclassified",
      "UNCLASSIFIED_OKI_ASSETS",
    ]);
  });

  it("returns 0/1 and complete: true for a confirmed zero-asset account with W === 0n and fundException === false", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: false,
    };
    const report = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 0n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "investment",
          minor: 0n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [{ day: "2027-06-15", deposit: 50_000n, withdrawal: 0n }],
    );
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.value).toEqual({
      annual: {
        savings: { n: 0n, d: 1n },
        investment: { n: 0n, d: 1n },
        non_exempt: { n: 0n, d: 1n },
      },
      held: {
        savings: { n: 0n, d: 1n },
        investment: { n: 0n, d: 1n },
        non_exempt: { n: 0n, d: 1n },
      },
      correction: 0n,
      warning: true,
    });
  });

  it("uses exact Gregorian century leap/non-leap annual denominators (2000 -> 366n, 2100 -> 365n)", () => {
    // Year 2000 (divisible by 400 -> leap year -> D = 366n)
    const leapCentury = okiAverage(
      {
        portfolioId: FIXTURE.portfolioId,
        taxpayerId: FIXTURE.taxpayerId,
        opened: "2000-02-29",
        closed: "2000-02-29",
        fundException: false,
      },
      2000,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2000-02-29",
          group: "savings",
          minor: 36_600n,
          sourceDay: "2000-02-29",
          missing: [],
        },
      ],
      [],
    );
    expect(leapCentury.complete).toBe(true);
    expect(leapCentury.period).toEqual({ from: "2000-01-01", to: "2001-01-01" });
    expect(leapCentury.value!.warning).toBe(true);
    expect(leapCentury.value!.annual.savings).toEqual({ n: 100n, d: 1n });
    expect(leapCentury.value!.held.savings).toEqual({ n: 36_600n, d: 1n });

    // Year 2100 (divisible by 100, NOT 400 -> non-leap year -> D = 365n)
    const nonLeapCentury = okiAverage(
      {
        portfolioId: FIXTURE.portfolioId,
        taxpayerId: FIXTURE.taxpayerId,
        opened: "2100-03-01",
        closed: "2100-03-01",
        fundException: false,
      },
      2100,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2100-03-01",
          group: "savings",
          minor: 36_500n,
          sourceDay: "2100-03-01",
          missing: [],
        },
      ],
      [],
    );
    expect(nonLeapCentury.complete).toBe(true);
    expect(nonLeapCentury.period).toEqual({
      from: "2100-01-01",
      to: "2101-01-01",
    });
    expect(nonLeapCentury.value!.warning).toBe(true);
    expect(nonLeapCentury.value!.annual.savings).toEqual({ n: 100n, d: 1n });
    expect(nonLeapCentury.value!.held.savings).toEqual({ n: 36_500n, d: 1n });
  });

  it("applies art. 23 ust. 5 fund exception -> correction === 0n even with same-day deposits & withdrawals", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: true,
    };
    const report = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "investment",
          minor: 200_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [{ day: "2027-06-15", deposit: 1_000_000n, withdrawal: 800_000n }],
    );
    expect(report.complete).toBe(true);
    expect(report.value!.correction).toBe(0n);
    expect(report.value!.held.investment).toEqual({ n: 200_000n, d: 1n });
    expect(report.value!.annual.investment).toEqual({ n: 40_000n, d: 73n });
    expect(report.assumptions.some((a) => a.includes("23 ust. 5"))).toBe(true);

    // Fund exception with 0 EOD and same-day flows still has W=0n (no RECONCILE_INSTITUTION!)
    const zeroEodFund = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "investment",
          minor: 0n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [{ day: "2027-06-15", deposit: 500n, withdrawal: 500n }],
    );
    expect(zeroEodFund.complete).toBe(true);
    expect(zeroEodFund.value!.correction).toBe(0n);
    expect(zeroEodFund.missing).toEqual([]);
  });

  it("yields correction === 0n for deposit without same-day withdrawal or withdrawal without same-day deposit", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-16",
      fundException: false,
    };
    const report = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 1_000_000n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-16",
          group: "savings",
          minor: 200_000n,
          sourceDay: "2027-06-16",
          missing: [],
        },
      ],
      [
        { day: "2027-06-15", deposit: 1_000_000n, withdrawal: 0n },
        { day: "2027-06-16", deposit: 0n, withdrawal: 800_000n },
      ],
    );
    expect(report.complete).toBe(true);
    expect(report.value!.correction).toBe(0n);
    expect(report.value!.held.savings).toEqual({ n: 600_000n, d: 1n });
  });

  it("returns value: null and RECONCILE_INSTITUTION when W = 500n and annual EOD sum is 0n (never divides by zero)", () => {
    const sc = FIXTURE.scenarios.reconcileZeroEod;
    const report = okiAverage(
      sc.account,
      sc.year,
      parseDays(sc.days),
      parseFlows(sc.flows),
    );
    expect(report.value).toBeNull();
    expect(report.complete).toBe(false);
    expect(report.missing).toEqual([sc.expected.missingContains]);

    expect(
      allocateOkiSameDayCorrection(500n, {
        savings: 0n,
        investment: 0n,
        non_exempt: 0n,
      }),
    ).toBeNull();
  });

  it("returns clean zero totals and warning === false without divide-by-zero when account is not active in year", () => {
    const openedNextYear: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2028-01-01",
      closed: null,
      fundException: false,
    };
    const closedPrevYear: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2026-01-01",
      closed: "2026-12-31",
      fundException: false,
    };

    for (const acc of [openedNextYear, closedPrevYear]) {
      const report = okiAverage(
        acc,
        2027,
        [
          {
            portfolioId: FIXTURE.portfolioId,
            day: "2027-06-15",
            group: "savings",
            minor: 100_000n,
            sourceDay: "2027-06-15",
            missing: [],
          },
        ],
        [{ day: "2027-06-15", deposit: 50_000n, withdrawal: 50_000n }],
      );
      expect(report.complete).toBe(true);
      expect(report.missing).toEqual([]);
      expect(report.value).toEqual({
        annual: {
          savings: { n: 0n, d: 1n },
          investment: { n: 0n, d: 1n },
          non_exempt: { n: 0n, d: 1n },
        },
        held: {
          savings: { n: 0n, d: 1n },
          investment: { n: 0n, d: 1n },
          non_exempt: { n: 0n, d: 1n },
        },
        correction: 0n,
        warning: false,
      });
    }
  });

  it("validates negative flows, duplicate (day, group) rows, invalid dates/years, and ignores unrelated portfolios/out-of-range days", () => {
    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerId,
      opened: "2027-06-15",
      closed: "2027-06-15",
      fundException: false,
    };
    const validDay: OkiDay = {
      portfolioId: FIXTURE.portfolioId,
      day: "2027-06-15",
      group: "savings",
      minor: 36_500n,
      sourceDay: "2027-06-15",
      missing: [],
    };

    // Negative deposit or withdrawal throws ValidationError
    expect(() =>
      okiAverage(
        account,
        2027,
        [validDay],
        [{ day: "2027-06-15", deposit: -1n, withdrawal: 0n }],
      ),
    ).toThrow(ValidationError);

    expect(() =>
      okiAverage(
        account,
        2027,
        [validDay],
        [{ day: "2027-06-15", deposit: 0n, withdrawal: -100n }],
      ),
    ).toThrow(ValidationError);

    // Duplicate (day, group) for same portfolio inside active range throws ValidationError
    expect(() =>
      okiAverage(account, 2027, [validDay, { ...validDay }], []),
    ).toThrow(ValidationError);

    // Invalid closed < opened throws ValidationError
    expect(() =>
      okiAverage(
        { ...account, opened: "2027-06-20", closed: "2027-06-15" },
        2027,
        [],
        [],
      ),
    ).toThrow(ValidationError);

    // Ignores other portfolio rows and flows/days outside [activeFrom, activeTo]
    const filtered = okiAverage(
      account,
      2027,
      [
        validDay,
        {
          portfolioId: FIXTURE.otherPortfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: 9_999_999n,
          sourceDay: "2027-06-15",
          missing: [],
        },
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-14",
          group: "savings",
          minor: 8_888_888n,
          sourceDay: "2027-06-14",
          missing: [],
        },
      ],
      [
        { day: "2027-06-14", deposit: 500_000n, withdrawal: 500_000n },
        { day: "2027-06-16", deposit: 500_000n, withdrawal: 500_000n },
      ],
    );
    expect(filtered.complete).toBe(true);
    expect(filtered.value!.correction).toBe(0n);
    expect(filtered.value!.held.savings).toEqual({ n: 36_500n, d: 1n });

    // Negative minor triggers RECONCILE_INSTITUTION safely instead of corrupting weights
    const negMinor = okiAverage(
      account,
      2027,
      [
        {
          portfolioId: FIXTURE.portfolioId,
          day: "2027-06-15",
          group: "savings",
          minor: -100n,
          sourceDay: "2027-06-15",
          missing: [],
        },
      ],
      [],
    );
    expect(negMinor.value).toBeNull();
    expect(negMinor.complete).toBe(false);
    expect(negMinor.missing).toContain("RECONCILE_INSTITUTION");
  });
});

describe("M3v2-14 · API loader (readOkiMovements & computeOkiAverageForPortfolio under FORCE RLS)", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;

  let wsId: Id;
  let ownerId: Id;
  let otherUserId: Id;
  let ownerScopeId: Id;
  let otherScopeId: Id;
  let portfolioId: Id;
  let okiAccountId: Id;
  let ownerRunId: Id;
  let ownerCtx: Ctx;
  let otherCtx: Ctx;

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshUrl });
    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl);

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(appUrl);

    wsId = crypto.randomUUID();
    ownerId = crypto.randomUUID();
    otherUserId = crypto.randomUUID();
    ownerScopeId = crypto.randomUUID();
    otherScopeId = crypto.randomUUID();
    portfolioId = crypto.randomUUID();
    okiAccountId = crypto.randomUUID();

    ownerCtx = { workspace_id: wsId, user_id: ownerId, role: "owner" };
    otherCtx = { workspace_id: wsId, user_id: otherUserId, role: "member" };

    // Bootstrap minimal workspace, two users, private scopes, OKI portfolio + account
    await adminPool.query(
      `INSERT INTO public.workspaces (id, kind, base_currency, timezone, country, enabled_modules)
       VALUES ($1::uuid, 'household', 'PLN', 'Europe/Warsaw', 'PL',
               '["country_packs","investments_net_worth","household"]'::jsonb)`,
      [wsId],
    );
    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'owner', 'active'),
              ($1::uuid, $3::uuid, 'member', 'active')`,
      [wsId, ownerId, otherUserId],
    );
    await adminPool.query(
      `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'private'),
              ($4::uuid, $2::uuid, $5::uuid, 'private')`,
      [ownerScopeId, wsId, ownerId, otherScopeId, otherUserId],
    );

    // Create 1:1 portfolio + oki_account in one transaction under tresorium_app RLS
    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             'OKI Broker 14', 'PLN', 'oki', 'mixed'
           )`,
          [portfolioId, wsId, ownerScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on, fund_exception
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, $4::uuid, true,
             'Dom Maklerski Test', 'brokerage', '2027-06-15', '2027-06-15', false
           )`,
          [okiAccountId, wsId, ownerScopeId, ownerId, portfolioId],
        );

        // Stage and publish active valuation_run with 3:1 EOD (savings 150000n, investment 50000n)
        ownerRunId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.valuation_runs (
             id, workspace_id, scope_id, owner_user_id, visibility,
             generation, base_currency, from_day, to_day,
             source_revision, membership_epoch, state, is_active, published_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             1, 'PLN', '2027-06-15', '2027-06-15',
             'rev-oki14-1', 1, 'published', true, now()
           )`,
          [ownerRunId, wsId, ownerScopeId, ownerId],
        );
        await stageOkiDays(tx, ownerRunId, [
          {
            portfolioId,
            day: "2027-06-15",
            group: "savings",
            minor: 150_000n,
            sourceDay: "2027-06-15",
            missing: [],
          },
          {
            portfolioId,
            day: "2027-06-15",
            group: "investment",
            minor: 50_000n,
            sourceDay: "2027-06-15",
            missing: [],
          },
          {
            portfolioId,
            day: "2027-06-15",
            group: "non_exempt",
            minor: 0n,
            sourceDay: "2027-06-15",
            missing: [],
          },
        ]);

        // Insert a broker BUY + SELL trade on 2027-06-15 (trading turnover MUST NOT enter W!)
        const instId = crypto.randomUUID();
        await adminPool.query(
          `INSERT INTO public.instruments (id, symbol, name, kind, currency, scale)
           VALUES ($1::uuid, 'WIG20TEST', 'WIG20 ETF Test', 'etf', 'PLN', 4)`,
          [instId],
        );
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, status
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private',
              $4::uuid, $5::uuid, 'buy', '2027-06-15T10:00:00Z', '2027-06-15',
              100000, 4, 500000, 'PLN', 0, 'active'),
             ($1::uuid, $2::uuid, $3::uuid, 'private',
              $4::uuid, $5::uuid, 'sell', '2027-06-15T14:00:00Z', '2027-06-15',
              100000, 4, 500000, 'PLN', 0, 'active')`,
          [wsId, ownerScopeId, ownerId, portfolioId, instId],
        );

        // Insert confirmed deposits (400000 + 600000 = 1000000) & withdrawals (300000 + 500000 = 800000)
        // PLUS transfer_in, transfer_out, receivable, and unconfirmed withdrawal — all of which MUST be excluded!
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day, last_valuation_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', NULL, 'pln_cash', 'PLN', 400000, 400000, true, 'bank_stmt'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', NULL, 'pln_cash', 'PLN', 600000, 600000, true, 'bank_stmt'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-15', NULL, 'pln_cash', 'PLN', 300000, 300000, true, 'bank_stmt'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-15', NULL, 'pln_cash', 'PLN', 500000, 500000, true, 'bank_stmt'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-15', NULL, 'pln_cash', 'PLN', 999999, 999999, false, 'unconfirmed_draft'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'transfer_in', '2027-06-15', '2027-06-14', 'pln_cash', 'PLN', 700000, 700000, true, 'inst_transfer'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'transfer_out', '2027-06-15', '2027-06-15', 'pln_cash', 'PLN', 700000, 700000, true, 'inst_transfer'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'receivable', '2027-06-15', NULL, 'settlement_receivable', 'PLN', 600000, 600000, true, 'broker_t2'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2026-12-31', NULL, 'pln_cash', 'PLN', 250000, 250000, true, 'prior_year')`,
          [wsId, ownerScopeId, ownerId, okiAccountId, portfolioId],
        );
      },
      { pool: appPool },
    );
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  it("readOkiMovements loads strictly confirmed deposit/withdrawal events and excludes transfers, receivables, unconfirmed events, and trading turnover", async () => {
    const result = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(result.missing).toEqual([]);
    expect(result.movements).toEqual([
      {
        day: "2027-06-15",
        deposit: 1_000_000n,
        withdrawal: 800_000n,
      },
    ]);

    // End-to-end computeOkiAverageForPortfolio & readOkiAccountAverage
    const { account, report } = await withScope(
      ownerCtx,
      async (tx) => readOkiAccountAverage(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(account.portfolioId).toBe(portfolioId);
    expect(account.taxpayerId).toBe(ownerId);
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.value).toEqual({
      correction: 800_000n,
      warning: true,
      held: {
        savings: { n: 750_000n, d: 1n },
        investment: { n: 250_000n, d: 1n },
        non_exempt: { n: 0n, d: 1n },
      },
      annual: {
        savings: { n: 150_000n, d: 73n },
        investment: { n: 50_000n, d: 73n },
        non_exempt: { n: 0n, d: 1n },
      },
    });

    const directReport = await withScope(
      ownerCtx,
      async (tx) => computeOkiAverageForPortfolio(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(directReport).toEqual(report);
  });

  it("enforces FORCE RLS isolation: another user cannot read private OKI movements or compute average", async () => {
    const otherMovements = await withScope(
      otherCtx,
      async (tx) => readOkiMovements(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(otherMovements).toEqual({ movements: [], missing: [] });

    await expect(
      withScope(
        otherCtx,
        async (tx) => computeOkiAverageForPortfolio(tx, portfolioId, 2027),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
  });

  it("reports missing FX diagnostic when a confirmed foreign-currency movement lacks pln_minor and D-1 NBP Table A rate", async () => {
    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
             'deposit', '2027-06-15',
             'foreign_cash', 'EUR', 10000, NULL, true, 'fx_unpriced_deposit'
           )`,
          [wsId, ownerScopeId, ownerId, okiAccountId, portfolioId],
        );
      },
      { pool: appPool },
    );

    const movs = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(movs.missing).toContain("MISSING_OKI_MOVEMENT_FX:EUR/PLN:2027-06-15");

    const report = await withScope(
      ownerCtx,
      async (tx) => computeOkiAverageForPortfolio(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(report.complete).toBe(false);
    expect(report.missing).toContain(
      "MISSING_OKI_MOVEMENT_FX:EUR/PLN:2027-06-15",
    );

    // Same-day NBP fixing (2027-06-15) MUST NOT satisfy strict D-1 tax FX rule!
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, instrument, currency, interval, effective_day, quoted_at,
         basis, value_n, value_d, revision, is_current
       ) VALUES (
         'nbp:table_a', 'EUR/PLN', 'PLN', '1day', '2027-06-15', '2027-06-15T12:00:00Z',
         'fixing', 430, 100, 1, true
       )`,
    );
    const sameDayOnly = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(sameDayOnly.missing).toContain(
      "MISSING_OKI_MOVEMENT_FX:EUR/PLN:2027-06-15",
    );

    // Once strict D-1 NBP Table A fixing (2027-06-14, 4.25 PLN/EUR) is available, EUR 100.00 -> 425.00 PLN (42500n)
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, instrument, currency, interval, effective_day, quoted_at,
         basis, value_n, value_d, revision, is_current
       ) VALUES (
         'nbp:table_a', 'EUR/PLN', 'PLN', '1day', '2027-06-14', '2027-06-14T12:00:00Z',
         'fixing', 425, 100, 1, true
       )`,
    );
    const resolvedMovs = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, portfolioId, 2027),
      { pool: appPool },
    );
    expect(resolvedMovs.missing).toEqual([]);
    expect(resolvedMovs.movements).toEqual([
      {
        day: "2027-06-15",
        deposit: 1_042_500n,
        withdrawal: 800_000n,
      },
    ]);
  });

  it("readOkiAccountAverage clips movement FX gaps outside [opened, closed] in year", async () => {
    const clipPortfolioId = crypto.randomUUID();
    const clipOkiAccountId = crypto.randomUUID();

    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             'OKI Clip Window', 'PLN', 'oki', 'mixed'
           )`,
          [clipPortfolioId, wsId, ownerScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on, fund_exception
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, $4::uuid, true,
             'Bank Clip', 'brokerage', '2027-06-15', '2027-06-15', false
           )`,
          [clipOkiAccountId, wsId, ownerScopeId, ownerId, clipPortfolioId],
        );
        await stageOkiDays(tx, ownerRunId, [
          {
            portfolioId: clipPortfolioId,
            day: "2027-06-15",
            group: "savings",
            minor: 36_500n,
            sourceDay: "2027-06-15",
            missing: [],
          },
        ]);
        // Unpriced GBP deposits strictly outside [2027-06-15, 2027-06-15] inside 2027
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2027-06-14', 'foreign_cash', 'GBP', 5000, NULL, true, 'pre_open_gbp'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-16', 'foreign_cash', 'GBP', 5000, NULL, true, 'post_close_gbp')`,
          [wsId, ownerScopeId, ownerId, clipOkiAccountId, clipPortfolioId],
        );
      },
      { pool: appPool },
    );

    const rawMovs = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, clipPortfolioId, 2027),
      { pool: appPool },
    );
    expect(rawMovs.missing).toEqual([
      "MISSING_OKI_MOVEMENT_FX:GBP/PLN:2027-06-14",
      "MISSING_OKI_MOVEMENT_FX:GBP/PLN:2027-06-16",
    ]);

    const { report } = await withScope(
      ownerCtx,
      async (tx) => readOkiAccountAverage(tx, clipPortfolioId, 2027),
      { pool: appPool },
    );
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.value!.correction).toBe(0n);
    expect(report.value!.annual.savings).toEqual({ n: 100n, d: 1n });
    expect(report.value!.held.savings).toEqual({ n: 36_500n, d: 1n });
  });

  it("readOkiAccountAverage skips movement FX checks when fundException === true", async () => {
    const fundPortfolioId = crypto.randomUUID();
    const fundOkiAccountId = crypto.randomUUID();

    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             'OKI TFI Fund Exception', 'PLN', 'oki', 'mixed'
           )`,
          [fundPortfolioId, wsId, ownerScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on,
             fund_exception, fund_exception_basis, fund_exception_source
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, $4::uuid, true,
             'TFI Test', 'investment_fund', '2027-06-15', '2027-06-15',
             true, 'art. 23 ust. 5 Dz.U. 2026 poz. 1098', 'TFI Regulamin OKI'
           )`,
          [fundOkiAccountId, wsId, ownerScopeId, ownerId, fundPortfolioId],
        );
        await stageOkiDays(tx, ownerRunId, [
          {
            portfolioId: fundPortfolioId,
            day: "2027-06-15",
            group: "investment",
            minor: 73_000n,
            sourceDay: "2027-06-15",
            missing: [],
          },
        ]);
        // Unpriced GBP same-day deposit + withdrawal INSIDE [opened, closed]
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', 'foreign_cash', 'GBP', 10000, NULL, true, 'tfi_unpriced_dep'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-15', 'foreign_cash', 'GBP', 10000, NULL, true, 'tfi_unpriced_wd')`,
          [wsId, ownerScopeId, ownerId, fundOkiAccountId, fundPortfolioId],
        );
      },
      { pool: appPool },
    );

    let cashEventsQueried = false;
    const { account, report } = await withScope(
      ownerCtx,
      async (tx) => {
        const querySpy = vi.spyOn(tx.client, "query");
        try {
          return await readOkiAccountAverage(tx, fundPortfolioId, 2027);
        } finally {
          cashEventsQueried = querySpy.mock.calls.some(([q]) => {
            const sql =
              typeof q === "string"
                ? q
                : ((q as { text?: string })?.text ?? "");
            return sql.includes("oki_cash_events");
          });
          querySpy.mockRestore();
        }
      },
      { pool: appPool },
    );

    expect(account.fundException).toBe(true);
    expect(cashEventsQueried).toBe(false);
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.value!.correction).toBe(0n);
    expect(report.value!.annual.investment).toEqual({ n: 200n, d: 1n });
    expect(report.value!.held.investment).toEqual({ n: 73_000n, d: 1n });
  });

  it("readOkiMovements enforces basis='fixing', private vs shared fx_snapshots isolation, and per-(scopeId, currency, eventDay) caching", async () => {
    const sharedScopeId = crypto.randomUUID();
    const privFxPortfolioId = crypto.randomUUID();
    const privFxOkiAccountId = crypto.randomUUID();
    const sharedFxPortfolioId = crypto.randomUUID();
    const sharedFxOkiAccountId = crypto.randomUUID();

    await adminPool.query(
      `INSERT INTO public.scopes (id, workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'shared')`,
      [sharedScopeId, wsId, ownerId],
    );

    await withScope(
      ownerCtx,
      async (tx) => {
        // Private OKI portfolio with TWO unpriced CHF events on the same day (deposit + withdrawal)
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             'OKI Private FX Scope', 'PLN', 'oki', 'mixed'
           )`,
          [privFxPortfolioId, wsId, ownerScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on, fund_exception
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, $4::uuid, true,
             'Broker Priv FX', 'brokerage', '2027-06-15', '2027-06-15', false
           )`,
          [privFxOkiAccountId, wsId, ownerScopeId, ownerId, privFxPortfolioId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', 'foreign_cash', 'CHF', 10000, NULL, true, 'priv_chf_dep'),
             ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
              'withdrawal', '2027-06-15', 'foreign_cash', 'CHF', 5000, NULL, true, 'priv_chf_wd')`,
          [wsId, ownerScopeId, ownerId, privFxOkiAccountId, privFxPortfolioId],
        );

        // Shared OKI portfolio with unpriced CHF and CAD deposits
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
             'OKI Shared FX Scope', 'PLN', 'oki', 'mixed'
           )`,
          [sharedFxPortfolioId, wsId, sharedScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on, fund_exception
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'shared',
             $5::uuid, $4::uuid, true,
             'Broker Shared FX', 'brokerage', '2027-06-15', '2027-06-15', false
           )`,
          [
            sharedFxOkiAccountId,
            wsId,
            sharedScopeId,
            ownerId,
            sharedFxPortfolioId,
          ],
        );
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, confirmed, source
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', 'foreign_cash', 'CHF', 10000, NULL, true, 'shared_chf_dep'),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid,
              'deposit', '2027-06-15', 'foreign_cash', 'CAD', 10000, NULL, true, 'shared_cad_dep')`,
          [
            wsId,
            sharedScopeId,
            ownerId,
            sharedFxOkiAccountId,
            sharedFxPortfolioId,
          ],
        );

        // Seed fx_snapshots:
        // 1. Private scope gets basis='raw' for CHF (MUST be ignored because basis != 'fixing')
        // 2. Private scope gets basis='fixing' for CAD (MUST NOT leak into shared portfolio!)
        // 3. Shared scope gets basis='fixing' for CHF at 4.60 (MUST NOT leak into private portfolio!)
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             source, table_number, effective_day, requested_day,
             mode, basis, from_currency, to_currency,
             rate_n, rate_d, source_minor, base_minor, quoted_at
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private',
              'nbp:table_a', '113/A/NBP/2027', '2027-06-14', '2027-06-15',
              'tax', 'raw', 'CHF', 'PLN',
              450, 100, 10000, 45000, '2027-06-14T12:00:00Z'),
             ($1::uuid, $2::uuid, $3::uuid, 'private',
              'nbp:table_a', '113/A/NBP/2027', '2027-06-14', '2027-06-15',
              'tax', 'fixing', 'CAD', 'PLN',
              300, 100, 10000, 30000, '2027-06-14T12:00:00Z'),
             ($1::uuid, $4::uuid, $3::uuid, 'shared',
              'nbp:table_a', '113/A/NBP/2027', '2027-06-14', '2027-06-15',
              'tax', 'fixing', 'CHF', 'PLN',
              460, 100, 10000, 46000, '2027-06-14T12:00:00Z')`,
          [wsId, ownerScopeId, ownerId, sharedScopeId],
        );
      },
      { pool: appPool },
    );

    // Private portfolio MUST NOT use basis='raw' or shared scope's CHF fixing
    const privBefore = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, privFxPortfolioId, 2027),
      { pool: appPool },
    );
    expect(privBefore.movements).toEqual([]);
    expect(privBefore.missing).toEqual([
      "MISSING_OKI_MOVEMENT_FX:CHF/PLN:2027-06-15",
    ]);

    // Shared portfolio uses shared CHF fixing (4.60 -> 46000n) and MUST NOT see private CAD fixing
    const sharedRes = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, sharedFxPortfolioId, 2027),
      { pool: appPool },
    );
    expect(sharedRes.movements).toEqual([
      { day: "2027-06-15", deposit: 46_000n, withdrawal: 0n },
    ]);
    expect(sharedRes.missing).toEqual([
      "MISSING_OKI_MOVEMENT_FX:CAD/PLN:2027-06-15",
    ]);

    // Now add basis='fixing' CHF snapshot (4.55) to private scope and verify caching across both CHF events
    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             source, table_number, effective_day, requested_day,
             mode, basis, from_currency, to_currency,
             rate_n, rate_d, source_minor, base_minor, quoted_at
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'nbp:table_a', '113/A/NBP/2027', '2027-06-14', '2027-06-15',
             'tax', 'fixing', 'CHF', 'PLN',
             455, 100, 10000, 45500, '2027-06-14T12:00:00Z'
           )`,
          [wsId, ownerScopeId, ownerId],
        );
      },
      { pool: appPool },
    );

    let fxSnapshotQueryCount = 0;
    const privAfter = await withScope(
      ownerCtx,
      async (tx) => {
        const querySpy = vi.spyOn(tx.client, "query");
        try {
          return await readOkiMovements(tx, privFxPortfolioId, 2027);
        } finally {
          fxSnapshotQueryCount = querySpy.mock.calls.filter(([q]) => {
            const sql =
              typeof q === "string"
                ? q
                : ((q as { text?: string })?.text ?? "");
            return sql.includes("FROM public.fx_snapshots");
          }).length;
          querySpy.mockRestore();
        }
      },
      { pool: appPool },
    );

    expect(privAfter.missing).toEqual([]);
    expect(privAfter.movements).toEqual([
      { day: "2027-06-15", deposit: 45_500n, withdrawal: 22_750n },
    ]);
    // Both CHF events share (ownerScopeId, 'CHF', '2027-06-15'), so DB lookup must run once
    expect(fxSnapshotQueryCount).toBe(1);
  });

  it("I2: readOkiMovements rejects frozen foreign pln_minor when fx_rate_day mismatches expectedNbpFixingDay(eventDay)", async () => {
    const staleFxPortfolioId = crypto.randomUUID();
    const staleFxOkiAccountId = crypto.randomUUID();

    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.portfolios (
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, currency, tax_wrapper, asset_class
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             'OKI Stale FX Day Check', 'PLN', 'oki', 'mixed'
           )`,
          [staleFxPortfolioId, wsId, ownerScopeId, ownerId],
        );
        await tx.client.query(
          `INSERT INTO public.oki_accounts (
             id, workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, taxpayer_user_id, taxpayer_confirmed,
             institution_name, account_form, opened_on, closed_on, fund_exception
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, $4::uuid, true,
             'Broker Stale FX', 'brokerage', '2027-07-01', '2027-07-31', false
           )`,
          [staleFxOkiAccountId, wsId, ownerScopeId, ownerId, staleFxPortfolioId],
        );
        // Tuesday 2027-07-06 EUR deposit with Friday 2027-07-02 fx_rate_day + stored pln_minor
        // (Monday 2027-07-05 is an NBP working day with NO fixing in DB!)
        await tx.client.query(
          `INSERT INTO public.oki_cash_events (
             workspace_id, scope_id, owner_user_id, visibility,
             oki_account_id, portfolio_id, event_kind, event_day,
             cash_kind, currency, amount_minor, pln_minor, fx_rate_day,
             confirmed, source
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid,
             'deposit', '2027-07-06', 'foreign_cash', 'EUR', 10000, 42000, '2027-07-02',
             true, 'stale_friday_fx_event'
           )`,
          [wsId, ownerScopeId, ownerId, staleFxOkiAccountId, staleFxPortfolioId],
        );
      },
      { pool: appPool },
    );

    const res = await withScope(
      ownerCtx,
      async (tx) => readOkiMovements(tx, staleFxPortfolioId, 2027),
      { pool: appPool },
    );
    expect(res.movements).toEqual([]);
    expect(res.missing).toEqual(["MISSING_OKI_MOVEMENT_FX:EUR/PLN:2027-07-06"]);
  });
});
