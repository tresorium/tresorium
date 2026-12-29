import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Day,
  enumerateCalendarDays,
  type Id,
  type Observation,
  type OkiAccount,
  type OkiDay,
  type OkiResult,
  type OkiRules,
  type OkiTotals,
  ValidationError,
} from "../../packages/core/src/index.js";
import {
  OKI_CPI_Q1_Q3_KIND,
  okiAverage,
  okiRules,
  okiTax,
  PL_OKI_RULES_CONFIG,
} from "../../packages/country-packs/pl/oki.js";
import rawOkiRulesJson from "../../packages/country-packs/pl/okiRules.json" with { type: "json" };

interface MfExampleFixture {
  readonly id: string;
  readonly label: string;
  readonly savingsPln: string;
  readonly investmentPln: string;
  readonly nonExemptPln: string;
  readonly usedSavingsPln: string;
  readonly usedInvestmentPln: string;
  readonly basePln: string;
  readonly taxPln: string;
  readonly economicLossPurchaseCostPln?: string;
}

interface RateFormulaCaseFixture {
  readonly label: string;
  readonly refBps: string;
  readonly expectedRateBps: string;
}

interface OkiMfFixture {
  readonly year: number;
  readonly taxpayerAId: Id;
  readonly taxpayerBId: Id;
  readonly taxpayerCId: Id;
  readonly portfolioId: Id;
  readonly rules2027: {
    readonly year: number;
    readonly savingsMinor: string;
    readonly totalMinor: string;
    readonly rateBps: string;
  };
  readonly mfExamplesPln: readonly MfExampleFixture[];
  readonly rateFormulaCases: readonly RateFormulaCaseFixture[];
}

const fixturePath = path.resolve(
  import.meta.dirname,
  "../fixtures/m3v2/oki-mf.json",
);
const FIXTURE = JSON.parse(
  fs.readFileSync(fixturePath, "utf8"),
) as OkiMfFixture;

function minorRatio(minor: bigint): { n: bigint; d: bigint } {
  return { n: minor, d: 1n };
}

function makeTotals(s: bigint, i: bigint, n: bigint): OkiTotals {
  return {
    savings: minorRatio(s),
    investment: minorRatio(i),
    non_exempt: minorRatio(n),
  };
}

function makeNbpRefObs(
  effectiveFrom: Day,
  valueBps: bigint,
  options: { publishedAt?: Day; revision?: number; source?: string } = {},
): Observation {
  return {
    kind: "nbp_ref_rate",
    period: effectiveFrom,
    publishedAt: options.publishedAt ?? effectiveFrom,
    effectiveFrom,
    value: { n: valueBps, d: 10_000n },
    valueBps,
    source: options.source ?? "nbp:ref",
    revision: options.revision ?? 1,
  };
}

function makeGusQ1Q3CpiObs(
  year: number,
  yoyBps: bigint,
  options: {
    period?: string;
    publishedAt?: Day;
    effectiveFrom?: Day;
    revision?: number;
    source?: string;
    value?: { n: bigint; d: bigint };
  } = {},
): Observation {
  return {
    kind: OKI_CPI_Q1_Q3_KIND,
    period: options.period ?? `${year}-Q1-Q3`,
    publishedAt: options.publishedAt ?? (`${year}-10-15` as Day),
    effectiveFrom: options.effectiveFrom ?? (`${year}-09-30` as Day),
    value: options.value ?? { n: yoyBps, d: 10_000n },
    valueBps: yoyBps,
    source: options.source ?? "gus:cpi_q1_q3",
    revision: options.revision ?? 1,
  };
}

describe("M3v2-15 · OKI annual rules, rate formula, 2030+ indexation, and MF golden examples", () => {
  it("loads versioned 2027 statutory rules from okiRules.json and returns null for pre-2027 years", () => {
    expect(rawOkiRulesJson.country).toBe("PL");
    expect(rawOkiRulesJson.currency).toBe("PLN");
    expect(PL_OKI_RULES_CONFIG.effectiveFromYear).toBe(2027);
    expect(PL_OKI_RULES_CONFIG.indexationStartYear).toBe(2030);

    // Pre-2027 years have no active statutory OKI regime -> null
    expect(okiRules(2026, [])).toBeNull();
    expect(okiRules(2025, [makeNbpRefObs("2024-10-31", 575n)])).toBeNull();

    // 2027 statutory rules work offline without macro observations (art. 25, 26, 43)
    const rules2027 = okiRules(2027, []);
    expect(rules2027).not.toBeNull();
    expect(rules2027).toMatchObject({
      year: 2027,
      savings: BigInt(FIXTURE.rules2027.savingsMinor),
      total: BigInt(FIXTURE.rules2027.totalMinor),
      rateBps: BigInt(FIXTURE.rules2027.rateBps),
    });
    expect(rules2027!.version.length).toBeGreaterThan(0);
    expect(rules2027!.source).toContain("1098");
  });

  it("matches all 6 Ministry of Finance golden examples for 2027 (minor units = full PLN * 100n)", () => {
    const rules2027 = okiRules(2027, []);
    expect(rules2027).not.toBeNull();

    // Verify fixture matches the exact 6 golden tuples from the brief
    const expectedTuples: ReadonlyArray<
      readonly [bigint, bigint, bigint, bigint, bigint]
    > = [
      [25_000n, 75_000n, 0n, 0n, 0n],
      [26_000n, 0n, 0n, 1_000n, 9n],
      [25_000n, 77_000n, 0n, 2_000n, 17n],
      [25_750n, 80_250n, 0n, 6_000n, 51n],
      [30_000n, 80_000n, 20_000n, 30_000n, 255n],
      [0n, 110_000n, 0n, 10_000n, 85n],
    ];
    expect(FIXTURE.mfExamplesPln).toHaveLength(expectedTuples.length);

    FIXTURE.mfExamplesPln.forEach((example, idx) => {
      const [expS, expI, expN, expBase, expTax] = expectedTuples[idx]!;
      expect(BigInt(example.savingsPln)).toBe(expS);
      expect(BigInt(example.investmentPln)).toBe(expI);
      expect(BigInt(example.nonExemptPln)).toBe(expN);
      expect(BigInt(example.basePln)).toBe(expBase);
      expect(BigInt(example.taxPln)).toBe(expTax);

      const res: OkiResult = okiTax(
        FIXTURE.taxpayerAId,
        [
          {
            taxpayerId: FIXTURE.taxpayerAId,
            means: makeTotals(expS * 100n, expI * 100n, expN * 100n),
          },
        ],
        rules2027!,
      );

      expect(res, example.label).toEqual({
        usedSavings: BigInt(example.usedSavingsPln) * 100n,
        usedInvestment: BigInt(example.usedInvestmentPln) * 100n,
        base: expBase * 100n,
        tax: expTax * 100n,
      });
    });
  });

  it("pools multiple OKI accounts of the same taxpayer while strictly isolating spouses", () => {
    const rules2027 = okiRules(2027, [])!;

    // Two savings accounts of 13,000 PLN (1,300,000n) each on the SAME taxpayer -> pooled 26,000 PLN -> base 1,000 PLN -> tax 9 PLN (900n)
    const sameTaxpayerRows = [
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_300_000n, 0n, 0n),
      },
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_300_000n, 0n, 0n),
      },
    ];
    expect(okiTax(FIXTURE.taxpayerAId, sameTaxpayerRows, rules2027)).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 0n,
      base: 100_000n,
      tax: 900n,
    });

    // Same two 13,000 PLN accounts split across spouses A and B -> each pays 0n tax!
    const splitSpousesRows = [
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_300_000n, 0n, 0n),
      },
      {
        taxpayerId: FIXTURE.taxpayerBId,
        means: makeTotals(1_300_000n, 0n, 0n),
      },
    ];
    expect(okiTax(FIXTURE.taxpayerAId, splitSpousesRows, rules2027)).toEqual({
      usedSavings: 1_300_000n,
      usedInvestment: 0n,
      base: 0n,
      tax: 0n,
    });
    expect(okiTax(FIXTURE.taxpayerBId, splitSpousesRows, rules2027)).toEqual({
      usedSavings: 1_300_000n,
      usedInvestment: 0n,
      base: 0n,
      tax: 0n,
    });

    // Taxpayer with no matching accounts gets clean zeros even when other taxpayers hold large balances
    expect(okiTax(FIXTURE.taxpayerCId, splitSpousesRows, rules2027)).toEqual({
      usedSavings: 0n,
      usedInvestment: 0n,
      base: 0n,
      tax: 0n,
    });

    // Multi-account pooling across all 3 buckets + another taxpayer's huge account ignored
    const mixedHouseholdRows = [
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_500_000n, 4_000_000n, 0n),
      },
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_500_000n, 4_500_000n, 0n),
      },
      {
        taxpayerId: FIXTURE.taxpayerBId,
        means: makeTotals(5_000_000n, 20_000_000n, 5_000_000n),
      },
    ];
    // Taxpayer A: S=30,000 (ZS=25,000, ex=5,000), I=85,000 (ZI=75,000, ex=10,000) -> base=15,000 PLN, tax=15,000*0.85%=127.50 -> 128 PLN
    expect(okiTax(FIXTURE.taxpayerAId, mixedHouseholdRows, rules2027)).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 7_500_000n,
      base: 1_500_000n,
      tax: 12_800n,
    });

    // Unused savings headroom (15k) transfers to investment up to 100k total (S=10k, I=95k -> ZI=90k, base=5k, tax=43 PLN)
    expect(
      okiTax(
        FIXTURE.taxpayerAId,
        [{ taxpayerId: FIXTURE.taxpayerAId, means: makeTotals(1_000_000n, 9_500_000n, 0n) }],
        rules2027,
      ),
    ).toEqual({
      usedSavings: 1_000_000n,
      usedInvestment: 9_000_000n,
      base: 500_000n,
      tax: 4_300n,
    });

    // Excess savings above 25k is taxed even when total portfolio is below 100k (S=30k, I=50k -> total 80k, base=5k, tax=43 PLN)
    expect(
      okiTax(
        FIXTURE.taxpayerAId,
        [{ taxpayerId: FIXTURE.taxpayerAId, means: makeTotals(3_000_000n, 5_000_000n, 0n) }],
        rules2027,
      ),
    ).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 5_000_000n,
      base: 500_000n,
      tax: 4_300n,
    });

    // Non-exempt assets receive ZERO exemption even when savings and investment are both 0
    expect(
      okiTax(
        FIXTURE.taxpayerAId,
        [{ taxpayerId: FIXTURE.taxpayerAId, means: makeTotals(0n, 0n, 500_000n) }],
        rules2027,
      ),
    ).toEqual({
      usedSavings: 0n,
      usedInvestment: 0n,
      base: 500_000n,
      tax: 4_300n,
    });
  });

  it("aggregates exact fractional Ratios before taxpayer-level rounding (no premature per-account rounding) and enforces half-up + limit invariants", () => {
    const rules2027 = okiRules(2027, [])!;

    // 1. Two accounts each with 12,500.40 PLN savings -> pooled 25,000.80 PLN -> excess 0.80 PLN rounds up to 1 PLN (100n).
    // Prematurely rounding each account to full PLN (12,500 + 12,500 = 25,000) would wrongly give 0n!
    const fractionalPair = [
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_250_040n, 0n, 0n),
      },
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: makeTotals(1_250_040n, 0n, 0n),
      },
    ];
    expect(okiTax(FIXTURE.taxpayerAId, fractionalPair, rules2027)).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 0n,
      base: 100n,
      tax: 0n,
    });

    // 2. Non-terminating 365-day exact Ratios from okiAverage:
    // Each account = 456,260,000 / 365 groszy (~12,500.27397... PLN).
    // Pooled = 912,520,000 / 365 = 2,500,000 + 20,000 / 365 groszy (~25,000.547945... PLN).
    // Excess = 54.7945... groszy >= 50 gr -> base rounds half-up to 1 PLN (100n).
    const ratio365Pair = [
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: {
          savings: { n: 456_260_000n, d: 365n },
          investment: { n: 0n, d: 1n },
          non_exempt: { n: 0n, d: 1n },
        },
      },
      {
        taxpayerId: FIXTURE.taxpayerAId,
        means: {
          savings: { n: 456_260_000n, d: 365n },
          investment: { n: 0n, d: 1n },
          non_exempt: { n: 0n, d: 1n },
        },
      },
    ];
    expect(okiTax(FIXTURE.taxpayerAId, ratio365Pair, rules2027).base).toBe(100n);

    // 3. Exact 0.50 PLN half-up boundary vs strictly below 0.50 PLN (18,249 / 365 = 49.99726... gr)
    const exactHalfPln = okiTax(
      FIXTURE.taxpayerAId,
      [
        {
          taxpayerId: FIXTURE.taxpayerAId,
          means: {
            savings: { n: 2_500_000n * 365n + 18_250n, d: 365n },
            investment: { n: 0n, d: 1n },
            non_exempt: { n: 0n, d: 1n },
          },
        },
      ],
      rules2027,
    );
    expect(exactHalfPln.base).toBe(100n);

    const justBelowHalfPln = okiTax(
      FIXTURE.taxpayerAId,
      [
        {
          taxpayerId: FIXTURE.taxpayerAId,
          means: {
            savings: { n: 2_500_000n * 365n + 18_249n, d: 365n },
            investment: { n: 0n, d: 1n },
            non_exempt: { n: 0n, d: 1n },
          },
        },
      ],
      rules2027,
    );
    expect(justBelowHalfPln.base).toBe(0n);

    // 4. Tax is computed from rounded full-PLN base (Ordynacja podatkowa art. 63 § 1):
    // 58.60 PLN base -> rounds to 59 PLN -> 59 * 0.85% = 0.5015 PLN -> rounds to 1 PLN (100n).
    // 58.40 PLN base -> rounds to 58 PLN -> 58 * 0.85% = 0.493 PLN -> rounds to 0 PLN (0n).
    expect(
      okiTax(
        FIXTURE.taxpayerAId,
        [
          {
            taxpayerId: FIXTURE.taxpayerAId,
            means: makeTotals(2_505_860n, 0n, 0n),
          },
        ],
        rules2027,
      ),
    ).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 0n,
      base: 5_900n,
      tax: 100n,
    });
    expect(
      okiTax(
        FIXTURE.taxpayerAId,
        [
          {
            taxpayerId: FIXTURE.taxpayerAId,
            means: makeTotals(2_505_840n, 0n, 0n),
          },
        ],
        rules2027,
      ),
    ).toEqual({
      usedSavings: 2_500_000n,
      usedInvestment: 0n,
      base: 5_800n,
      tax: 0n,
    });

    // 5. Half-grosz boundary: usedSavings + usedInvestment NEVER exceeds rules.total,
    // while exact base is computed from unrounded ZS and ZI.
    const halfGroszBoundary = okiTax(
      FIXTURE.taxpayerAId,
      [
        {
          taxpayerId: FIXTURE.taxpayerAId,
          means: {
            savings: { n: 54_795n, d: 2n }, // 27,397.5 groszy
            investment: { n: 10_000_000n, d: 1n }, // 100,000 PLN
            non_exempt: { n: 0n, d: 1n },
          },
        },
      ],
      rules2027,
    );
    expect(halfGroszBoundary.usedSavings).toBe(27_398n);
    expect(halfGroszBoundary.usedInvestment).toBe(9_972_602n);
    expect(
      halfGroszBoundary.usedSavings + halfGroszBoundary.usedInvestment,
    ).toBe(rules2027.total);
    // Exact base = 27,397.5 gr = 273.975 PLN -> rounds to 274 PLN (27,400n); 274 * 0.85% = 2.329 PLN -> 2 PLN (200n)
    expect(halfGroszBoundary.base).toBe(27_400n);
    expect(halfGroszBoundary.tax).toBe(200n);
  });

  it("charges OKI asset-value tax even when an account suffers an economic loss (§4.6 regression via okiAverage)", () => {
    const lossExample = FIXTURE.mfExamplesPln[5]!;
    const purchaseCostMinor = BigInt(lossExample.economicLossPurchaseCostPln!) * 100n; // 150,000 PLN
    const averageValueMinor = BigInt(lossExample.investmentPln) * 100n; // 110,000 PLN (40,000 PLN loss)
    expect(averageValueMinor).toBeLessThan(purchaseCostMinor);

    const account: OkiAccount = {
      portfolioId: FIXTURE.portfolioId,
      taxpayerId: FIXTURE.taxpayerAId,
      opened: "2027-01-01",
      closed: null,
      fundException: false,
    };
    const days: OkiDay[] = enumerateCalendarDays("2027-01-01", "2027-12-31").map(
      (day) => ({
        portfolioId: FIXTURE.portfolioId,
        day,
        group: "investment",
        minor: averageValueMinor,
        sourceDay: day,
        missing: [],
      }),
    );

    const avgReport = okiAverage(account, 2027, days, []);
    expect(avgReport.complete).toBe(true);
    expect(avgReport.value).not.toBeNull();
    expect(avgReport.value!.annual.investment).toEqual({
      n: averageValueMinor,
      d: 1n,
    });

    const rules2027 = okiRules(2027, [])!;
    const taxRes = okiTax(
      FIXTURE.taxpayerAId,
      [{ taxpayerId: FIXTURE.taxpayerAId, means: avgReport.value!.annual }],
      rules2027,
    );
    expect(taxRes).toEqual({
      usedSavings: 0n,
      usedInvestment: 10_000_000n,
      base: 1_000_000n,
      tax: 8_500n,
    });
  });

  it("computes 2028/2029 rate from Oct 31 NBP reference rate (19% floor to 0.01%, min 0.10%), honors anti-lookahead, and returns null when missing", () => {
    for (const tc of FIXTURE.rateFormulaCases) {
      const refBps = BigInt(tc.refBps);
      const rules2028 = okiRules(2028, [makeNbpRefObs("2027-10-31", refBps)]);
      expect(rules2028, tc.label).not.toBeNull();
      expect(rules2028!.year, tc.label).toBe(2028);
      expect(rules2028!.savings, tc.label).toBe(2_500_000n);
      expect(rules2028!.total, tc.label).toBe(10_000_000n);
      expect(rules2028!.rateBps, tc.label).toBe(BigInt(tc.expectedRateBps));
    }

    // Anti-lookahead on Oct 31 cutoff: a Nov 1 rate decision is NOT used for 2028
    const rulesWithNovCut = okiRules(2028, [
      makeNbpRefObs("2027-10-08", 450n, { publishedAt: "2027-10-07" }),
      makeNbpRefObs("2027-11-01", 25n, { publishedAt: "2027-10-31" }), // effective after Oct 31
      makeNbpRefObs("2027-10-20", 100n, { publishedAt: "2027-11-01" }), // published after Oct 31
    ]);
    expect(rulesWithNovCut).not.toBeNull();
    expect(rulesWithNovCut!.rateBps).toBe(85n);

    // 2029 uses Oct 31, 2028 NBP rate and still statutory 25k/100k limits
    const rules2029 = okiRules(2029, [
      makeNbpRefObs("2028-09-05", 350n, { publishedAt: "2028-09-04" }),
    ]);
    expect(rules2029).not.toBeNull();
    expect(rules2029!.savings).toBe(2_500_000n);
    expect(rules2029!.total).toBe(10_000_000n);
    // floor(350 * 19 / 100) = floor(66.5) = 66 bp
    expect(rules2029!.rateBps).toBe(66n);

    // Missing NBP reference rate as of Oct 31 -> null (NEVER silently copies 2027 rate!)
    expect(okiRules(2028, [])).toBeNull();
    expect(okiRules(2028, [makeNbpRefObs("2027-11-01", 450n)])).toBeNull();
    expect(
      okiRules(2028, [
        {
          kind: "nbp_ref_rate",
          period: "2027-10-31",
          publishedAt: "",
          effectiveFrom: "2027-10-31",
          value: { n: 450n, d: 10_000n },
          valueBps: 450n,
          source: "nbp:ref",
          revision: 1,
        },
      ]),
    ).toBeNull();
  });

  it("gives precedence to official Minister of Finance obwieszczenie over macro formulas", () => {
    // 2028 obwieszczenie overrides NBP formula even if macro has a different rate or is empty
    const announced2028 = okiRules(
      2028,
      [makeNbpRefObs("2027-10-31", 450n)], // formula would give 85 bp
      {
        announcements: [
          {
            year: 2028,
            kind: "obwieszczenie",
            savingsMinor: null,
            totalMinor: null,
            rateBps: 80n,
            version: "2028.1-mp",
            source: "Obwieszczenie MF (M.P. 2027 poz. 999)",
          },
        ],
      },
    );
    expect(announced2028).toEqual({
      year: 2028,
      savings: 2_500_000n,
      total: 10_000_000n,
      rateBps: 80n,
      version: "2028.1-mp",
      source: "Obwieszczenie MF (M.P. 2027 poz. 999)",
    });

    // Obwieszczenie works with empty macro when all required fields are published
    const announced2028NoMacro = okiRules(2028, [], {
      announcements: [
        {
          year: 2028,
          kind: "obwieszczenie",
          savingsMinor: null,
          totalMinor: null,
          rateBps: 80n,
          version: "2028.1-mp",
          source: "Obwieszczenie MF (M.P. 2027 poz. 999)",
        },
      ],
    });
    expect(announced2028NoMacro!.rateBps).toBe(80n);
  });

  it("indexes limits from 2030 via GUS Q1-Q3 YoY CPI floored to full 100 PLN, chains years, holds on deflation, honors obwieszczenie, and returns null on missing data", () => {
    const macro2030: Observation[] = [
      makeNbpRefObs("2029-10-31", 400n), // 400 * 19 / 100 = 76 bp
      makeGusQ1Q3CpiObs(2029, 350n), // +3.5% -> 25,875 -> floor 100 = 25,800; 103,500 -> 103,500
    ];

    const rules2030 = okiRules(2030, macro2030);
    expect(rules2030).not.toBeNull();
    expect(rules2030!.year).toBe(2030);
    expect(rules2030!.savings).toBe(2_580_000n);
    expect(rules2030!.total).toBe(10_350_000n);
    expect(rules2030!.rateBps).toBe(76n);

    // Chained 2031: 2030 Q1-Q3 CPI = +2.9% -> 25,800 * 1.029 = 26,548.20 -> 26,500 PLN; 103,500 * 1.029 = 106,501.50 -> 106,500 PLN
    const macro2031: Observation[] = [
      ...macro2030,
      makeNbpRefObs("2030-10-31", 325n), // floor(325 * 19 / 100) = floor(61.75) = 61 bp
      makeGusQ1Q3CpiObs(2030, 290n),
    ];
    const rules2031 = okiRules(2031, macro2031);
    expect(rules2031).not.toBeNull();
    expect(rules2031!.savings).toBe(2_650_000n);
    expect(rules2031!.total).toBe(10_650_000n);
    expect(rules2031!.rateBps).toBe(61n);

    // Latest CPI revision wins deterministically
    const macroWithRevision: Observation[] = [
      makeNbpRefObs("2029-10-31", 400n),
      makeGusQ1Q3CpiObs(2029, 300n, { publishedAt: "2029-10-15", revision: 1 }),
      makeGusQ1Q3CpiObs(2029, 440n, { publishedAt: "2029-10-20", revision: 2 }),
    ];
    const revised2030 = okiRules(2030, macroWithRevision);
    expect(revised2030).not.toBeNull();
    // 25,000 * 1.044 = 26,100; 100,000 * 1.044 = 104,400
    expect(revised2030!.savings).toBe(2_610_000n);
    expect(revised2030!.total).toBe(10_440_000n);

    // Confirmed deflation (-1.5%) does NOT reduce limits (art. 26 ust. 5 podwyższenie)
    const deflation2030 = okiRules(2030, [
      makeNbpRefObs("2029-10-31", 400n),
      makeGusQ1Q3CpiObs(2029, -150n),
    ]);
    expect(deflation2030).not.toBeNull();
    expect(deflation2030!.savings).toBe(2_500_000n);
    expect(deflation2030!.total).toBe(10_000_000n);

    // Missing Q1-Q3 CPI for 2029 -> null (NEVER copies 2029 limits!)
    expect(okiRules(2030, [makeNbpRefObs("2029-10-31", 400n)])).toBeNull();

    // Monthly cpi_yoy observations alone must NEVER be averaged as a fake Q1-Q3 index -> null
    const monthlyOnly: Observation[] = [
      makeNbpRefObs("2029-10-31", 400n),
      ...Array.from({ length: 9 }, (_, i) => ({
        kind: "cpi_yoy" as const,
        period: `2029-${String(i + 1).padStart(2, "0")}`,
        publishedAt: `2029-${String(i + 2).padStart(2, "0")}-15` as Day,
        effectiveFrom: `2029-${String(i + 1).padStart(2, "0")}-01` as Day,
        value: { n: 350n, d: 10_000n },
        valueBps: 350n,
        source: "gus:cpi",
        revision: 1,
      })),
    ];
    expect(okiRules(2030, monthlyOnly)).toBeNull();

    // Missing intermediate year 2029 CPI breaks 2031 chain -> null (never skips a year!)
    expect(
      okiRules(2031, [
        makeNbpRefObs("2030-10-31", 325n),
        makeGusQ1Q3CpiObs(2030, 290n),
      ]),
    ).toBeNull();

    // Official 2030 obwieszczenie overrides 2029 CPI AND becomes the authoritative base for 2031
    const announcements2030 = [
      {
        year: 2030,
        kind: "obwieszczenie" as const,
        savingsMinor: 2_600_000n,
        totalMinor: 10_400_000n,
        rateBps: 75n,
        version: "2030.1-mp",
        source: "Obwieszczenie MF (M.P. 2029 poz. 1111)",
      },
    ];
    const announced2030 = okiRules(2030, [], {
      announcements: announcements2030,
    });
    expect(announced2030).toEqual({
      year: 2030,
      savings: 2_600_000n,
      total: 10_400_000n,
      rateBps: 75n,
      version: "2030.1-mp",
      source: "Obwieszczenie MF (M.P. 2029 poz. 1111)",
    });

    // 2031 chains cleanly off 2030 obwieszczenie limits (26,000 / 104,000) without needing 2029 CPI!
    // 26,000 * 1.02 = 26,520 -> floor 100 = 26,500; 104,000 * 1.02 = 106,080 -> floor 100 = 106,000
    const chainedFromAnnouncement2031 = okiRules(
      2031,
      [
        makeNbpRefObs("2030-10-31", 300n), // 300 * 19 / 100 = 57 bp
        makeGusQ1Q3CpiObs(2030, 200n), // +2.0%
      ],
      { announcements: announcements2030 },
    );
    expect(chainedFromAnnouncement2031).not.toBeNull();
    expect(chainedFromAnnouncement2031!.savings).toBe(2_650_000n);
    expect(chainedFromAnnouncement2031!.total).toBe(10_600_000n);
    expect(chainedFromAnnouncement2031!.rateBps).toBe(57n);

    // Separate partial obwieszczenia for the same year (one for rate, one for limits) merge cleanly
    const mergedPartial2030 = okiRules(2030, [], {
      announcements: [
        {
          year: 2030,
          kind: "obwieszczenie",
          savingsMinor: null,
          totalMinor: null,
          rateBps: 72n,
          version: "2030.1-rate",
          source: "Obwieszczenie MF (stawka 2030)",
        },
        {
          year: 2030,
          kind: "obwieszczenie",
          savingsMinor: 2_600_000n,
          totalMinor: 10_400_000n,
          rateBps: null,
          version: "2030.1-limits",
          source: "Obwieszczenie MF (limity 2030)",
        },
      ],
    });
    expect(mergedPartial2030).toEqual({
      year: 2030,
      savings: 2_600_000n,
      total: 10_400_000n,
      rateBps: 72n,
      version: "2030.1-rate+2030.1-limits",
      source: "Obwieszczenie MF (stawka 2030); Obwieszczenie MF (limity 2030)",
    });

    // Partial obwieszczenie (only limits) + NBP macro for rate; missing NBP macro still returns null
    const limitsOnlyAnn = [
      {
        year: 2030,
        kind: "obwieszczenie" as const,
        savingsMinor: 2_600_000n,
        totalMinor: 10_400_000n,
        rateBps: null,
        version: "2030.1-limits",
        source: "Obwieszczenie MF (limity 2030)",
      },
    ];
    expect(okiRules(2030, [], { announcements: limitsOnlyAnn })).toBeNull();
    const hybrid2030 = okiRules(2030, [makeNbpRefObs("2029-10-31", 400n)], {
      announcements: limitsOnlyAnn,
    });
    expect(hybrid2030).not.toBeNull();
    expect(hybrid2030!.savings).toBe(2_600_000n);
    expect(hybrid2030!.total).toBe(10_400_000n);
    expect(hybrid2030!.rateBps).toBe(76n);

    // High-precision rational CPI (103.999%) floors down to full 100 PLN without float rounding drift
    const highPrecisionCpi2030 = okiRules(2030, [
      makeNbpRefObs("2029-10-31", 400n),
      makeGusQ1Q3CpiObs(2029, 400n, { value: { n: 3_999n, d: 100_000n } }),
    ]);
    expect(highPrecisionCpi2030).not.toBeNull();
    // 25,000 * 1.03999 = 25,999.75 -> floor 100 = 25,900; 100,000 * 1.03999 = 103,999 -> floor 100 = 103,900
    expect(highPrecisionCpi2030!.savings).toBe(2_590_000n);
    expect(highPrecisionCpi2030!.total).toBe(10_390_000n);
  });

  it("validates inputs strictly (non-negative means, valid rules, valid year) and preserves exact exported contract signatures", () => {
    const checkOkiRulesSig: (
      year: number,
      macro: Observation[],
    ) => OkiRules | null = okiRules;
    const checkOkiTaxSig: (
      taxpayerId: Id,
      rows: { taxpayerId: Id; means: OkiTotals }[],
      rules: OkiRules,
    ) => OkiResult = okiTax;
    expect(typeof checkOkiRulesSig).toBe("function");
    expect(typeof checkOkiTaxSig).toBe("function");

    const rules2027 = checkOkiRulesSig(2027, [])!;

    expect(() => okiRules(2027.5, [])).toThrow(ValidationError);
    expect(() =>
      okiRules(2028, [], {
        announcements: [
          {
            year: 2028,
            kind: "obwieszczenie",
            savingsMinor: 2_500_000n,
            totalMinor: null,
            rateBps: 85n,
            version: "2028.1",
            source: "broken",
          },
        ],
      }),
    ).toThrow(ValidationError);
    expect(() =>
      okiTax(
        "",
        [],
        rules2027,
      ),
    ).toThrow(ValidationError);
    expect(() =>
      okiTax(
        FIXTURE.taxpayerAId,
        [
          {
            taxpayerId: FIXTURE.taxpayerAId,
            means: {
              savings: { n: -1n, d: 1n },
              investment: { n: 0n, d: 1n },
              non_exempt: { n: 0n, d: 1n },
            },
          },
        ],
        rules2027,
      ),
    ).toThrow(ValidationError);

    const brokenRules: OkiRules = {
      ...rules2027,
      savings: 11_000_000n,
      total: 10_000_000n,
    };
    expect(() => okiTax(FIXTURE.taxpayerAId, [], brokenRules)).toThrow(
      ValidationError,
    );
  });

  it("enforces asOf publication cutoffs for GUS Q1-Q3 CPI and Oct 31 NBP reference rate (I8)", () => {
    // 1. 2028 NBP Oct 31 cutoff: ref rate effective 2027-10-01 is NOT finalized until Oct 31, 2027!
    const obs2028: Observation[] = [
      makeNbpRefObs("2027-10-01", 450n, { publishedAt: "2027-10-01" }),
    ];
    expect(okiRules(2028, obs2028, { asOf: "2027-10-20" })).toBeNull();
    const rules2028 = okiRules(2028, obs2028, { asOf: "2027-10-31" });
    expect(rules2028).not.toBeNull();
    expect(rules2028!.year).toBe(2028);
    expect(rules2028!.savings).toBe(2_500_000n);
    expect(rules2028!.total).toBe(10_000_000n);
    // floor(450 * 19 / 100) = 85 bps
    expect(rules2028!.rateBps).toBe(85n);

    // 2. 2030 CPI publication cutoff + Oct 31 NBP cutoff:
    //    GUS Q1-Q3 CPI published on 2029-11-05 must NOT leak at asOf=2029-11-01!
    const obs2030: Observation[] = [
      makeGusQ1Q3CpiObs(2029, 400n, { publishedAt: "2029-11-05" }),
      makeNbpRefObs("2029-10-01", 450n, { publishedAt: "2029-10-01" }),
    ];
    expect(okiRules(2030, obs2030, { asOf: "2029-10-20" })).toBeNull(); // Before Oct 31 & before CPI pub
    expect(okiRules(2030, obs2030, { asOf: "2029-11-01" })).toBeNull(); // After Oct 31, BEFORE CPI pub (2029-11-05)!
    const rules2030 = okiRules(2030, obs2030, { asOf: "2029-11-05" });
    expect(rules2030).not.toBeNull();
    expect(rules2030!.year).toBe(2030);
    expect(rules2030!.savings).toBe(2_600_000n); // 25k * 1.04 = 26k PLN
    expect(rules2030!.total).toBe(10_400_000n); // 100k * 1.04 = 104k PLN
    expect(rules2030!.rateBps).toBe(85n);
  });
});
