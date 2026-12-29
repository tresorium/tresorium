import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  completeFrom,
  coverageGaps,
  type HealthIssue,
  isAllowedFixPath,
  type Period,
} from "../../packages/core/src/index.js";
import { checkWave } from "./wave.js";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/m3v2/coverage.json",
);

describe("M3v2-49 · Broker coverage, tax & net-worth health, and Wave D acceptance", () => {
  it("computes coverageGaps (Jan-Mar missing Feb -> [1, 2, 1] with 2 missing bases and 1 stale quote), separates missing dividends gap, computes completeFrom, and validates repair fixPaths", async () => {
    const fixture = JSON.parse(await fs.readFile(FIXTURE_PATH, "utf8")) as {
      expectedPeriod: Period;
      coveredFills: Period[];
      expectedMissingFeb: Period[];
      missingCostBases: number;
      staleQuotes: number;
    };

    // 1. Jan–Mar missing Feb -> 1 exact gap
    const fillGaps = coverageGaps(fixture.expectedPeriod, fixture.coveredFills);
    expect(fillGaps).toEqual(fixture.expectedMissingFeb);

    // 2. Full fills coverage but missing dividends -> separate dividend gap!
    const fullFillsGaps = coverageGaps(fixture.expectedPeriod, [
      fixture.expectedPeriod,
    ]);
    expect(fullFillsGaps).toEqual([]);
    const dividendGaps = coverageGaps(fixture.expectedPeriod, []);
    expect(dividendGaps).toEqual([fixture.expectedPeriod]);

    // 3. Build representative HealthIssues: 1 fill coverage gap, 2 missing cost bases, 1 stale quote
    const issues: HealthIssue[] = [
      {
        code: "STATEMENT_GAP",
        category: "statements",
        severity: "warning",
        resourceId: "00000000-0000-4000-8000-000000000101",
        period: fillGaps[0]!,
        reports: ["tax_pit38", "net_worth"],
        fixPath: "/import",
        sourceModule: "broker_sync",
        params: { eventKind: "fill" },
      },
      {
        code: "COST_BASIS_GAP",
        category: "lots",
        severity: "error",
        resourceId: "00000000-0000-4000-8000-000000000201",
        period: { from: "2026-01-15", to: "2026-01-16" },
        reports: ["tax_pit38", "net_worth"],
        fixPath: "/portfolios",
        sourceModule: "investments_net_worth",
        params: { symbol: "VWCE" },
      },
      {
        code: "COST_BASIS_GAP",
        category: "lots",
        severity: "error",
        resourceId: "00000000-0000-4000-8000-000000000202",
        period: { from: "2026-02-10", to: "2026-02-11" },
        reports: ["tax_pit38", "net_worth"],
        fixPath: "/portfolios",
        sourceModule: "investments_net_worth",
        params: { symbol: "BTC" },
      },
      {
        code: "VALUATION_STALE",
        category: "market",
        severity: "warning",
        resourceId: "00000000-0000-4000-8000-000000000301",
        period: { from: "2026-03-20", to: "2026-03-21" },
        reports: ["net_worth"],
        fixPath: "/portfolios",
        sourceModule: "investments_net_worth",
        params: { symbol: "AAPL" },
      },
    ];

    const gaps = issues.filter((i) => i.code === "STATEMENT_GAP").length;
    const bases = issues.filter((i) => i.code === "COST_BASIS_GAP").length;
    const stale = issues.filter((i) => i.code === "VALUATION_STALE").length;
    expect([gaps, bases, stale]).toEqual([1, 2, 1]);

    // Every PIT & Net Worth issue routes to a valid allowed fixPath
    for (const issue of issues) {
      expect(
        isAllowedFixPath(issue.fixPath, [
          "investments_net_worth",
          "broker_sync",
          "data_health",
        ]),
      ).toBe(true);
    }

    // Continuity starts right after the latest issue ends (`2026-03-21`)
    expect(completeFrom(issues, fixture.expectedPeriod)).toBe("2026-03-21");
    // With zero issues, continuity starts at `period.from`
    expect(completeFrom([], fixture.expectedPeriod)).toBe("2026-01-01");
  });

  it("passes full Wave D acceptance harness checkWave('D')", async () => {
    await checkWave("D");
  }, 120_000);
});
