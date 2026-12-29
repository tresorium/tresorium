import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  backfill,
  isValuationRunStaleInTx,
  publish,
  recalculateScopeWealthFromDay,
} from "../../apps/api/src/backfill.js";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { getOkiSummary } from "../../apps/api/src/oki.js";
import {
  buildOkiExchangeClosedDaysByMic,
  computeOkiDailyValuationForScope,
  readOkiDays,
  resolveActiveRunForPortfolio,
  stageOkiDays,
  verifyStagedOkiRunCompleteness,
} from "../../apps/api/src/okiDays.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  type Ctx,
  type Day,
  expectedNbpFixingDay,
  type Id,
  type OkiDay,
  polishNbpNonWorkingDays,
  reconstructDailyNetWorth,
  reconstructOkiDays,
  type Scope,
  supersedeTrade,
  voidTrade,
} from "../../packages/core/src/index.js";
import {
  plBondValuationEngine,
  evaluatePlBond,
} from "../../packages/country-packs/pl/bonds.js";
import {
  polishMarketClosedDays,
  valueLinearDiscountForOkiArt24,
  valuePlSavingsBondForOkiArt24,
} from "../../packages/country-packs/pl/oki.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function collectAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

describe("M3v2-13 · Review Focus #2: separate_closed_day_from_outage (pure art. 24 OKI engine)", () => {
  const portfolioA = "11111111-1111-4111-8111-111111111111" as Id;
  const portfolioB = "22222222-2222-4222-8222-222222222222" as Id;
  const okiAccountA = "33333333-3333-4333-8333-333333333331" as Id;
  const okiAccountB = "33333333-3333-4333-8333-333333333332" as Id;
  const taxpayerId = "44444444-4444-4444-8444-444444444444" as Id;
  const instPlnId = "55555555-5555-4555-8555-555555555551" as Id;
  const instUsdId = "55555555-5555-4555-8555-555555555552" as Id;
  const instFundId = "55555555-5555-4555-8555-555555555553" as Id;
  const instIssueId = "55555555-5555-4555-8555-555555555554" as Id;
  const instDiscountId = "55555555-5555-4555-8555-555555555555" as Id;
  const bondPosId = "66666666-6666-4666-8666-666666666661" as Id;

  const invEvidence = [
    {
      article: "art. 26 ust. 1 pkt 2",
      valid: { from: "2027-01-01" as Day, to: "2028-01-01" as Day },
      source: "issuer_kid",
      confirmed: true,
      group: "investment" as const,
    },
  ];

  const savEvidence = [
    {
      article: "art. 26 ust. 1 pkt 1",
      valid: { from: "2027-01-01" as Day, to: "2028-01-01" as Day },
      source: "mf_letter",
      confirmed: true,
      group: "savings" as const,
    },
  ];

  it("carries Friday 10000n onto closed Saturday with sourceDay=Friday, returns null + outage code on open Monday without quote, and never backfills backwards before first price", () => {
    // 2027-06-03 = Thu (before first quote), 2027-06-04 = Fri (100.00 PLN = 10000n),
    // 2027-06-05 = Sat (closed), 2027-06-06 = Sun (closed), 2027-06-07 = Mon (OPEN session, missing quote!)
    const result = reconstructOkiDays({
      from: "2027-06-03",
      to: "2027-06-07",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-06-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      instruments: [
        {
          id: instPlnId,
          symbol: "PKO",
          mic: "XWAR",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777771",
          portfolioId: portfolioA,
          instrumentId: instPlnId,
          kind: "buy",
          occurredAt: "2027-06-03T10:00:00.000Z",
          occurredDay: "2027-06-03",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instPlnId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
      ],
      quotes: [
        {
          instrument: "equity:XWAR:PKO",
          currency: "PLN",
          effectiveDay: "2027-06-04",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
      ],
      closedDaysByMic: new Map([["XWAR", polishMarketClosedDays(2027)]]),
    });

    const getRow = (day: Day, group: OkiDay["group"]) =>
      result.days.find(
        (r) => r.portfolioId === portfolioA && r.day === day && r.group === group,
      );

    // Missing first price on Thu 2027-06-03 -> strictly null, NEVER backfilled backwards from Friday!
    const thursday = getRow("2027-06-03", "investment");
    expect(thursday).toBeDefined();
    expect(thursday!.minor).toBeNull();
    expect(thursday!.sourceDay).toBeNull();
    expect(thursday!.missing.some((m) => m.includes("MISSING_FIRST_QUOTE"))).toBe(true);
    // Incomplete day -> empty statutory groups MUST NOT emit bogus confirmed 0n rows!
    expect(getRow("2027-06-03", "savings")).toBeUndefined();
    expect(getRow("2027-06-03", "non_exempt")).toBeUndefined();

    // Friday 2027-06-04 -> exact 10000n, sourceDay = Friday, complete -> zero rows for empty groups preserved!
    const friday = getRow("2027-06-04", "investment");
    expect(friday).toEqual({
      portfolioId: portfolioA,
      day: "2027-06-04",
      group: "investment",
      minor: 10000n,
      sourceDay: "2027-06-04",
      missing: [],
    });
    expect(getRow("2027-06-04", "savings")).toEqual({
      portfolioId: portfolioA,
      day: "2027-06-04",
      group: "savings",
      minor: 0n,
      sourceDay: "2027-06-04",
      missing: [],
    });
    expect(getRow("2027-06-04", "non_exempt")).toEqual({
      portfolioId: portfolioA,
      day: "2027-06-04",
      group: "non_exempt",
      minor: 0n,
      sourceDay: "2027-06-04",
      missing: [],
    });

    // Closed Saturday 2027-06-05 -> carries Friday 10000n with sourceDay = Friday, zero outages
    const saturday = getRow("2027-06-05", "investment");
    expect(saturday).toEqual({
      portfolioId: portfolioA,
      day: "2027-06-05",
      group: "investment",
      minor: 10000n,
      sourceDay: "2027-06-04",
      missing: [],
    });

    // Open Monday 2027-06-07 without quote -> outage! NEVER silently carry Friday's price!
    const monday = getRow("2027-06-07", "investment");
    expect(monday).toBeDefined();
    expect(monday!.minor).toBeNull();
    expect(monday!.sourceDay).toBeNull();
    expect(monday!.missing.length).toBeGreaterThan(0);
    expect(monday!.missing.some((m) => m.includes("MISSING_MARKET_QUOTE"))).toBe(true);
    // Outage day -> empty statutory groups MUST NOT emit bogus confirmed 0n rows!
    expect(getRow("2027-06-07", "savings")).toBeUndefined();
    expect(getRow("2027-06-07", "non_exempt")).toBeUndefined();
  });

  it("carries Friday price across a Polish market holiday (calendar closed), counts transfer D/D+1 once, and counts post-sale receivable once without double-counting disposed security", () => {
    // Polish Constitution Day 2027-05-03 is a Monday GPW holiday!
    expect(polishMarketClosedDays(2027).has("2027-05-03")).toBe(true);

    // 1. Transfer D (2027-06-10) -> D+1 (2027-06-11) between Institution A and Institution B
    const transferRes = reconstructOkiDays({
      from: "2027-06-09",
      to: "2027-06-12",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: "2027-06-10",
          fundException: false,
          settlementAccountId: null,
        },
        {
          okiAccountId: okiAccountB,
          portfolioId: portfolioB,
          taxpayerId,
          opened: "2027-06-10",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: savEvidence,
        },
        {
          okiAccountId: okiAccountB,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: savEvidence,
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888801",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "deposit",
          eventDay: "2027-06-01",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 500_000n,
          plnMinor: 500_000n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
        {
          id: "88888888-8888-4888-8888-888888888802",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "transfer_out",
          eventDay: "2027-06-10",
          lastValuationDay: "2027-06-10",
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 500_000n,
          plnMinor: 500_000n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
        {
          id: "88888888-8888-4888-8888-888888888803",
          okiAccountId: okiAccountB,
          portfolioId: portfolioB,
          eventKind: "transfer_in",
          eventDay: "2027-06-10",
          lastValuationDay: "2027-06-10",
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 500_000n,
          plnMinor: 500_000n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
    });

    const sumSavingsOn = (day: Day) =>
      transferRes.days
        .filter((d) => d.day === day && d.group === "savings")
        .reduce((acc, row) => acc + (row.minor ?? 0n), 0n);

    const aOnD = transferRes.days.find(
      (d) => d.portfolioId === portfolioA && d.day === "2027-06-10" && d.group === "savings",
    );
    const bOnD = transferRes.days.find(
      (d) => d.portfolioId === portfolioB && d.day === "2027-06-10" && d.group === "savings",
    );
    const aOnD1 = transferRes.days.find(
      (d) => d.portfolioId === portfolioA && d.day === "2027-06-11" && d.group === "savings",
    );
    const bOnD1 = transferRes.days.find(
      (d) => d.portfolioId === portfolioB && d.day === "2027-06-11" && d.group === "savings",
    );

    expect(aOnD?.minor).toBe(500_000n);
    expect(bOnD?.minor ?? 0n).toBe(0n);
    expect(sumSavingsOn("2027-06-10")).toBe(500_000n);
    expect(aOnD1).toBeUndefined(); // Closed after 2027-06-10 -> no row, no outage!
    expect(bOnD1?.minor).toBe(500_000n);
    expect(sumSavingsOn("2027-06-11")).toBe(500_000n);
    expect(sumSavingsOn("2027-06-12")).toBe(500_000n);

    // 2. Post-sale receivable counted ONCE (sold security removed on trade day, receivable valued until settlement)
    const saleRes = reconstructOkiDays({
      from: "2027-06-04",
      to: "2027-06-09",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-06-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      instruments: [
        {
          id: instPlnId,
          symbol: "PKO",
          mic: "XWAR",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777772",
          portfolioId: portfolioA,
          instrumentId: instPlnId,
          kind: "buy",
          occurredAt: "2027-06-04T09:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777773",
          portfolioId: portfolioA,
          instrumentId: instPlnId,
          kind: "sell",
          occurredAt: "2027-06-07T11:00:00.000Z",
          occurredDay: "2027-06-07",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instPlnId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "settlement_receivable",
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: savEvidence,
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888804",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "receivable",
          eventDay: "2027-06-07",
          lastValuationDay: null,
          settledOn: "2027-06-09",
          cashKind: "settlement_receivable",
          currency: "PLN",
          amountMinor: 10_500n,
          plnMinor: 10_500n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
        {
          id: "88888888-8888-4888-8888-888888888805",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "deposit",
          eventDay: "2027-06-09",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 10_500n,
          plnMinor: 10_500n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
      quotes: [
        {
          instrument: "equity:XWAR:PKO",
          currency: "PLN",
          effectiveDay: "2027-06-04",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
        {
          instrument: "equity:XWAR:PKO",
          currency: "PLN",
          effectiveDay: "2027-06-07",
          value: { n: 105n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
      ],
    });

    const totalOn = (day: Day) =>
      saleRes.days
        .filter((d) => d.day === day)
        .reduce((acc, row) => acc + (row.minor ?? 0n), 0n);

    expect(totalOn("2027-06-04")).toBe(10_000n);
    expect(totalOn("2027-06-07")).toBe(10_500n); // Security gone, receivable counted ONCE!
    expect(totalOn("2027-06-08")).toBe(10_500n); // Still unsettled receivable
    expect(totalOn("2027-06-09")).toBe(10_500n); // Receivable settled -> cash counted ONCE!
  });

  it("values Polish retail savings bonds per art. 24 without deducting early-redemption fee, supports linear discount / issue price / fund unit, applies NBP D-1 tax FX, and emits zero outages outside [opened, closed]", () => {
    // 1. Savings bond art. 24 vs M3 early redemption
    const m3Bond = evaluatePlBond({
      series: "EDO1136",
      units: 10,
      boughtOn: "2026-11-10",
      asOf: "2027-06-04",
    });
    const art24Bond = valuePlSavingsBondForOkiArt24({
      series: "EDO1136",
      units: 10,
      boughtOn: "2026-11-10",
      asOf: "2027-06-04",
    });
    expect(m3Bond.fee).toBeGreaterThan(0n);
    expect(art24Bond.excludedEarlyRedemptionFee).toBe(m3Bond.fee);
    expect(art24Bond.minor).toBe(m3Bond.principal + m3Bond.capitalized + m3Bond.accrued);
    expect(art24Bond.minor).toBe(m3Bond.redemption + m3Bond.fee);

    // 2. Linear discount art. 24 exact BigInt interpolation
    const halfWay = valueLinearDiscountForOkiArt24({
      issuePriceMinor: 90_000n,
      nominalMinor: 100_000n,
      issueOn: "2027-01-01",
      maturityOn: "2027-07-20", // 200 days
      asOf: "2027-04-11", // 100 days elapsed
      units: 2n,
    });
    expect(halfWay).toBe(190_000n);

    // 3. Combined art. 24 valuation with USD asset (D-1 NBP tax FX), fund unit, issue price, linear discount, savings bond + cash, and [opened, closed] boundary
    const res = reconstructOkiDays({
      from: "2027-06-01",
      to: "2027-06-08",
      bondEngine: plBondValuationEngine,
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-06-04",
          closed: "2027-06-06",
          fundException: false,
          settlementAccountId: null,
        },
      ],
      instruments: [
        {
          id: instUsdId,
          symbol: "AAPL",
          mic: "XNAS",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
        {
          id: instFundId,
          symbol: "PKO-OBL",
          mic: null,
          kind: "fund",
          currency: "PLN",
          scale: 8,
        },
        {
          id: instIssueId,
          symbol: "IPO-PL",
          mic: null,
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
        {
          id: instDiscountId,
          symbol: "BON-52W",
          mic: null,
          kind: "bond",
          currency: "PLN",
          scale: 0,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777781",
          portfolioId: portfolioA,
          instrumentId: instUsdId,
          kind: "buy",
          occurredAt: "2027-06-04T09:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777782",
          portfolioId: portfolioA,
          instrumentId: instFundId,
          kind: "buy",
          occurredAt: "2027-06-04T09:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777783",
          portfolioId: portfolioA,
          instrumentId: instIssueId,
          kind: "buy",
          occurredAt: "2027-06-04T09:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 200_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777784",
          portfolioId: portfolioA,
          instrumentId: instDiscountId,
          kind: "buy",
          occurredAt: "2027-06-04T09:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 1n, scale: 0 },
        },
      ],
      bondPositions: [
        {
          id: bondPosId,
          portfolioId: portfolioA,
          series: "EDO1136",
          units: 10,
          boughtOn: "2026-11-10",
          redeemedOn: null,
        },
      ],
      instrumentSpecs: [
        {
          instrumentId: instIssueId,
          basis: "issue_price",
          issuePriceMinor: 5_000n,
          issueOn: "2027-06-04",
          currency: "PLN",
        },
        {
          instrumentId: instDiscountId,
          basis: "linear_discount",
          issuePriceMinor: 90_000n,
          nominalMinor: 100_000n,
          issueOn: "2027-06-04",
          maturityOn: "2027-09-12", // 100 days
          currency: "PLN",
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instUsdId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: instFundId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: instIssueId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: instDiscountId,
          bondPositionId: null,
          cashKind: null,
          evidence: savEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: bondPosId,
          cashKind: null,
          evidence: savEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: savEvidence,
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888810",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "deposit",
          eventDay: "2027-06-04",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 25_000n,
          plnMinor: 25_000n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
      quotes: [
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: "2027-06-04",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XNAS",
        },
        {
          instrument: "PKO-OBL",
          currency: "PLN",
          effectiveDay: "2027-06-04",
          value: { n: 200n, d: 1n },
          basis: "raw",
        },
      ],
      taxFxQuotes: [
        // Strictly D-1 NBP Table A rate = 4.0000 PLN (2027-06-03)
        {
          from: "USD",
          to: "PLN",
          effectiveDay: "2027-06-03",
          value: { n: 4n, d: 1n },
          basis: "fixing",
          source: "nbp:table_a",
        },
        // Same-day rate 4.5000 PLN on 2027-06-04 MUST NOT be used on 2027-06-04 (only on >= 2027-06-05)!
        {
          from: "USD",
          to: "PLN",
          effectiveDay: "2027-06-04",
          value: { n: 9n, d: 2n },
          basis: "fixing",
          source: "nbp:table_a",
        },
      ],
    });

    // Outside [opened=2027-06-04, closed=2027-06-06]: ZERO rows & ZERO outages!
    expect(res.days.filter((d) => d.day < "2027-06-04")).toHaveLength(0);
    expect(res.days.filter((d) => d.day > "2027-06-06")).toHaveLength(0);

    // On 2027-06-04:
    // - AAPL: 100 USD * 4.00 (D-1 2027-06-03!) = 40000n
    // - PKO-OBL (fund_unit): 20000n
    // - IPO-PL (issue_price): 2 * 5000n = 10000n
    // Investment total = 70000n!
    const invFri = res.days.find(
      (d) => d.day === "2027-06-04" && d.group === "investment",
    );
    expect(invFri?.minor).toBe(70_000n);
    expect(invFri?.missing).toEqual([]);

    const aaplCompFri = res.components.find(
      (c) => c.day === "2027-06-04" && c.instrumentId === instUsdId,
    );
    expect(aaplCompFri?.fxRateDay).toBe("2027-06-03");
    expect(aaplCompFri?.minor).toBe(40_000n);

    // Savings total on 2027-06-04 = art24Bond.minor + 90000n (linear discount day 0) + 25000n (cash)
    const savFri = res.days.find(
      (d) => d.day === "2027-06-04" && d.group === "savings",
    );
    expect(savFri?.minor).toBe(art24Bond.minor + 90_000n + 25_000n);
    expect(savFri?.missing).toEqual([]);

    // On Saturday 2027-06-05: AAPL carries Friday close (100 USD) and D-1 NBP tax FX is now 2027-06-04 (4.50 PLN) -> 45000n!
    const aaplCompSat = res.components.find(
      (c) => c.day === "2027-06-05" && c.instrumentId === instUsdId,
    );
    expect(aaplCompSat?.sourceDay).toBe("2027-06-04");
    expect(aaplCompSat?.fxRateDay).toBe("2027-06-04");
    expect(aaplCompSat?.minor).toBe(45_000n);
  });

  it("handles exchange-specific foreign holidays (XETR/XNYS Good Friday vs Easter Monday) and empty-MIC PLN funds on Polish holidays without false outages", () => {
    // 2027-03-25 = Thu (quotes present)
    // 2027-03-26 = Fri (Good Friday: BOTH XETR and XNYS closed -> carry 2027-03-25)
    // 2027-03-27..28 = Sat/Sun (weekend closed)
    // 2027-03-29 = Mon (Easter Monday: XETR closed -> carry 2027-03-25; XNYS OPEN -> outage!)
    const instXetrId = "55555555-5555-4555-8555-555555555561" as Id;
    const instXnysId = "55555555-5555-4555-8555-555555555562" as Id;
    const instPlFundId = "55555555-5555-4555-8555-555555555563" as Id;

    const easterRes = computeOkiDailyValuationForScope({
      from: "2027-03-25",
      to: "2027-03-29",
      oki: {
        accounts: [
          {
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        classifications: [
          {
            okiAccountId: okiAccountA,
            instrumentId: instXetrId,
            bondPositionId: null,
            cashKind: null,
            evidence: invEvidence,
          },
          {
            okiAccountId: okiAccountA,
            instrumentId: instXnysId,
            bondPositionId: null,
            cashKind: null,
            evidence: invEvidence,
          },
        ],
        instrumentSpecs: [],
        cashEvents: [],
        foreignCurrencies: ["EUR", "USD"],
        taxFxQuotes: [
          {
            from: "EUR",
            to: "PLN",
            effectiveDay: "2027-03-24",
            value: { n: 42n, d: 10n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "EUR",
            to: "PLN",
            effectiveDay: "2027-03-25",
            value: { n: 42n, d: 10n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "EUR",
            to: "PLN",
            effectiveDay: "2027-03-26",
            value: { n: 42n, d: 10n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-03-24",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-03-25",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-03-26",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
        ],
        digestPayload: {
          accounts: [],
          classifications: [],
          cashEvents: [],
          taxFxQuotes: [],
          byokMarketQuotes: [],
        },
      },
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instXetrId,
          symbol: "IWDA",
          mic: "XETR",
          isin: "IE00B4L5Y983",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        },
        {
          id: instXnysId,
          symbol: "VOO",
          mic: "XNYS",
          isin: "US9229083632",
          kind: "etf",
          currency: "USD",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777791",
          portfolioId: portfolioA,
          instrumentId: instXetrId,
          kind: "buy",
          occurredAt: "2027-03-25T10:00:00.000Z",
          occurredDay: "2027-03-25",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777792",
          portfolioId: portfolioA,
          instrumentId: instXnysId,
          kind: "buy",
          occurredAt: "2027-03-25T14:00:00.000Z",
          occurredDay: "2027-03-25",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      quotes: [
        {
          instrument: "equity:XETR:IWDA",
          currency: "EUR",
          effectiveDay: "2027-03-25",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XETR",
        },
        {
          instrument: "equity:XNYS:VOO",
          currency: "USD",
          effectiveDay: "2027-03-25",
          value: { n: 200n, d: 1n },
          basis: "raw",
          mic: "XNYS",
        },
      ],
    });

    // Good Friday 2027-03-26: BOTH XETR & XNYS closed -> carry 2027-03-25 with ZERO outages
    const goodFridayInv = easterRes.days.find(
      (d) => d.day === "2027-03-26" && d.group === "investment",
    );
    expect(goodFridayInv).toEqual({
      portfolioId: portfolioA,
      day: "2027-03-26",
      group: "investment",
      minor: 42_000n + 80_000n, // 100 EUR * 4.20 + 200 USD * 4.00
      sourceDay: "2027-03-25",
      missing: [],
    });

    // Easter Monday 2027-03-29: XETR closed (carries cleanly!), XNYS OPEN without quote -> outage!
    const xetrMon = easterRes.components.find(
      (c) => c.day === "2027-03-29" && c.instrumentId === instXetrId,
    );
    const xnysMon = easterRes.components.find(
      (c) => c.day === "2027-03-29" && c.instrumentId === instXnysId,
    );
    expect(xetrMon?.minor).toBe(42_000n);
    expect(xetrMon?.sourceDay).toBe("2027-03-25");
    expect(xetrMon?.missing).toEqual([]);
    expect(xnysMon?.minor).toBeNull();
    expect(xnysMon?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE"))).toBe(true);

    // Empty-MIC Polish PLN fund on Polish Constitution Day 2027-05-03 (Mon) vs open Monday 2027-05-10
    const plFundRes = computeOkiDailyValuationForScope({
      from: "2027-04-30",
      to: "2027-05-10",
      oki: {
        accounts: [
          {
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        classifications: [
          {
            okiAccountId: okiAccountA,
            instrumentId: instPlFundId,
            bondPositionId: null,
            cashKind: null,
            evidence: invEvidence,
          },
        ],
        instrumentSpecs: [],
        cashEvents: [],
        foreignCurrencies: [],
        taxFxQuotes: [],
        digestPayload: {
          accounts: [],
          classifications: [],
          cashEvents: [],
          taxFxQuotes: [],
          byokMarketQuotes: [],
        },
      },
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instPlFundId,
          symbol: "PKO-OBL",
          mic: null,
          isin: "PLPPTFI00018",
          kind: "fund",
          currency: "PLN",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777793",
          portfolioId: portfolioA,
          instrumentId: instPlFundId,
          kind: "buy",
          occurredAt: "2027-04-30T10:00:00.000Z",
          occurredDay: "2027-04-30",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      quotes: [
        "2027-04-30",
        "2027-05-04",
        "2027-05-05",
        "2027-05-06",
        "2027-05-07",
      ].map((qd) => ({
        instrument: "PKO-OBL",
        currency: "PLN",
        effectiveDay: qd,
        value: { n: 200n, d: 1n },
        basis: "raw" as const,
      })),
    });

    // Polish holiday Monday 2027-05-03 carries Friday 2027-04-30 cleanly with zero outages!
    const may3 = plFundRes.days.find(
      (d) => d.day === "2027-05-03" && d.group === "investment",
    );
    expect(may3).toEqual({
      portfolioId: portfolioA,
      day: "2027-05-03",
      group: "investment",
      minor: 20_000n,
      sourceDay: "2027-04-30",
      missing: [],
    });

    // Regular open Monday 2027-05-10 without quote MUST emit outage (minor: null)!
    const may10 = plFundRes.days.find(
      (d) => d.day === "2027-05-10" && d.group === "investment",
    );
    expect(may10?.minor).toBeNull();
    expect(may10?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE"))).toBe(true);
  });

  it("honors NYSE Rule 7.2 keeping 2027-12-31 OPEN on XNYS/XNAS when 2028-01-01 falls on Saturday, and prevents empty-MIC PL/PLN bare symbols from shadowing foreign-MIC tickers", () => {
    // 1. NYSE Rule 7.2 / Nasdaq Rule 5110:
    //    - 2028-01-01 is Saturday -> 2027-12-31 (Fri) remains OPEN!
    //    - 2023-01-01 is Sunday -> Monday 2023-01-02 is observed!
    //    - 2027-01-01 is Friday -> Friday 2027-01-01 is observed!
    const usCal = buildOkiExchangeClosedDaysByMic("2023-01-01", "2028-01-05");
    for (const mic of ["XNYS", "XNAS", "XNGS", "ARCX", "BATS"]) {
      const closed = usCal.get(mic)!;
      expect(closed.has("2027-12-31")).toBe(false);
      expect(closed.has("2027-01-01")).toBe(true);
      expect(closed.has("2023-01-02")).toBe(true);
    }

    const instNyseYearEnd = "55555555-5555-4555-8555-555555555571" as Id;
    const instNasdaqYearEnd = "55555555-5555-4555-8555-555555555572" as Id;
    const yearEndRes = computeOkiDailyValuationForScope({
      from: "2027-12-30",
      to: "2028-01-03",
      oki: {
        accounts: [
          {
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        classifications: [
          {
            okiAccountId: okiAccountA,
            instrumentId: instNyseYearEnd,
            bondPositionId: null,
            cashKind: null,
            evidence: [
              {
                article: "art. 26 ust. 1 pkt 2",
                valid: { from: "2027-01-01", to: "2029-01-01" },
                source: "issuer_kid",
                confirmed: true,
                group: "investment",
              },
            ],
          },
          {
            okiAccountId: okiAccountA,
            instrumentId: instNasdaqYearEnd,
            bondPositionId: null,
            cashKind: null,
            evidence: [
              {
                article: "art. 26 ust. 1 pkt 2",
                valid: { from: "2027-01-01", to: "2029-01-01" },
                source: "issuer_kid",
                confirmed: true,
                group: "investment",
              },
            ],
          },
        ],
        instrumentSpecs: [],
        cashEvents: [],
        foreignCurrencies: ["USD"],
        taxFxQuotes: [
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-12-29",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-12-30",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-12-31",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
        ],
        digestPayload: {
          accounts: [],
          classifications: [],
          cashEvents: [],
          taxFxQuotes: [],
          byokMarketQuotes: [],
        },
      },
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instNyseYearEnd,
          symbol: "VOO",
          mic: "XNYS",
          kind: "etf",
          currency: "USD",
          scale: 8,
        },
        {
          id: instNasdaqYearEnd,
          symbol: "AAPL",
          mic: "XNAS",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777801",
          portfolioId: portfolioA,
          instrumentId: instNyseYearEnd,
          kind: "buy",
          occurredAt: "2027-12-30T15:00:00.000Z",
          occurredDay: "2027-12-30",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777802",
          portfolioId: portfolioA,
          instrumentId: instNasdaqYearEnd,
          kind: "buy",
          occurredAt: "2027-12-30T15:00:00.000Z",
          occurredDay: "2027-12-30",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      quotes: [
        {
          instrument: "equity:XNYS:VOO",
          currency: "USD",
          effectiveDay: "2027-12-30",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XNYS",
        },
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: "2027-12-30",
          value: { n: 50n, d: 1n },
          basis: "raw",
          mic: "XNAS",
        },
        // Deliberately NO quotes on Friday 2027-12-31 (OPEN US session!)
        {
          instrument: "equity:XNYS:VOO",
          currency: "USD",
          effectiveDay: "2028-01-03",
          value: { n: 101n, d: 1n },
          basis: "raw",
          mic: "XNYS",
        },
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: "2028-01-03",
          value: { n: 51n, d: 1n },
          basis: "raw",
          mic: "XNAS",
        },
      ],
    });

    // 2027-12-31 (Fri) is OPEN on XNYS & XNAS -> missing quote MUST emit outage (NEVER silently carried!)
    const nyseDec31 = yearEndRes.components.find(
      (c) => c.day === "2027-12-31" && c.instrumentId === instNyseYearEnd,
    );
    const nasdaqDec31 = yearEndRes.components.find(
      (c) => c.day === "2027-12-31" && c.instrumentId === instNasdaqYearEnd,
    );
    expect(nyseDec31?.minor).toBeNull();
    expect(
      nyseDec31?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE")),
    ).toBe(true);
    expect(nasdaqDec31?.minor).toBeNull();
    expect(
      nasdaqDec31?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE")),
    ).toBe(true);

    // 2028-01-01 (Sat) & 2028-01-02 (Sun) are closed weekend days -> carry 2027-12-30 cleanly!
    for (const closedDay of ["2028-01-01", "2028-01-02"] as Day[]) {
      const invWeekend = yearEndRes.days.find(
        (d) => d.day === closedDay && d.group === "investment",
      );
      expect(invWeekend).toEqual({
        portfolioId: portfolioA,
        day: closedDay,
        group: "investment",
        minor: 60_000n, // (100 + 50) USD * 4.00 PLN
        sourceDay: "2027-12-30",
        missing: [],
      });
    }

    // 2028-01-03 (Mon) values cleanly from exact Monday quotes!
    const invJan3 = yearEndRes.days.find(
      (d) => d.day === "2028-01-03" && d.group === "investment",
    );
    expect(invJan3).toEqual({
      portfolioId: portfolioA,
      day: "2028-01-03",
      group: "investment",
      minor: 60_800n, // (101 + 51) USD * 4.00 PLN
      sourceDay: "2028-01-03",
      missing: [],
    });

    // 2. Empty-MIC PL/PLN instrument sharing ticker "SAME" with an XNYS instrument MUST NOT shadow XNYS on Polish holiday 2027-05-03!
    const instPlSame = "55555555-5555-4555-8555-555555555573" as Id;
    const instUsSame = "55555555-5555-4555-8555-555555555574" as Id;
    const shadowRes = computeOkiDailyValuationForScope({
      from: "2027-04-30",
      to: "2027-05-03",
      oki: {
        accounts: [
          {
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        classifications: [
          {
            okiAccountId: okiAccountA,
            instrumentId: instPlSame,
            bondPositionId: null,
            cashKind: null,
            evidence: invEvidence,
          },
          {
            okiAccountId: okiAccountA,
            instrumentId: instUsSame,
            bondPositionId: null,
            cashKind: null,
            evidence: invEvidence,
          },
        ],
        instrumentSpecs: [],
        cashEvents: [],
        foreignCurrencies: ["USD"],
        taxFxQuotes: [
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-04-29",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
          {
            from: "USD",
            to: "PLN",
            effectiveDay: "2027-04-30",
            value: { n: 4n, d: 1n },
            basis: "fixing",
            source: "nbp:table_a",
          },
        ],
        digestPayload: {
          accounts: [],
          classifications: [],
          cashEvents: [],
          taxFxQuotes: [],
          byokMarketQuotes: [],
        },
      },
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instPlSame,
          symbol: "SAME",
          mic: null,
          isin: "PLPPTFI00099",
          kind: "fund",
          currency: "PLN",
          scale: 8,
        },
        {
          id: instUsSame,
          symbol: "SAME",
          mic: "XNYS",
          isin: "US0000000099",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777803",
          portfolioId: portfolioA,
          instrumentId: instPlSame,
          kind: "buy",
          occurredAt: "2027-04-30T10:00:00.000Z",
          occurredDay: "2027-04-30",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
        {
          id: "77777777-7777-4777-8777-777777777804",
          portfolioId: portfolioA,
          instrumentId: instUsSame,
          kind: "buy",
          occurredAt: "2027-04-30T14:00:00.000Z",
          occurredDay: "2027-04-30",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      quotes: [
        {
          instrument: "SAME",
          currency: "PLN",
          effectiveDay: "2027-04-30",
          value: { n: 200n, d: 1n },
          basis: "raw",
        },
        {
          instrument: "equity:XNYS:SAME",
          currency: "USD",
          effectiveDay: "2027-04-30",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XNYS",
        },
      ],
    });

    const plMay3 = shadowRes.components.find(
      (c) => c.day === "2027-05-03" && c.instrumentId === instPlSame,
    );
    const usMay3 = shadowRes.components.find(
      (c) => c.day === "2027-05-03" && c.instrumentId === instUsSame,
    );
    expect(plMay3?.minor).toBe(20_000n);
    expect(plMay3?.sourceDay).toBe("2027-04-30");
    expect(plMay3?.missing).toEqual([]);
    expect(usMay3?.minor).toBeNull();
    expect(
      usMay3?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE")),
    ).toBe(true);
  });

  it("handles T+0 same-day receivable settlement without double-counting, enforces opening transfer-in cutover against lastValuationDay, and never fabricates quantized fallback tax FX from cash events", () => {
    const settlementAccId = "99999999-9999-4999-8999-999999999901" as Id;

    // 1. T+0 same-day receivable settlement (transactionBookedOn === eventDay) -> counted ONCE!
    const t0Res = reconstructOkiDays({
      from: "2027-06-07",
      to: "2027-06-08",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-06-01",
          closed: null,
          fundException: false,
          settlementAccountId: settlementAccId,
        },
      ],
      cashAccounts: [
        {
          id: settlementAccId,
          currency: "PLN",
          openingBalanceMinor: 0n,
          openingBalanceOn: "2027-06-01",
        },
      ],
      transactions: [
        {
          id: "99999999-9999-4999-8999-999999999902",
          accountId: settlementAccId,
          bookedOn: "2027-06-07",
          amountMinor: 10_500n,
          status: "posted",
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: savEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "settlement_receivable",
          evidence: invEvidence,
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888820",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "receivable",
          eventDay: "2027-06-07",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "settlement_receivable",
          currency: "PLN",
          amountMinor: 10_500n,
          plnMinor: 10_500n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: settlementAccId,
          transactionBookedOn: "2027-06-07", // T+0 settlement on exact eventDay!
        },
      ],
    });
    for (const d of ["2027-06-07", "2027-06-08"] as Day[]) {
      const sum = t0Res.days
        .filter((r) => r.day === d)
        .reduce((acc, r) => acc + (r.minor ?? 0n), 0n);
      expect(sum).toBe(10_500n); // Counted ONCE (settlement cash only; receivable suppressed on T+0!)
      expect(
        t0Res.components.some(
          (c) => c.day === d && c.valuationBasis === "receivable",
        ),
      ).toBe(false);
    }

    // 2. Opening transfer_in cutover compares against lastValuationDay (D) even when eventDay is D+1 and transferred trade is dated D!
    const cutoverRes = reconstructOkiDays({
      from: "2027-06-10",
      to: "2027-06-11",
      accounts: [
        {
          okiAccountId: okiAccountB,
          portfolioId: portfolioB,
          taxpayerId,
          opened: "2027-06-10",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      instruments: [
        {
          id: instPlnId,
          symbol: "PKO",
          mic: "XWAR",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777795",
          portfolioId: portfolioB,
          instrumentId: instPlnId,
          kind: "buy",
          occurredAt: "2027-06-10T16:00:00.000Z",
          occurredDay: "2027-06-10", // Dated on D (lastValuationDay)!
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountB,
          instrumentId: instPlnId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888821",
          okiAccountId: okiAccountB,
          portfolioId: portfolioB,
          eventKind: "transfer_in",
          eventDay: "2027-06-11", // D+1
          lastValuationDay: "2027-06-10", // D
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 0n,
          plnMinor: 0n,
          fxRateDay: null,
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
      quotes: [
        {
          instrument: "equity:XWAR:PKO",
          currency: "PLN",
          effectiveDay: "2027-06-10",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
        {
          instrument: "equity:XWAR:PKO",
          currency: "PLN",
          effectiveDay: "2027-06-11",
          value: { n: 102n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
      ],
    });
    // Day D (2027-06-10): transferred security suppressed on new institution (valued by old institution on D)
    expect(
      cutoverRes.days.find(
        (d) => d.day === "2027-06-10" && d.group === "investment",
      )?.minor,
    ).toBe(0n);
    // Day D+1 (2027-06-11): transferred security valued on new institution!
    expect(
      cutoverRes.days.find(
        (d) => d.day === "2027-06-11" && d.group === "investment",
      )?.minor,
    ).toBe(10_200n);

    // 3. No quantized fallback FX ratio fabricated from a small foreign cash event when real nbp:table_a rate is missing!
    const noFallbackRes = reconstructOkiDays({
      from: "2027-06-04",
      to: "2027-06-04",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-06-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      instruments: [
        {
          id: instUsdId,
          symbol: "AAPL",
          mic: "XNAS",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777796",
          portfolioId: portfolioA,
          instrumentId: instUsdId,
          kind: "buy",
          occurredAt: "2027-06-04T10:00:00.000Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instUsdId,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "foreign_cash",
          evidence: [
            {
              article: "art. 26 ust. 1 pkt 3",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              source: "oki_terms",
              confirmed: true,
              group: "non_exempt",
            },
          ],
        },
      ],
      cashEvents: [
        {
          id: "88888888-8888-4888-8888-888888888822",
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          eventKind: "deposit",
          eventDay: "2027-06-03",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "foreign_cash",
          currency: "USD",
          amountMinor: 1n, // Tiny 0.01 USD event with quantized plnMinor = 4n
          plnMinor: 4n,
          fxRateDay: "2027-06-02",
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
      quotes: [
        {
          instrument: "equity:XNAS:AAPL",
          currency: "USD",
          effectiveDay: "2027-06-04",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XNAS",
        },
      ],
      taxFxQuotes: [], // Deliberately NO real nbp:table_a quote!
    });
    const aaplNoFx = noFallbackRes.components.find(
      (c) => c.day === "2027-06-04" && c.instrumentId === instUsdId,
    );
    expect(aaplNoFx?.minor).toBeNull();
    expect(aaplNoFx?.missing).toContain("MISSING_TAX_FX:USD/PLN");
  });

  it("verifies Oki.tsx token hygiene, absence of contribution-limit bar, and EN/PL locale parity", async () => {
    assertM3v2Namespaces();
    const okiTsxPath = path.resolve(
      import.meta.dirname,
      "../../apps/web/src/features/Oki.tsx",
    );
    const source = await fs.readFile(okiTsxPath, "utf8");
    expect(source).not.toMatch(/<progress\b/i);
    expect(source).not.toMatch(/Pozostały limit wpłat/i);
    expect(source).not.toMatch(/remainingLimit|contributionLimitBar/i);
    expect(source).not.toContain("OKI Tracker");
    expect(source).not.toContain("--tr-surface-subtle");
    expect(source).not.toContain("--tr-warning");
    expect(source).not.toContain("--tr-radius-md");
  });

  it("enforces strict preceding NBP working day D-1 fixing without falling back over missing business days (I2)", () => {
    // Polish NBP non-working days include Dec 24 Wigilia from 2025 onward, but NOT Good Friday or weekday Dec 31!
    expect(polishNbpNonWorkingDays(2027).has("2027-12-24")).toBe(true);
    expect(polishNbpNonWorkingDays(2024).has("2024-12-24")).toBe(false);
    expect(polishNbpNonWorkingDays(2027).has("2027-03-26")).toBe(false); // Good Friday is an NBP working day
    expect(polishNbpNonWorkingDays(2027).has("2027-12-31")).toBe(false); // Weekday Dec 31 is an NBP working day

    expect(expectedNbpFixingDay("2027-06-08")).toBe("2027-06-07"); // Tue -> Mon
    expect(expectedNbpFixingDay("2027-03-30")).toBe("2027-03-26"); // Tue after Easter Mon -> Good Friday
    expect(expectedNbpFixingDay("2027-12-27")).toBe("2027-12-23"); // Mon after Dec 24 Wigilia + Dec 25-26 -> Thu Dec 23
    expect(expectedNbpFixingDay("2028-01-02")).toBe("2027-12-31"); // Sun after Jan 1 -> Fri Dec 31

    const instEur = "55555555-5555-4555-8555-555555555521";
    const invEvidence = [
      {
        article: "art. 26 ust. 1 pkt 2",
        valid: { from: "2027-01-01" as Day, to: "2028-01-01" as Day },
        source: "broker_kid",
        confirmed: true,
        group: "investment" as const,
      },
    ];

    // Case 1: Tuesday 2027-06-08 with Friday 2027-06-04 FX and MISSING Monday 2027-06-07 fixing -> minor: null, MISSING_TAX_FX:EUR/PLN!
    const missingMonRes = reconstructOkiDays({
      from: "2027-06-08",
      to: "2027-06-08",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instEur,
          symbol: "EUNL",
          mic: "XETR",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777721",
          portfolioId: portfolioA,
          instrumentId: instEur,
          kind: "buy",
          occurredAt: "2027-06-04T10:00:00Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instEur,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
      ],
      cashEvents: [],
      quotes: [
        {
          instrument: "equity:XETR:EUNL",
          currency: "EUR",
          effectiveDay: "2027-06-08",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XETR",
        },
      ],
      taxFxQuotes: [
        {
          from: "EUR",
          to: "PLN",
          effectiveDay: "2027-06-04", // Friday — Monday 2027-06-07 is MISSING!
          value: { n: 43n, d: 10n },
          basis: "fixing",
          source: "nbp:table_a",
        },
      ],
    });
    const tueComp = missingMonRes.components.find(
      (c) => c.day === "2027-06-08" && c.instrumentId === instEur,
    );
    expect(tueComp?.minor).toBeNull();
    expect(tueComp?.missing).toContain("MISSING_TAX_FX:EUR/PLN");

    // Case 2: Tuesday after Easter Monday (2027-03-30) with Good Friday (2027-03-26) fixing -> succeeds!
    const easterTueRes = reconstructOkiDays({
      from: "2027-03-30",
      to: "2027-03-30",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instEur,
          symbol: "EUNL",
          mic: "XETR",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777722",
          portfolioId: portfolioA,
          instrumentId: instEur,
          kind: "buy",
          occurredAt: "2027-03-25T10:00:00Z",
          occurredDay: "2027-03-25",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instEur,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
      ],
      cashEvents: [],
      quotes: [
        {
          instrument: "equity:XETR:EUNL",
          currency: "EUR",
          effectiveDay: "2027-03-30",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XETR",
        },
      ],
      taxFxQuotes: [
        {
          from: "EUR",
          to: "PLN",
          effectiveDay: "2027-03-26",
          value: { n: 43n, d: 10n },
          basis: "fixing",
          source: "nbp:table_a",
        },
      ],
    });
    const easterComp = easterTueRes.components.find(
      (c) => c.day === "2027-03-30" && c.instrumentId === instEur,
    );
    expect(easterComp?.minor).toBe(43_000n);
    expect(easterComp?.fxRateDay).toBe("2027-03-26");

    // Case 3: Dec 27 2027 (after Wigilia Dec 24 + Dec 25-26) expects Dec 23 fixing -> succeeds!
    const wigiliaRes = reconstructOkiDays({
      from: "2027-12-27",
      to: "2027-12-27",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instEur,
          symbol: "EUNL",
          mic: "XETR",
          kind: "etf",
          currency: "EUR",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777723",
          portfolioId: portfolioA,
          instrumentId: instEur,
          kind: "buy",
          occurredAt: "2027-12-23T10:00:00Z",
          occurredDay: "2027-12-23",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instEur,
          bondPositionId: null,
          cashKind: null,
          evidence: invEvidence,
        },
      ],
      cashEvents: [],
      quotes: [
        {
          instrument: "equity:XETR:EUNL",
          currency: "EUR",
          effectiveDay: "2027-12-27",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XETR",
        },
      ],
      taxFxQuotes: [
        {
          from: "EUR",
          to: "PLN",
          effectiveDay: "2027-12-23",
          value: { n: 43n, d: 10n },
          basis: "fixing",
          source: "nbp:table_a",
        },
      ],
    });
    const wigiliaComp = wigiliaRes.components.find(
      (c) => c.day === "2027-12-27" && c.instrumentId === instEur,
    );
    expect(wigiliaComp?.minor).toBe(43_000n);
    expect(wigiliaComp?.fxRateDay).toBe("2027-12-23");
  });

  it("preserves MIC identity during quote indexing and prevents cross-venue bare-ticker leakage (I3)", () => {
    const instXnysAbc = "55555555-5555-4555-8555-555555555531";
    const res = reconstructOkiDays({
      from: "2027-06-04",
      to: "2027-06-04",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      cashAccounts: [],
      transactions: [],
      instruments: [
        {
          id: instXnysAbc,
          symbol: "ABC",
          mic: "XNYS",
          kind: "equity",
          currency: "USD",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "77777777-7777-4777-8777-777777777731",
          portfolioId: portfolioA,
          instrumentId: instXnysAbc,
          kind: "buy",
          occurredAt: "2027-06-04T10:00:00Z",
          occurredDay: "2027-06-04",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      bondPositions: [],
      macroObservations: [],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: instXnysAbc,
          bondPositionId: null,
          cashKind: null,
          evidence: [
            {
              article: "art. 26 ust. 1 pkt 2",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              source: "broker_kid",
              confirmed: true,
              group: "investment",
            },
          ],
        },
      ],
      cashEvents: [],
      quotes: [
        {
          instrument: "equity:XNYS:ABC",
          currency: "USD",
          effectiveDay: "2027-06-03",
          value: { n: 100n, d: 1n },
          basis: "raw",
          mic: "XNYS",
        },
        {
          instrument: "ABC", // Bare ticker on XWAR MUST NEVER leak into XNYS instrument on 2027-06-04!
          currency: "USD",
          effectiveDay: "2027-06-04",
          value: { n: 500n, d: 1n },
          basis: "raw",
          mic: "XWAR",
        },
      ],
      taxFxQuotes: [
        {
          from: "USD",
          to: "PLN",
          effectiveDay: "2027-06-03",
          value: { n: 4n, d: 1n },
          basis: "fixing",
          source: "nbp:table_a",
        },
      ],
    });
    const comp = res.components.find(
      (c) => c.day === "2027-06-04" && c.instrumentId === instXnysAbc,
    );
    expect(comp?.minor).toBeNull();
    expect(comp?.missing.some((m) => m.includes("MISSING_MARKET_QUOTE"))).toBe(true);
  });

  it("refuses to emit confirmed zeros for an OKI account whose settlement account has opening_state='unknown' (I4)", () => {
    const unknownAccId = "66666666-6666-4666-8666-666666666641";
    const res = reconstructOkiDays({
      from: "2027-06-04",
      to: "2027-06-05",
      accounts: [
        {
          okiAccountId: okiAccountA,
          portfolioId: portfolioA,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: unknownAccId,
          settlementOpeningState: "unknown",
        },
      ],
      cashAccounts: [
        {
          id: unknownAccId,
          currency: "PLN",
          openingBalanceMinor: 0n,
          openingBalanceOn: "2027-01-01",
          openingState: "unknown",
        },
      ],
      transactions: [],
      instruments: [],
      brokerTrades: [],
      bondPositions: [],
      macroObservations: [],
      classifications: [
        {
          okiAccountId: okiAccountA,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: [
            {
              article: "art. 26 ust. 1 pkt 1",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              source: "oki_terms",
              confirmed: true,
              group: "savings",
            },
          ],
        },
      ],
      cashEvents: [],
      quotes: [],
      taxFxQuotes: [],
    });
    for (const d of ["2027-06-04", "2027-06-05"] as const) {
      const dayRows = res.days.filter((r) => r.day === d);
      expect(dayRows.some((r) => r.minor === null && r.missing.includes("UNKNOWN_SETTLEMENT_OPENING"))).toBe(true);
      expect(dayRows.every((r) => r.minor === null)).toBe(true);
    }
  });

  it("maintains exact 1x paired-institution transfer valuation across D, D+1, D+2 for BOTH early and late settlement booking (I5)", () => {
    const okiAccountB = "22222222-2222-4222-8222-222222222299";
    const portfolioB = "33333333-3333-4333-8333-333333333399";
    const settA = "66666666-6666-4666-8666-666666666651";
    const settB = "66666666-6666-4666-8666-666666666652";
    const plnSavEvidence = [
      {
        article: "art. 26 ust. 1 pkt 1",
        valid: { from: "2027-01-01" as Day, to: "2028-01-01" as Day },
        source: "oki_terms",
        confirmed: true,
        group: "savings" as const,
      },
    ];

    const runScenario = (bookedOn: Day) => {
      const res = reconstructOkiDays({
        from: "2027-06-10",
        to: "2027-06-12",
        accounts: [
          {
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: settA,
            settlementOpeningState: "known",
          },
          {
            okiAccountId: okiAccountB,
            portfolioId: portfolioB,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: settB,
            settlementOpeningState: "known",
          },
        ],
        cashAccounts: [
          {
            id: settA,
            currency: "PLN",
            openingBalanceMinor: 100_000n,
            openingBalanceOn: "2027-01-01",
            openingState: "known",
          },
          {
            id: settB,
            currency: "PLN",
            openingBalanceMinor: 0n,
            openingBalanceOn: "2027-01-01",
            openingState: "known",
          },
        ],
        transactions: [
          {
            id: "99999999-9999-4999-8999-999999999951",
            accountId: settA,
            bookedOn,
            amountMinor: -100_000n,
            status: "posted",
          },
          {
            id: "99999999-9999-4999-8999-999999999952",
            accountId: settB,
            bookedOn,
            amountMinor: 100_000n,
            status: "posted",
          },
        ],
        instruments: [],
        brokerTrades: [],
        bondPositions: [],
        macroObservations: [],
        classifications: [
          {
            okiAccountId: okiAccountA,
            instrumentId: null,
            bondPositionId: null,
            cashKind: "pln_cash",
            evidence: plnSavEvidence,
          },
          {
            okiAccountId: okiAccountB,
            instrumentId: null,
            bondPositionId: null,
            cashKind: "pln_cash",
            evidence: plnSavEvidence,
          },
        ],
        cashEvents: [
          {
            id: "88888888-8888-4888-8888-888888888851",
            okiAccountId: okiAccountA,
            portfolioId: portfolioA,
            eventKind: "transfer_out",
            eventDay: bookedOn,
            lastValuationDay: "2027-06-10", // Cutover day D = 2027-06-10
            settledOn: bookedOn,
            cashKind: "pln_cash",
            currency: "PLN",
            amountMinor: 100_000n,
            plnMinor: 100_000n,
            fxRateDay: null,
            confirmed: true,
            transactionAccountId: settA,
            transactionBookedOn: bookedOn,
          },
          {
            id: "88888888-8888-4888-8888-888888888852",
            okiAccountId: okiAccountB,
            portfolioId: portfolioB,
            eventKind: "transfer_in",
            eventDay: bookedOn,
            lastValuationDay: "2027-06-10", // Cutover day D = 2027-06-10
            settledOn: bookedOn,
            cashKind: "pln_cash",
            currency: "PLN",
            amountMinor: 100_000n,
            plnMinor: 100_000n,
            fxRateDay: null,
            confirmed: true,
            transactionAccountId: settB,
            transactionBookedOn: bookedOn,
          },
        ],
        quotes: [],
        taxFxQuotes: [],
      });

      const sav = (port: Id, day: Day) =>
        res.days.find(
          (r) => r.portfolioId === port && r.day === day && r.group === "savings",
        )?.minor;

      // On D (2027-06-10): old institution A values 100_000n, new institution B values 0n -> sum 100_000n
      expect(sav(portfolioA, "2027-06-10")).toBe(100_000n);
      expect(sav(portfolioB, "2027-06-10")).toBe(0n);
      // On D+1 (2027-06-11): old institution A values 0n, new institution B values 100_000n -> sum 100_000n
      expect(sav(portfolioA, "2027-06-11")).toBe(0n);
      expect(sav(portfolioB, "2027-06-11")).toBe(100_000n);
      // On D+2 (2027-06-12): old institution A values 0n, new institution B values 100_000n -> sum 100_000n
      expect(sav(portfolioA, "2027-06-12")).toBe(0n);
      expect(sav(portfolioB, "2027-06-12")).toBe(100_000n);
    };

    runScenario("2027-06-10"); // Early booking (bookedOn <= D)
    runScenario("2027-06-12"); // Late booking (bookedOn > D+1)
  });

  it("C4(a): linked receivable booked on D with explicit settledOn=D+2 never double-counts (exact 10_000n/10_000n/10_000n) and linked events never leak as external cash", () => {
    const okiAccountId = "11111111-1111-4111-8111-1111111111c4";
    const portfolioId = "22222222-2222-4222-8222-2222222222c4";
    const settlementAccId = "33333333-3333-4333-8333-3333333333c4";
    const otherAccId = "44444444-4444-4444-8444-4444444444c4";
    const linkedTxId = "55555555-5555-4555-8555-5555555555c4";
    const driftedTxId = "66666666-6666-4666-8666-6666666666c4";

    const res = reconstructOkiDays({
      from: "2027-06-10",
      to: "2027-06-12",
      accounts: [
        {
          okiAccountId,
          portfolioId,
          taxpayerId: "99999999-9999-4999-8999-9999999999c4",
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: settlementAccId,
          settlementOpeningState: "known",
        },
      ],
      cashAccounts: [
        {
          id: settlementAccId,
          currency: "PLN",
          openingState: "known",
          openingBalanceMinor: 0n,
          openingBalanceOn: "2027-01-01",
        },
      ],
      transactions: [
        {
          id: linkedTxId,
          accountId: settlementAccId,
          bookedOn: "2027-06-10",
          amountMinor: 10_000n,
          status: "posted",
        },
      ],
      classifications: [
        {
          okiAccountId,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: [
            {
              group: "savings",
              article: "art. 26 ust. 1 pkt 1",
              source: "oki_terms",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              confirmed: true,
            },
          ],
        },
        {
          okiAccountId,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "settlement_receivable",
          evidence: [
            {
              group: "savings",
              article: "art. 26 ust. 1 pkt 1",
              source: "oki_terms",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              confirmed: true,
            },
          ],
        },
      ],
      cashEvents: [
        // Linked receivable booked on D (2027-06-10) with explicit settledOn = D+2 (2027-06-12)
        {
          id: "77777777-7777-4777-8777-7777777777c4",
          okiAccountId,
          portfolioId,
          eventKind: "receivable",
          eventDay: "2027-06-10",
          lastValuationDay: null,
          settledOn: "2027-06-12",
          cashKind: "settlement_receivable",
          currency: "PLN",
          amountMinor: 10_000n,
          plnMinor: 10_000n,
          fxRateDay: null,
          confirmed: true,
          transactionId: linkedTxId,
          transactionAccountId: settlementAccId,
          transactionBookedOn: "2027-06-10",
        },
        // Linked deposit whose account metadata drifted away from settlementAccId MUST NOT be counted as external cash
        {
          id: "88888888-8888-4888-8888-8888888888c4",
          okiAccountId,
          portfolioId,
          eventKind: "deposit",
          eventDay: "2027-06-10",
          lastValuationDay: null,
          settledOn: null,
          cashKind: "pln_cash",
          currency: "PLN",
          amountMinor: 50_000n,
          plnMinor: 50_000n,
          fxRateDay: null,
          confirmed: true,
          transactionId: driftedTxId,
          transactionAccountId: otherAccId,
          transactionBookedOn: "2027-06-10",
        },
      ],
    });

    const savOn = (day: Day) =>
      res.days.find((d) => d.day === day && d.group === "savings")?.minor;
    expect(savOn("2027-06-10")).toBe(10_000n);
    expect(savOn("2027-06-11")).toBe(10_000n);
    expect(savOn("2027-06-12")).toBe(10_000n);
  });

  it("I4: standalone unconfirmed or out-of-range classification MUST NOT grant affirmative source coverage (emits MISSING_OKI_SOURCE_COVERAGE, minor=null)", () => {
    const okiAccountId = "11111111-1111-4111-8111-1111111111i4";
    const portfolioId = "22222222-2222-4222-8222-2222222222i4";
    const taxpayerId = "99999999-9999-4999-8999-9999999999i4";

    const unconfirmedRes = reconstructOkiDays({
      from: "2027-06-10",
      to: "2027-06-10",
      accounts: [
        {
          okiAccountId,
          portfolioId,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      classifications: [
        {
          okiAccountId,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: [
            {
              group: "savings",
              article: "art. 26 ust. 1 pkt 1",
              source: "draft_unconfirmed",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              confirmed: false,
            },
          ],
        },
      ],
    });
    expect(unconfirmedRes.days).toHaveLength(1);
    expect(unconfirmedRes.days[0]!.minor).toBeNull();
    expect(unconfirmedRes.days[0]!.missing).toContain(
      "MISSING_OKI_SOURCE_COVERAGE",
    );

    // Out-of-range confirmed classification (covers July only, NOT June 10)
    const outOfRangeRes = reconstructOkiDays({
      from: "2027-06-10",
      to: "2027-06-10",
      accounts: [
        {
          okiAccountId,
          portfolioId,
          taxpayerId,
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      classifications: [
        {
          okiAccountId,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "pln_cash",
          evidence: [
            {
              group: "savings",
              article: "art. 26 ust. 1 pkt 1",
              source: "july_only",
              valid: { from: "2027-07-01", to: "2027-08-01" },
              confirmed: true,
            },
          ],
        },
      ],
    });
    expect(outOfRangeRes.days).toHaveLength(1);
    expect(outOfRangeRes.days[0]!.minor).toBeNull();
    expect(outOfRangeRes.days[0]!.missing).toContain(
      "MISSING_OKI_SOURCE_COVERAGE",
    );
  });

  it("I6(b): conflicting overlapping/equal-start valuation specs fail closed deterministically independent of input order, while identical duplicates deduplicate", () => {
    const okiAccountId = "11111111-1111-4111-8111-1111111111i6";
    const portfolioId = "22222222-2222-4222-8222-2222222222i6";
    const instId = "33333333-3333-4333-8333-3333333333i6";
    const taxpayerId = "99999999-9999-4999-8999-9999999999i6";

    const specA = {
      okiAccountId,
      instrumentId: instId,
      validFrom: "2027-06-01" as Day,
      validTo: null,
      basis: "issue_price" as const,
      issuePriceMinor: 5_000n,
      issueOn: "2027-06-01" as Day,
      currency: "PLN" as const,
    };
    const specB = {
      okiAccountId,
      instrumentId: instId,
      validFrom: "2027-06-01" as Day,
      validTo: null,
      basis: "issue_price" as const,
      issuePriceMinor: 7_500n,
      issueOn: "2027-06-01" as Day,
      currency: "PLN" as const,
    };

    const runWithSpecs = (specs: Array<typeof specA>) =>
      reconstructOkiDays({
        from: "2027-06-05",
        to: "2027-06-05",
        accounts: [
          {
            okiAccountId,
            portfolioId,
            taxpayerId,
            opened: "2027-01-01",
            closed: null,
            fundException: false,
            settlementAccountId: null,
          },
        ],
        instruments: [
          {
            id: instId,
            symbol: "UNLISTED-X",
            kind: "equity",
            currency: "PLN",
            scale: 0,
            mic: null,
            isin: null,
          },
        ],
        brokerTrades: [
          {
            id: "44444444-4444-4444-8444-4444444444i6",
            portfolioId,
            instrumentId: instId,
            kind: "buy",
            occurredAt: "2027-06-02T10:00:00Z",
            occurredDay: "2027-06-02",
            sequence: 1,
            quantity: { atoms: 2n, scale: 0 },
            status: "active",
          },
        ],
        classifications: [
          {
            okiAccountId,
            instrumentId: instId,
            bondPositionId: null,
            cashKind: null,
            evidence: [
              {
                group: "investment",
                article: "art. 26 ust. 1 pkt 2",
                source: "oki_terms",
                valid: { from: "2027-01-01", to: "2028-01-01" },
                confirmed: true,
              },
            ],
          },
        ],
        instrumentSpecs: specs,
      });

    const ab = runWithSpecs([specA, specB]);
    const ba = runWithSpecs([specB, specA]);
    expect(ab.days).toEqual(ba.days);
    expect(ab.components).toEqual(ba.components);
    expect(ab.components[0]!.minor).toBeNull();
    expect(ab.components[0]!.missing).toContain(
      "CONFLICTING_OKI_VALUATION_SPEC",
    );

    // Identical duplicate specs deduplicate cleanly
    const dup = runWithSpecs([specA, { ...specA }]);
    expect(dup.components[0]!.minor).toBe(10_000n);
    expect(dup.components[0]!.missing).toEqual([]);
  });

  it("I7: non-PLN settlement_receivable cannot receive PLN savings exemption (downgraded to non_exempt)", () => {
    const okiAccountId = "11111111-1111-4111-8111-1111111111i7";
    const portfolioId = "22222222-2222-4222-8222-2222222222i7";
    const res = reconstructOkiDays({
      from: "2027-06-15",
      to: "2027-06-15",
      accounts: [
        {
          okiAccountId,
          portfolioId,
          taxpayerId: "99999999-9999-4999-8999-9999999999i7",
          opened: "2027-01-01",
          closed: null,
          fundException: false,
          settlementAccountId: null,
        },
      ],
      classifications: [
        {
          okiAccountId,
          instrumentId: null,
          bondPositionId: null,
          cashKind: "settlement_receivable",
          evidence: [
            {
              group: "savings",
              article: "art. 26 ust. 1 pkt 1",
              source: "oki_terms",
              valid: { from: "2027-01-01", to: "2028-01-01" },
              confirmed: true,
            },
          ],
        },
      ],
      cashEvents: [
        {
          id: "77777777-7777-4777-8777-7777777777i7",
          okiAccountId,
          portfolioId,
          eventKind: "receivable",
          eventDay: "2027-06-15",
          lastValuationDay: null,
          settledOn: "2027-06-17",
          cashKind: "settlement_receivable",
          currency: "USD",
          amountMinor: 10_000n,
          plnMinor: 40_000n,
          fxRateDay: "2027-06-14",
          confirmed: true,
          transactionAccountId: null,
          transactionBookedOn: null,
        },
      ],
      taxFxQuotes: [
        {
          from: "USD",
          to: "PLN",
          effectiveDay: "2027-06-14",
          value: { n: 4n, d: 1n },
          basis: "fixing",
          source: "nbp:table_a",
          at: "2027-06-14T12:00:00Z",
        },
      ],
    });
    expect(
      res.days.find((d) => d.day === "2027-06-15" && d.group === "savings")
        ?.minor,
    ).toBe(0n);
    expect(
      res.days.find((d) => d.day === "2027-06-15" && d.group === "non_exempt")
        ?.minor,
    ).toBe(40_000n);
  });
});

interface TestUser {
  readonly userId: Id;
  readonly email: string;
  readonly workspaceId: Id;
  readonly cookieHeader: string;
  readonly csrfToken: string;
}

describe("M3v2-13 · OKI daily generation, backfill/publish, events API, rollback blocker, dataHealth, and export/restore (PG + HTTP)", () => {
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let workerPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let app: Awaited<ReturnType<typeof buildServer>>;
  const origin = "http://localhost:3000";
  const keyring = createKeyring({
    activeVersion: 1,
    keys: { 1: crypto.randomBytes(32) },
    authKey: crypto.randomBytes(32),
  });

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let outsiderD: TestUser;
  let householdWsId: Id;
  let ownerPrivateScope: Scope;
  let sharedScope: Scope;

  const signUp = async (name: string): Promise<TestUser> => {
    const email = `${name.toLowerCase().replace(/\s+/g, ".")}.${crypto.randomUUID().slice(0, 8)}@example.com`;
    const password = `Tr3s!${crypto.randomUUID().slice(0, 12)}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { email, password, name },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

    const wsRes = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(wsRes.statusCode).toBe(200);
    const wsList = wsRes.json() as {
      activeWorkspaceId: string;
      workspaces: Array<{ id: string }>;
    };
    const personalWsId = wsList.activeWorkspaceId ?? wsList.workspaces[0]!.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;
    return {
      userId,
      email,
      workspaceId: personalWsId,
      cookieHeader: toCookieHeader(jar),
      csrfToken,
    };
  };

  const writeHeaders = (
    user: TestUser,
    workspaceId: Id = householdWsId,
    idempKey = `oki13-${crypto.randomUUID()}`,
  ) => ({
    origin,
    cookie: user.cookieHeader,
    "x-csrf-token": user.csrfToken,
    "x-workspace-id": workspaceId,
    "idempotency-key": idempKey,
  });

  const readHeaders = (user: TestUser, workspaceId: Id = householdWsId) => ({
    cookie: user.cookieHeader,
    "x-workspace-id": workspaceId,
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    await migrate({ connectionString: freshUrl });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"], freshUrl);
    const bootstrapUrl = await db.createRestrictedLoginUrl(
      ["tresorium_bootstrap"],
      freshUrl,
    );
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"], freshUrl);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"], freshUrl);

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    authPool = db.createPool(authUrl);
    auditPool = db.createPool(auditUrl);

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      workerPool,
      verifyMigrations: true,
      rateLimit: false,
      keyring,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
      fxOptions: {
        country: "PL",
        nbpProvider: {
          async spot() {
            throw new Error("spot unused");
          },
          async history(instrument, currency, from, to) {
            if (instrument === "USD" && currency === "PLN") {
              const all = [
                {
                  instrument: "USD/PLN",
                  currency: "PLN",
                  value: { n: 4n, d: 1n },
                  at: "2027-06-03T12:00:00.000Z",
                  effectiveDay: "2027-06-03",
                  source: "nbp:table_a",
                  basis: "fixing" as const,
                  tableNumber: "105/A/NBP/2027",
                },
                {
                  instrument: "USD/PLN",
                  currency: "PLN",
                  value: { n: 9n, d: 2n },
                  at: "2027-06-04T12:00:00.000Z",
                  effectiveDay: "2027-06-04",
                  source: "nbp:table_a",
                  basis: "fixing" as const,
                  tableNumber: "106/A/NBP/2027",
                },
              ];
              return all.filter((q) => q.effectiveDay >= from && q.effectiveDay <= to);
            }
            return [];
          },
        },
      },
    });
    await app.ready();

    ownerA = await signUp("Owner Alpha");
    memberB = await signUp("Member Beta");
    viewerC = await signUp("Viewer Gamma");
    outsiderD = await signUp("Outsider Delta");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "OKI Daily Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    householdWsId = hh.workspace.id;

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household","data_health"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [householdWsId],
    );

    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [outsiderD.workspaceId],
    );

    const ownerCtx: Ctx = {
      workspace_id: householdWsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    const invBToken = await invite(ownerCtx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invBToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const invCToken = await invite(ownerCtx, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invCToken, {
      bootstrapDb: bootstrapPool,
      authPool,
      auditDb: auditPool,
    });

    const scopeRes = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [householdWsId],
    );
    const privRow = scopeRes.rows.find(
      (s) => s.visibility === "private" && s.owner_user_id === ownerA.userId,
    )!;
    const sharedRow = scopeRes.rows.find((s) => s.visibility === "shared")!;
    ownerPrivateScope = {
      workspace_id: privRow.workspace_id,
      scope_id: privRow.id,
      owner_user_id: privRow.owner_user_id,
      visibility: privRow.visibility,
    };
    sharedScope = {
      workspace_id: sharedRow.workspace_id,
      scope_id: sharedRow.id,
      owner_user_id: sharedRow.owner_user_id,
      visibility: sharedRow.visibility,
    };
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("stages & publishes OKI daily rows in M3 generation, separates closed Saturday from Monday outage, preserves M3 wealth_days totals, blocks publish on concurrent OKI/epoch changes, supports resume & incremental correction, exposes POST /oki/:id/events + rollback blocker + dataHealth + export/restore", async () => {
    const ownerCtx: Ctx = {
      workspace_id: householdWsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    // 1. Create a private OKI brokerage portfolio + an instrument + a buy trade on 2027-05-28
    const createPortfolioRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "OKI Daily GPW",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        brokerName: "DM BOSSA",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "DM BOSSA",
          accountForm: "brokerage",
          openedOn: "2027-05-28",
          fundException: false,
        },
      },
    });
    expect(createPortfolioRes.statusCode).toBe(201);
    const createdPortfolio = (
      createPortfolioRes.json() as { portfolio: { id: string; revision: string } }
    ).portfolio;
    const portfolioId = createdPortfolio.id;
    const portfolioRevision = createdPortfolio.revision;

    // Resolve okiAccountId
    const okiAccRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${portfolioId}`,
      headers: readHeaders(ownerA),
    });
    expect(okiAccRes.statusCode).toBe(200);
    const okiAccountId = (
      okiAccRes.json() as { account: { id: string } }
    ).account.id;

    // Seed instrument + buy trade (1 share of PKO on XWAR)
    const instRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES ('PLPKO0000016', 'XWAR', 'PKO', 'PKO BP S.A.', 'equity', 'PLN', 8)
       RETURNING id`,
    );
    const instrumentId = instRes.rows[0]!.id;

    await withScope(
      ownerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, 'buy', '2027-05-28T10:00:00Z', 0, '2027-05-28',
             100000000, 8, 10000, 'PLN', 0, NULL, 'active'
           )`,
          [
            ownerPrivateScope.workspace_id,
            ownerPrivateScope.scope_id,
            ownerPrivateScope.owner_user_id,
            portfolioId,
            instrumentId,
          ],
        );
      },
      { pool: appPool },
    );

    // Classify PKO as confirmed 'investment' per art. 26
    const clsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiAccountId}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "instrument", instrumentId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "gpw_regulated_market",
        validFrom: "2027-05-01",
        confirmed: true,
      },
    });
    expect(clsRes.statusCode).toBe(200);

    // Seed raw EOD quotes for 2027-05-28..2027-06-04 (100.00 PLN = 10000n),
    // leaving 2027-06-05 (Sat) & 2027-06-06 (Sun) closed and 2027-06-07 (Mon) MISSING (outage)!
    const quoteDays: Day[] = [
      "2027-05-28",
      "2027-05-31",
      "2027-06-01",
      "2027-06-02",
      "2027-06-03",
      "2027-06-04",
    ];
    for (const qd of quoteDays) {
      await workerPool.query(
        `INSERT INTO public.market_quotes (
           source, license_tier, instrument, mic, currency, effective_day,
           quoted_at, basis, interval, value_n, value_d, revision, is_current
         )
         VALUES ('manual_csv', 'user_supplied', 'equity:XWAR:PKO', 'XWAR', 'PLN', $1::date,
                 ($1::text || 'T17:05:00Z')::timestamptz, 'raw', '1day', 100, 1, 1, true)`,
        [qd],
      );
    }

    // 2. Compare M3 wealth_days totals before/after (must be identical to pure reconstructDailyNetWorth!)
    const beforePure = reconstructDailyNetWorth({
      from: "2027-05-28",
      to: "2027-06-07",
      baseCurrency: "PLN",
      instruments: [
        {
          id: instrumentId,
          symbol: "PKO",
          mic: "XWAR",
          isin: "PLPKO0000016",
          kind: "equity",
          currency: "PLN",
          scale: 8,
        },
      ],
      brokerTrades: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          portfolioId,
          instrumentId,
          kind: "buy",
          occurredAt: "2027-05-28T10:00:00.000Z",
          occurredDay: "2027-05-28",
          quantity: { atoms: 100_000_000n, scale: 8 },
        },
      ],
      quotes: quoteDays.map((qd) => ({
        instrument: "equity:XWAR:PKO",
        currency: "PLN",
        effectiveDay: qd,
        value: { n: 100n, d: 1n },
        basis: "raw" as const,
        mic: "XWAR",
      })),
    });
    const beforeTotals = beforePure.map((p) => ({ day: p.day, total: p.total }));

    // 3. Monthly atomic staging + crash interruption & resumability!
    let interruptedOnce = false;
    let firstAttemptRunId: Id | null = null;
    await expect(
      backfill(ownerCtx, ownerPrivateScope, "2027-05-28", "2027-06-07", {
        pool: appPool,
        keepRunningOnError: true,
        onBeforeMonthChunk: (ym, runId) => {
          if (ym === "2027-06" && !interruptedOnce) {
            interruptedOnce = true;
            firstAttemptRunId = runId;
            throw new Error("SIMULATED_MONTH_CHUNK_CRASH");
          }
        },
      }),
    ).rejects.toThrow("SIMULATED_MONTH_CHUNK_CRASH");
    expect(firstAttemptRunId).toBeTruthy();

    // Verify May chunk committed atomically and June chunk has 0 rows
    const midCheck = await withScope(
      ownerCtx,
      async (tx) => {
        const mayRes = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.oki_days
           WHERE run_id = $1::uuid AND day < '2027-06-01'::date`,
          [firstAttemptRunId],
        );
        const juneRes = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.oki_days
           WHERE run_id = $1::uuid AND day >= '2027-06-01'::date`,
          [firstAttemptRunId],
        );
        return { may: mayRes.rows[0]!.cnt, june: juneRes.rows[0]!.cnt };
      },
      { pool: appPool },
    );
    expect(midCheck.may).toBeGreaterThan(0);
    expect(midCheck.june).toBe(0);

    // Resume backfill -> reuses exact same runId and completes cleanly!
    const resumedRunId = await backfill(
      ownerCtx,
      ownerPrivateScope,
      "2027-05-28",
      "2027-06-07",
      { pool: appPool },
    );
    expect(resumedRunId).toBe(firstAttemptRunId);

    // Publish run
    await publish(resumedRunId, { ctx: ownerCtx, pool: appPool });

    // Verify M3 wealth_days totals preserved identically!
    const afterTotals = await withScope(
      ownerCtx,
      async (tx) => {
        const res = await tx.client.query<{ day: string; total_minor: string }>(
          `SELECT day::text AS day, total_minor::text AS total_minor
           FROM public.wealth_days
           WHERE run_id = $1::uuid
           ORDER BY day ASC`,
          [resumedRunId],
        );
        return res.rows.map((r) => ({
          day: r.day,
          total: BigInt(r.total_minor),
        }));
      },
      { pool: appPool },
    );
    expect(afterTotals).toEqual(beforeTotals);

    // 4. Verify readOkiDays contract: Friday 10000n, closed Saturday 10000n (sourceDay=Friday), open Monday null!
    const okiDays = await withScope(
      ownerCtx,
      async (tx) => readOkiDays(tx, portfolioId, 2027),
      { pool: appPool },
    );
    const fri = okiDays.find(
      (d) => d.day === "2027-06-04" && d.group === "investment",
    );
    const sat = okiDays.find(
      (d) => d.day === "2027-06-05" && d.group === "investment",
    );
    const mon = okiDays.find(
      (d) => d.day === "2027-06-07" && d.group === "investment",
    );
    expect(fri).toEqual({
      portfolioId,
      day: "2027-06-04",
      group: "investment",
      minor: 10_000n,
      sourceDay: "2027-06-04",
      missing: [],
    });
    expect(sat).toEqual({
      portfolioId,
      day: "2027-06-05",
      group: "investment",
      minor: 10_000n,
      sourceDay: "2027-06-04",
      missing: [],
    });
    expect(mon).toBeDefined();
    expect(mon!.minor).toBeNull();
    expect(mon!.sourceDay).toBeNull();
    expect(mon!.missing.length).toBeGreaterThan(0);

    // 5. Verify dataHealth reports OKI daily outage cleanly
    const health = await withScope(
      ownerCtx,
      async (tx) =>
        getDataHealth(tx, "mine", { from: "2027-06-01", to: "2027-06-10" }),
      { pool: appPool },
    );
    expect(
      health.value.some(
        (issue) =>
          issue.code === "VALUATION_GAP" &&
          issue.resourceId === portfolioId &&
          issue.params.gapKind === "oki_daily_valuation",
      ),
    ).toBe(true);

    // 6. Test POST /api/v1/oki/:id/events (USD event via NBP D-1 tax FX + permissions + rollback blocker!)
    // Viewer -> 403, outsider/member on private OKI -> 404
    const viewerEventRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiAccountId}/events`,
      headers: writeHeaders(viewerC),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-04",
        currency: "PLN",
        amountMinor: "50000",
        source: "viewer_attempt",
      },
    });
    expect(viewerEventRes.statusCode).toBe(403);

    const memberPrivateEventRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiAccountId}/events`,
      headers: writeHeaders(memberB),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-04",
        currency: "PLN",
        amountMinor: "50000",
        source: "member_cross_scope",
      },
    });
    expect(memberPrivateEventRes.statusCode).toBe(404);

    // Seed a USD settlement cash account bound to the OKI portfolio + posted transaction to verify rollback blocker & 1x cash valuation
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA),
      payload: {
        name: "OKI USD Settlement",
        kind: "checking",
        currency: "USD",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2027-05-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const fundingAccountId = (
      accRes.json() as { account: { id: string } }
    ).account.id;

    const bindSettlementRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${portfolioId}`,
      headers: writeHeaders(ownerA),
      payload: {
        revision: portfolioRevision,
        settlementAccountId: fundingAccountId,
      },
    });
    expect(bindSettlementRes.statusCode).toBe(200);

    // Seed NBP Table A USD/PLN fixing for 2027-06-04 (Fri) so Sat/Sun/Mon D-1 fixing resolves cleanly
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day,
         quoted_at, basis, interval, value_n, value_d, revision, is_current
       )
       VALUES ('nbp:table_a', 'open_government', 'USD/PLN', '', 'PLN', '2027-06-04'::date,
               '2027-06-04T12:00:00Z'::timestamptz, 'fixing', '1day', 4, 1, 1, true)
       ON CONFLICT DO NOTHING`,
    );

    const txCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA),
      payload: {
        accountId: fundingAccountId,
        bookedOn: "2027-06-04",
        amountMinor: "10000",
        payee: "DM BOSSA OKI",
        title: "Deposit to OKI",
      },
    });
    expect(txCreateRes.statusCode).toBe(201);
    const linkedTxId = (
      txCreateRes.json() as { transaction: { id: string } }
    ).transaction.id;

    // Classify foreign_cash as non_exempt (Art. 26 forbids classifying foreign cash as savings)
    const foreignCashClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiAccountId}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "cash", cashKind: "foreign_cash" },
        group: "non_exempt",
        article: "art. 26 ust. 1 pkt 3",
        source: "oki_terms",
        validFrom: "2027-05-01",
        confirmed: true,
      },
    });
    expect(foreignCashClsRes.statusCode).toBe(200);

    // Stage a run BEFORE creating a concurrent OKI cash event -> publish MUST block with STALE_SOURCE_REVISION!
    const stagedBeforeEvent = await backfill(
      ownerCtx,
      ownerPrivateScope,
      "2027-05-28",
      "2027-06-07",
      { pool: appPool },
    );

    const postEventRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiAccountId}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-04",
        cashKind: "foreign_cash",
        currency: "USD",
        amountMinor: "10000", // 100.00 USD -> NBP D-1 (2027-06-03 = 4.0000) -> 40000n PLN!
        transactionId: linkedTxId,
        confirmed: true,
        source: "broker_deposit_confirmation",
      },
    });
    expect(postEventRes.statusCode).toBe(201);
    const createdEvent = (
      postEventRes.json() as {
        event: { id: string; plnMinor: string | null; fxRateDay: string | null };
      }
    ).event;
    expect(createdEvent.fxRateDay).toBe("2027-06-03");
    expect(createdEvent.plnMinor).toBe("40000");

    // Concurrent OKI cash event invalidates staged run's source_revision!
    await expect(
      publish(stagedBeforeEvent, { ctx: ownerCtx, pool: appPool }),
    ).rejects.toMatchObject({ code: "STALE_SOURCE_REVISION" });

    // Rollback blocker detects linked transaction in oki_cash_events!
    const blockerMap = await withScope(
      ownerCtx,
      async (tx) => blockers(tx, [linkedTxId]),
      { pool: appPool },
    );
    expect(blockerMap.get(linkedTxId)).toContain("LINKED_OKI_CASH_EVENT");

    // 7. Incremental correction from earliestDirtyDay='2027-06-04' preserves earlier May days!
    const incrementalRunId = await backfill(
      ownerCtx,
      ownerPrivateScope,
      "2027-05-28",
      "2027-06-07",
      {
        pool: appPool,
        earliestDirtyDay: "2027-06-04",
      },
    );
    await publish(incrementalRunId, { ctx: ownerCtx, pool: appPool });

    const afterIncremental = await withScope(
      ownerCtx,
      async (tx) => readOkiDays(tx, portfolioId, 2027),
      { pool: appPool },
    );
    // Earlier portion (2027-05-28..2027-06-03) preserved identically
    expect(
      afterIncremental.find(
        (d) => d.day === "2027-05-28" && d.group === "investment",
      )?.minor,
    ).toBe(10_000n);
    // From 2027-06-04 onward: foreign USD deposit valued ONCE via NBP D-1 tax FX appears in non_exempt (40,000n, NOT 80,000n!)
    expect(
      afterIncremental.find(
        (d) => d.day === "2027-06-04" && d.group === "non_exempt",
      )?.minor,
    ).toBe(40_000n);

    // 8. Membership epoch bump blocks publish()!
    const stagedBeforeEpoch = await backfill(
      ownerCtx,
      ownerPrivateScope,
      "2027-05-28",
      "2027-06-07",
      { pool: appPool },
    );
    await adminPool.query(
      `UPDATE public.memberships SET epoch = epoch + 1
       WHERE workspace_id = $1::uuid AND user_id = $2::uuid`,
      [householdWsId, ownerA.userId],
    );
    await expect(
      publish(stagedBeforeEpoch, { ctx: ownerCtx, pool: appPool }),
    ).rejects.toMatchObject({ code: "STALE_MEMBERSHIP_EPOCH" });

    // 9. Standalone stageOkiDays contract check on a fresh running valuation_run
    await withScope(
      ownerCtx,
      async (tx) => {
        const manualRunId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.valuation_runs (
             id, workspace_id, scope_id, owner_user_id, visibility,
             generation, state, base_currency, from_day, to_day,
             source_revision, membership_epoch, missing_count, missing_summary, is_active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             999, 'running', 'PLN', '2027-06-04', '2027-06-05',
             'manual-stage-test', 2, 0, '[]'::jsonb, false
           )`,
          [
            manualRunId,
            ownerPrivateScope.workspace_id,
            ownerPrivateScope.scope_id,
            ownerPrivateScope.owner_user_id,
          ],
        );
        await stageOkiDays(tx, manualRunId, [
          {
            portfolioId,
            day: "2027-06-04",
            group: "investment",
            minor: 10_000n,
            sourceDay: "2027-06-04",
            missing: [],
          },
          {
            portfolioId,
            day: "2027-06-05",
            group: "investment",
            minor: 10_000n,
            sourceDay: "2027-06-04",
            missing: [],
          },
        ]);
        const cntRes = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.oki_days WHERE run_id = $1::uuid`,
          [manualRunId],
        );
        expect(cntRes.rows[0]!.cnt).toBe(2);
      },
      { pool: appPool },
    );

    // 10. GET /api/v1/oki/:id/days HTTP route + scope isolation (outsider gets 404)
    const getDaysRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${okiAccountId}/days?year=2027&includeComponents=true`,
      headers: readHeaders(ownerA),
    });
    expect(getDaysRes.statusCode).toBe(200);
    const daysBody = getDaysRes.json() as {
      year: number;
      outageCount: number;
      days: Array<{ day: string; group: string; minor: string | null }>;
      events: Array<{ id: string }>;
    };
    expect(daysBody.year).toBe(2027);
    expect(daysBody.outageCount).toBeGreaterThan(0);
    expect(daysBody.events.some((e) => e.id === createdEvent.id)).toBe(true);

    const memberPrivateDaysRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${okiAccountId}/days?year=2027`,
      headers: readHeaders(memberB),
    });
    expect(memberPrivateDaysRes.statusCode).toBe(404);

    const outsiderDaysRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${okiAccountId}/days?year=2027`,
      headers: readHeaders(outsiderD, outsiderD.workspaceId),
    });
    expect(outsiderDaysRes.statusCode).toBe(404);

    // 11. Export & Restore round-trip of oki_cash_events, oki_day_components, and oki_days
    const zipBytes = await collectAsyncIterable(
      exportAll(ownerCtx, {
        view: "mine",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      }),
    );

    const targetWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "OKI Restored Household",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const targetCtx: Ctx = {
      workspace_id: targetWs.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };

    const plan = await planRestore(targetCtx, zipBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    expect(plan.counts.oki_cash_events).toBe(1);
    expect(plan.counts.oki_days).toBeGreaterThan(0);
    expect(plan.counts.oki_day_components).toBeGreaterThan(0);

    await withScope(
      targetCtx,
      async (tx) => {
        await restoreArchive(tx, targetCtx, zipBytes, plan.digest, {
          includePrivate: true,
          includeShared: false,
          keyring,
        });
      },
      { pool: appPool },
    );

    const restoredCheck = await withScope(
      targetCtx,
      async (tx) => {
        const evRes = await tx.client.query<{
          id: string;
          portfolio_id: string;
          transaction_id: string | null;
          pln_minor: string | null;
        }>(
          `SELECT id, portfolio_id, transaction_id, pln_minor::text AS pln_minor
           FROM public.oki_cash_events`,
        );
        const restoredPortfolioId = evRes.rows[0]!.portfolio_id;
        const restoredDays = await readOkiDays(tx, restoredPortfolioId, 2027);
        return { event: evRes.rows[0]!, restoredDays };
      },
      { pool: appPool },
    );
    // Table-scoped UUID remapping verified
    expect(restoredCheck.event.id).not.toBe(createdEvent.id);
    expect(restoredCheck.event.portfolio_id).not.toBe(portfolioId);
    expect(restoredCheck.event.transaction_id).not.toBe(linkedTxId);
    expect(restoredCheck.event.pln_minor).toBe("40000");
    expect(
      restoredCheck.restoredDays.find(
        (d) => d.day === "2027-06-05" && d.group === "investment",
      )?.minor,
    ).toBe(10_000n);
    expect(
      restoredCheck.restoredDays.find(
        (d) => d.day === "2027-06-07" && d.group === "investment",
      )?.minor,
    ).toBeNull();
  }, 120_000);

  it("returns 409 DUPLICATE_OKI_EXTERNAL_REF on duplicate externalRef, validates cashKind/currency & transfer lastValuationDay, and cleanly recalculates after shortening closed_on earlier than earliestDirtyDay", async () => {
    const ownerCtx: Ctx = {
      workspace_id: householdWsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    // Create a dedicated private OKI brokerage portfolio for conflict + closed_on regression tests
    const createRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA),
      payload: {
        name: "OKI Events & Close Date",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        brokerName: "XTB",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-05-28",
          fundException: false,
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const portId = (createRes.json() as { portfolio: { id: string } }).portfolio.id;

    const accRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${portId}`,
      headers: readHeaders(ownerA),
    });
    expect(accRes.statusCode).toBe(200);
    const accDetail = (
      accRes.json() as { account: { id: string; revision: string } }
    ).account;

    // 1. Validation checks: transfer_in without lastValuationDay -> 422; PLN with foreign_cash -> 422; USD with pln_cash -> 422; receivable with pln_cash -> 422
    const missingCutoverRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "transfer_in",
        eventDay: "2027-06-04",
        currency: "PLN",
        amountMinor: "10000",
        source: "transfer_confirmation",
      },
    });
    expect(missingCutoverRes.statusCode).toBe(422);

    const plnForeignKindRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-04",
        cashKind: "foreign_cash",
        currency: "PLN",
        amountMinor: "10000",
        source: "mismatch_test",
      },
    });
    expect(plnForeignKindRes.statusCode).toBe(422);

    const usdPlnKindRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-04",
        cashKind: "pln_cash",
        currency: "USD",
        amountMinor: "10000",
        source: "mismatch_test",
      },
    });
    expect(usdPlnKindRes.statusCode).toBe(422);

    const recBadKindRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "receivable",
        eventDay: "2027-06-04",
        cashKind: "pln_cash",
        currency: "PLN",
        amountMinor: "10000",
        source: "mismatch_test",
      },
    });
    expect(recBadKindRes.statusCode).toBe(422);

    // 2. Duplicate externalRef -> 409 DUPLICATE_OKI_EXTERNAL_REF (NOT 500!)
    const firstExtRefRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-05-29",
        cashKind: "pln_cash",
        currency: "PLN",
        amountMinor: "50000",
        source: "xtb_statement",
        externalRef: "xtb-dep-2027-001",
      },
    });
    expect(firstExtRefRes.statusCode).toBe(201);

    const dupExtRefRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${accDetail.id}/events`,
      headers: writeHeaders(ownerA), // fresh idempotency-key
      payload: {
        eventKind: "deposit",
        eventDay: "2027-05-29",
        cashKind: "pln_cash",
        currency: "PLN",
        amountMinor: "50000",
        source: "xtb_statement",
        externalRef: "xtb-dep-2027-001",
      },
    });
    expect(dupExtRefRes.statusCode).toBe(409);
    expect((dupExtRefRes.json() as { code: string }).code).toBe(
      "DUPLICATE_OKI_EXTERNAL_REF",
    );

    // 3. Publish full range 2027-05-28..2027-06-07, then shorten closed_on to 2027-06-02 (< earliestDirtyDay 2027-06-04)
    //    and verify recalculateScopeWealthFromDay succeeds cleanly with ZERO rows after 2027-06-02!
    const clsPlnRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${accDetail.id}/classification`,
      headers: writeHeaders(ownerA),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "oki_terms",
        validFrom: "2027-05-01",
        confirmed: true,
      },
    });
    expect(clsPlnRes.statusCode).toBe(200);

    const fullRunId = await backfill(
      ownerCtx,
      ownerPrivateScope,
      "2027-05-28",
      "2027-06-07",
      { pool: appPool },
    );
    await publish(fullRunId, { ctx: ownerCtx, pool: appPool });

    const beforeShorten = await withScope(
      ownerCtx,
      async (tx) => readOkiDays(tx, portId, 2027),
      { pool: appPool },
    );
    expect(beforeShorten.some((d) => d.day === "2027-06-05")).toBe(true);

    const patchCloseRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/oki/accounts/${accDetail.id}`,
      headers: writeHeaders(ownerA),
      payload: {
        closedOn: "2027-06-02",
        revision: accDetail.revision,
      },
    });
    expect(patchCloseRes.statusCode).toBe(200);

    const recalcRunIds = await withScope(
      ownerCtx,
      async (tx) =>
        recalculateScopeWealthFromDay(
          tx,
          ownerCtx,
          ownerPrivateScope,
          "2027-06-04",
        ),
      { pool: appPool },
    );
    expect(recalcRunIds.length).toBeGreaterThan(0);

    const afterShorten = await withScope(
      ownerCtx,
      async (tx) => {
        const days = await readOkiDays(tx, portId, 2027);
        const strayComps = await tx.client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM public.oki_day_components c
           JOIN public.valuation_runs r ON r.id = c.run_id
           WHERE c.portfolio_id = $1::uuid
             AND r.is_active = true
             AND c.day > '2027-06-02'::date`,
          [portId],
        );
        return { days, strayCompCount: strayComps.rows[0]!.cnt };
      },
      { pool: appPool },
    );
    expect(afterShorten.days.some((d) => d.day > "2027-06-02")).toBe(false);
    expect(afterShorten.strayCompCount).toBe(0);
    expect(
      afterShorten.days.find(
        (d) => d.day === "2027-06-02" && d.group === "savings",
      )?.minor,
    ).toBe(50_000n);
  }, 120_000);

  it("exports and restores a base_currency=EUR workspace with OKI EUR holdings/events (zero bond_positions) preserving non-inverted EUR/PLN NBP Table A tax FX with zero MISSING_TAX_FX outages", async () => {
    // 1. Create a base_currency='EUR' workspace with PL country pack & zero bond_positions
    const eurWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "OKI EUR Base Source",
        baseCurrency: "EUR",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const eurWsId = eurWs.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'EUR'
       WHERE id = $1::uuid`,
      [eurWsId],
    );

    const eurScopeRes = await adminPool.query<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      visibility: "private" | "shared";
    }>(
      `SELECT id, workspace_id, owner_user_id, visibility
       FROM public.scopes
       WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid`,
      [eurWsId, ownerA.userId],
    );
    const eurScopeRow = eurScopeRes.rows[0]!;
    const eurPrivateScope: Scope = {
      workspace_id: eurScopeRow.workspace_id,
      scope_id: eurScopeRow.id,
      owner_user_id: eurScopeRow.owner_user_id,
      visibility: eurScopeRow.visibility,
    };
    const eurOwnerCtx: Ctx = {
      workspace_id: eurWsId,
      user_id: ownerA.userId,
      role: "owner",
    };

    // Create private OKI brokerage portfolio in EUR (ZERO bond_positions!)
    const createPortRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, eurWsId),
      payload: {
        name: "OKI XETR EUR",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "etf",
        currency: "EUR",
        brokerName: "DM EUR",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "DM EUR",
          accountForm: "brokerage",
          openedOn: "2027-07-02",
          fundException: false,
        },
      },
    });
    expect(createPortRes.statusCode).toBe(201);
    const eurPortId = (
      createPortRes.json() as { portfolio: { id: string } }
    ).portfolio.id;

    const eurOkiAccRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/accounts/${eurPortId}`,
      headers: readHeaders(ownerA, eurWsId),
    });
    expect(eurOkiAccRes.statusCode).toBe(200);
    const eurOkiAccountId = (
      eurOkiAccRes.json() as { account: { id: string } }
    ).account.id;

    // Seed XETR EUR ETF + buy trade on 2027-07-02 (Friday)
    const eurInstRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES ('IE00B4L5Y983', 'XETR', 'IWDA', 'iShares Core MSCI World', 'etf', 'EUR', 8)
       RETURNING id`,
    );
    const eurInstId = eurInstRes.rows[0]!.id;

    await withScope(
      eurOwnerCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, 'buy', '2027-07-02T10:00:00Z', 0, '2027-07-02',
             100000000, 8, 10000, 'EUR', 0, NULL, 'active'
           )`,
          [
            eurPrivateScope.workspace_id,
            eurPrivateScope.scope_id,
            eurPrivateScope.owner_user_id,
            eurPortId,
            eurInstId,
          ],
        );
      },
      { pool: appPool },
    );

    // Seed redistributable EUR ETF quote + NBP Table A EUR/PLN fixing (4.30 PLN) on 2027-07-01 (D-1) & 2027-07-02
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, effective_day,
         quoted_at, basis, interval, value_n, value_d, revision, is_current
       )
       VALUES
         ('manual_csv', 'user_supplied', 'equity:XETR:IWDA', 'XETR', 'EUR', '2027-07-02'::date,
          '2027-07-02T17:30:00Z'::timestamptz, 'raw', '1day', 100, 1, 1, true),
         ('nbp:table_a', 'public_open', 'EUR/PLN', '', 'PLN', '2027-07-01'::date,
          '2027-07-01T12:00:00Z'::timestamptz, 'fixing', '1day', 43, 10, 1, true),
         ('nbp:table_a', 'public_open', 'EUR/PLN', '', 'PLN', '2027-07-02'::date,
          '2027-07-02T12:00:00Z'::timestamptz, 'fixing', '1day', 43, 10, 1, true)`,
    );

    // Classify IWDA as investment and foreign_cash as savings
    const clsIwda = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${eurOkiAccountId}/classification`,
      headers: writeHeaders(ownerA, eurWsId),
      payload: {
        target: { kind: "instrument", instrumentId: eurInstId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "xetra_regulated_market",
        validFrom: "2027-07-01",
        confirmed: true,
      },
    });
    expect(clsIwda.statusCode).toBe(200);

    const clsEurCash = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${eurOkiAccountId}/classification`,
      headers: writeHeaders(ownerA, eurWsId),
      payload: {
        target: { kind: "cash", cashKind: "foreign_cash" },
        group: "non_exempt",
        article: "art. 26 ust. 1 pkt 3",
        source: "oki_terms",
        validFrom: "2027-07-01",
        confirmed: true,
      },
    });
    expect(clsEurCash.statusCode).toBe(200);

    // Record a confirmed 50.00 EUR foreign_cash deposit on 2027-07-02 -> 215.00 PLN (21500n) via D-1 NBP 4.30!
    const eurDepositRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${eurOkiAccountId}/events`,
      headers: writeHeaders(ownerA, eurWsId),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-07-02",
        cashKind: "foreign_cash",
        currency: "EUR",
        amountMinor: "5000",
        source: "eur_broker_statement",
      },
    });
    expect(eurDepositRes.statusCode).toBe(201);
    expect(
      (eurDepositRes.json() as { event: { plnMinor: string | null } }).event
        .plnMinor,
    ).toBe("21500");

    // Backfill & publish source EUR workspace over 2027-07-02..2027-07-03 (Fri..Sat)
    const eurRunId = await backfill(
      eurOwnerCtx,
      eurPrivateScope,
      "2027-07-02",
      "2027-07-03",
      { pool: appPool },
    );
    await publish(eurRunId, { ctx: eurOwnerCtx, pool: appPool });

    const sourceDays = await withScope(
      eurOwnerCtx,
      async (tx) => readOkiDays(tx, eurPortId, 2027),
      { pool: appPool },
    );
    expect(
      sourceDays.find(
        (d) => d.day === "2027-07-02" && d.group === "investment",
      ),
    ).toEqual({
      portfolioId: eurPortId,
      day: "2027-07-02",
      group: "investment",
      minor: 43_000n,
      sourceDay: "2027-07-02",
      missing: [],
    });

    // Export the EUR workspace archive
    const eurZipBytes = await collectAsyncIterable(
      exportAll(eurOwnerCtx, {
        view: "mine",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      }),
    );

    // Delete EUR/PLN quotes for 2027-07-01..2027-07-02 from global market_quotes BEFORE restore
    // so restore MUST rely on exported permittedFxQuotes (proving export included PLN + restore did NOT drop EUR/PLN via baseCurrency inversion)!
    await adminPool.query(
      `DELETE FROM public.market_quotes
       WHERE source = 'nbp:table_a'
         AND instrument = 'EUR/PLN'
         AND effective_day IN ('2027-07-01'::date, '2027-07-02'::date)`,
    );

    const eurTargetWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "OKI EUR Base Restored",
        baseCurrency: "EUR",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const eurTargetCtx: Ctx = {
      workspace_id: eurTargetWs.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };

    const eurPlan = await planRestore(eurTargetCtx, eurZipBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    expect(eurPlan.counts.oki_accounts).toBe(1);
    expect(eurPlan.counts.oki_cash_events).toBe(1);

    await withScope(
      eurTargetCtx,
      async (tx) => {
        await restoreArchive(tx, eurTargetCtx, eurZipBytes, eurPlan.digest, {
          includePrivate: true,
          includeShared: false,
          keyring,
        });
      },
      { pool: appPool },
    );

    const restoredEur = await withScope(
      eurTargetCtx,
      async (tx) => {
        const portRes = await tx.client.query<{ portfolio_id: string }>(
          `SELECT portfolio_id FROM public.oki_accounts LIMIT 1`,
        );
        const restoredPortId = portRes.rows[0]!.portfolio_id;
        return readOkiDays(tx, restoredPortId, 2027);
      },
      { pool: appPool },
    );
    const restoredInvFri = restoredEur.find(
      (d) => d.day === "2027-07-02" && d.group === "investment",
    );
    const restoredNonExemptFri = restoredEur.find(
      (d) => d.day === "2027-07-02" && d.group === "non_exempt",
    );
    const restoredInvSat = restoredEur.find(
      (d) => d.day === "2027-07-03" && d.group === "investment",
    );
    expect(restoredInvFri?.minor).toBe(43_000n);
    expect(restoredInvFri?.missing).toEqual([]);
    expect(restoredNonExemptFri?.minor).toBe(21_500n);
    expect(restoredNonExemptFri?.missing).toEqual([]);
    expect(restoredInvSat?.minor).toBe(43_000n);
    expect(restoredInvSat?.sourceDay).toBe("2027-07-02");
    expect(restoredInvSat?.missing).toEqual([]);
    expect(
      restoredEur.some((d) =>
        d.missing.some((m) => m.includes("MISSING_TAX_FX:EUR/PLN")),
      ),
    ).toBe(false);
  }, 120_000);

  it("enforces C3 trade void/supersede guards, C4 settlement validation & shared settlement guard, I1 auto-recalculation, I2 raw fx_snapshot rejection, I4 unknown opening & group completeness, and I6 issue_price/linear_discount E2E + restore", async () => {
    const ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Pass1 Hardening E2E",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const wsId = ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [wsId],
    );
    const ctx: Ctx = { workspace_id: wsId, user_id: ownerA.userId, role: "owner" };
    const privRow = (
      await adminPool.query<{ workspace_id: Id; id: Id; owner_user_id: Id; visibility: "private" }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
         LIMIT 1`,
        [wsId, ownerA.userId],
      )
    ).rows[0]!;
    const privScope: Scope = {
      workspace_id: privRow.workspace_id,
      scope_id: privRow.id,
      owner_user_id: privRow.owner_user_id,
      visibility: "private",
    };

    // --- C4: Settlement account + linked deposit = exact 1x (1,000 PLN), validation, duplicate link, shared settlement rejection, and candidate listing ---
    const settPlnRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        name: "OKI PLN Settlement",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "0",
        openingBalanceOn: "2027-01-01",
      },
    });
    expect(settPlnRes.statusCode).toBe(201);
    const settPlnId = (settPlnRes.json() as { account: { id: Id } }).account.id;

    const otherPlnRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        name: "Other Checking PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "500000",
        openingBalanceOn: "2027-01-01",
      },
    });
    expect(otherPlnRes.statusCode).toBe(201);
    const otherPlnId = (otherPlnRes.json() as { account: { id: Id } }).account.id;

    const okiPort1Res = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        name: "OKI Main E2E",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        settlementAccountId: settPlnId,
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-06-01",
        },
      },
    });
    expect(okiPort1Res.statusCode).toBe(201);
    const okiPort1 = (
      okiPort1Res.json() as { portfolio: { id: Id; oki: { id: Id; revision: string } } }
    ).portfolio;

    // C4: Attempting to bind a 2nd OKI portfolio to the SAME settlement_account_id -> 409 OKI_SETTLEMENT_ACCOUNT_SHARED!
    const sharedCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        name: "OKI Shared Settlement Attempt",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        settlementAccountId: settPlnId,
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "BOSSA",
          accountForm: "brokerage",
          openedOn: "2027-06-01",
        },
      },
    });
    expect(sharedCreateRes.statusCode).toBe(409);
    expect((sharedCreateRes.json() as { code?: string }).code).toBe(
      "OKI_SETTLEMENT_ACCOUNT_SHARED",
    );

    // Post +100,000n (1,000 PLN) ordinary deposit on settPlnId, plus an unrelated tx on otherPlnId & a balance_adjustment tx
    const depTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        accountId: settPlnId,
        bookedOn: "2027-06-02",
        amountMinor: "100000",
        payee: "Self",
        title: "OKI Deposit 1000 PLN",
      },
    });
    expect(depTxRes.statusCode).toBe(201);
    const depTxId = (depTxRes.json() as { transaction: { id: Id } }).transaction.id;

    const otherTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        accountId: otherPlnId,
        bookedOn: "2027-06-02",
        amountMinor: "100000",
        payee: "Other",
        title: "Wrong account tx",
      },
    });
    expect(otherTxRes.statusCode).toBe(201);
    const otherTxId = (otherTxRes.json() as { transaction: { id: Id } }).transaction.id;

    // Insert a balance_adjustment tx on settPlnId to verify C4 rejects it
    const adjTxId = crypto.randomUUID();
    await withScope(
      ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.transactions (
             id, workspace_id, scope_id, owner_user_id, visibility,
             account_id, booked_on, amount_minor, currency, payee, title,
             source, status, posting_kind, adjustment_reason
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             $5::uuid, '2027-06-02'::date, 50000, 'PLN', 'Adj', 'Balance adjustment',
             'manual', 'posted', 'balance_adjustment', 'Reconcile cash'
           )`,
          [adjTxId, privScope.workspace_id, privScope.scope_id, ownerA.userId, settPlnId],
        );
      },
      { pool: appPool },
    );

    // Candidate settlement transactions endpoint lists ONLY unlinked ordinary posted txs on settPlnId
    const candBeforeRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${okiPort1.oki.id}/settlement-transactions`,
      headers: readHeaders(ownerA, wsId),
    });
    expect(candBeforeRes.statusCode).toBe(200);
    const candBefore = candBeforeRes.json() as {
      settlementAccountId: Id | null;
      transactions: Array<{ id: Id }>;
    };
    expect(candBefore.settlementAccountId).toBe(settPlnId);
    expect(candBefore.transactions.map((t) => t.id)).toEqual([depTxId]);

    // C4 invalid links -> 422 INVALID_OKI_TRANSACTION_LINK
    for (const badPayload of [
      // Wrong account
      { eventKind: "deposit", eventDay: "2027-06-02", currency: "PLN", amountMinor: "100000", transactionId: otherTxId, source: "bad_acct" },
      // Wrong currency
      { eventKind: "deposit", eventDay: "2027-06-02", currency: "USD", amountMinor: "100000", transactionId: depTxId, source: "bad_ccy" },
      // Wrong amount
      { eventKind: "deposit", eventDay: "2027-06-02", currency: "PLN", amountMinor: "90000", transactionId: depTxId, source: "bad_amt" },
      // Wrong sign (withdrawal expects negative tx, depTx is +100000)
      { eventKind: "withdrawal", eventDay: "2027-06-02", currency: "PLN", amountMinor: "100000", transactionId: depTxId, source: "bad_sign" },
      // balance_adjustment tx
      { eventKind: "deposit", eventDay: "2027-06-02", currency: "PLN", amountMinor: "50000", transactionId: adjTxId, source: "bad_adj" },
    ]) {
      const badLinkRes = await app.inject({
        method: "POST",
        url: `/api/v1/oki/${okiPort1.oki.id}/events`,
        headers: writeHeaders(ownerA, wsId),
        payload: badPayload,
      });
      expect(badLinkRes.statusCode).toBe(422);
      expect((badLinkRes.json() as { code?: string }).code).toBe(
        "INVALID_OKI_TRANSACTION_LINK",
      );
    }

    // Remove the synthetic balance_adjustment so settlement balance is purely +100,000n (1,000 PLN)
    await adminPool.query(`DELETE FROM public.transactions WHERE id = $1::uuid`, [adjTxId]);

    // Initial backfill & publish BEFORE classifying pln_cash (so 2027-06-02 cash starts unclassified!)
    const initRunId = await backfill(ctx, privScope, "2027-06-01", "2027-06-05", { pool: appPool });
    await publish(initRunId, { ctx, pool: appPool });

    // --- I1: Automatic recalculation on PUT /classification, POST /events, and PATCH /oki/accounts/:id ---
    const clsPlnCashRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPort1.oki.id}/classification`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "oki_terms",
        validFrom: "2027-06-01",
        confirmed: true,
      },
    });
    expect(clsPlnCashRes.statusCode).toBe(200);

    // Immediately after classification (NO manual backfill!), published oki_days must show 100,000n in savings!
    const daysAfterCls = await withScope(ctx, (tx) => readOkiDays(tx, okiPort1.id, 2027), { pool: appPool });
    expect(daysAfterCls.find((d) => d.day === "2027-06-02" && d.group === "savings")?.minor).toBe(100_000n);

    // Link deposit event to depTxId -> C4: still exact 100,000n (1,000 PLN, NO double-counting!) and I1 recalculates cleanly!
    const validLinkRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiPort1.oki.id}/events`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-02",
        currency: "PLN",
        amountMinor: "100000",
        transactionId: depTxId,
        source: "bank_confirm",
      },
    });
    expect(validLinkRes.statusCode).toBe(201);

    const daysAfterLink = await withScope(ctx, (tx) => readOkiDays(tx, okiPort1.id, 2027), { pool: appPool });
    expect(daysAfterLink.find((d) => d.day === "2027-06-02" && d.group === "savings")?.minor).toBe(100_000n);

    // Candidate settlement transactions no longer returns depTxId!
    const candAfterRes = await app.inject({
      method: "GET",
      url: `/api/v1/oki/${okiPort1.oki.id}/settlement-transactions`,
      headers: readHeaders(ownerA, wsId),
    });
    expect(candAfterRes.statusCode).toBe(200);
    expect((candAfterRes.json() as { transactions: unknown[] }).transactions).toHaveLength(0);

    // Duplicate transactionId link -> 409 DUPLICATE_OKI_TRANSACTION_LINK!
    const dupLinkRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiPort1.oki.id}/events`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-06-02",
        currency: "PLN",
        amountMinor: "100000",
        transactionId: depTxId,
        source: "dup_link_attempt",
      },
    });
    expect(dupLinkRes.statusCode).toBe(409);
    expect((dupLinkRes.json() as { code?: string }).code).toBe(
      "DUPLICATE_OKI_TRANSACTION_LINK",
    );

    // --- C3: Trade voiding & superseding MUST check linked oki_cash_events and flow_occurrences ---
    const instIssue = (
      await adminPool.query<{ id: Id }>(
        `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
         VALUES ('PLISSUE00001', 'XWAR', 'ISS1', 'Issue Price Bond', 'bond', 'PLN', 8)
         RETURNING id`,
      )
    ).rows[0]!.id;
    const instDisc = (
      await adminPool.query<{ id: Id }>(
        `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
         VALUES ('PLDISC000002', 'XWAR', 'DSC1', 'Linear Discount Bill', 'bond', 'PLN', 8)
         RETURNING id`,
      )
    ).rows[0]!.id;

    // Create a buy trade (postCashMovement=true -> auto-posts -10,000n settlement tx on settPlnId)
    const buyTradeRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        portfolioId: okiPort1.id,
        instrumentId: instIssue,
        kind: "buy",
        occurredAt: "2027-06-02T10:00:00.000Z",
        taxDay: "2027-06-02",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "10000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
        postCashMovement: true,
      },
    });
    expect(buyTradeRes.statusCode).toBe(201);
    const buyTrade = (
      buyTradeRes.json() as { trade: { id: Id; linkedTransactionId: Id | null } }
    ).trade;
    expect(buyTrade.linkedTransactionId).not.toBeNull();

    // Link an OKI withdrawal event to buyTrade's negative settlement tx (-10,000n)!
    const linkTradeEvRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${okiPort1.oki.id}/events`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        eventKind: "withdrawal",
        eventDay: "2027-06-02",
        currency: "PLN",
        amountMinor: "10000",
        transactionId: buyTrade.linkedTransactionId!,
        source: "c3_trade_link",
      },
    });
    expect(linkTradeEvRes.statusCode).toBe(201);

    // voidTrade & supersedeTrade MUST BOTH reject with 409 LINKED_OKI_CASH_EVENT!
    await expect(
      withScope(ctx, (tx) => voidTrade(tx, buyTrade.id), { pool: appPool }),
    ).rejects.toMatchObject({ status: 409, code: "LINKED_OKI_CASH_EVENT" });

    await expect(
      withScope(
        ctx,
        (tx) =>
          supersedeTrade(tx, buyTrade.id, {
            gross: { minor: 10_500n, currency: "PLN" },
          }),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ status: 409, code: "LINKED_OKI_CASH_EVENT" });

    // Second buy trade on instDisc -> link its settlement tx to a paid flow_occurrence -> voidTrade & supersedeTrade MUST reject 409 LINKED_FLOW_OCCURRENCE!
    const buyDiscRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        portfolioId: okiPort1.id,
        instrumentId: instDisc,
        kind: "buy",
        occurredAt: "2027-06-02T11:00:00.000Z",
        taxDay: "2027-06-02",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "9000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
        postCashMovement: true,
      },
    });
    expect(buyDiscRes.statusCode).toBe(201);
    const buyDisc = (
      buyDiscRes.json() as { trade: { id: Id; linkedTransactionId: Id | null } }
    ).trade;
    expect(buyDisc.linkedTransactionId).not.toBeNull();

    await withScope(
      ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.flow_occurrences (
             workspace_id, scope_id, owner_user_id, visibility,
             occurrence_key, due_on, amount_minor, currency, state,
             oki_tax_year, transaction_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'oki:2027:2028-05-31', '2028-05-31'::date, -9000, 'PLN', 'paid',
             2027, $4::uuid
           )`,
          [privScope.workspace_id, privScope.scope_id, ownerA.userId, buyDisc.linkedTransactionId],
        );
      },
      { pool: appPool },
    );

    await expect(
      withScope(ctx, (tx) => voidTrade(tx, buyDisc.id), { pool: appPool }),
    ).rejects.toMatchObject({ status: 409, code: "LINKED_FLOW_OCCURRENCE" });

    await expect(
      withScope(
        ctx,
        (tx) =>
          supersedeTrade(tx, buyDisc.id, {
            gross: { minor: 9_500n, currency: "PLN" },
          }),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ status: 409, code: "LINKED_FLOW_OCCURRENCE" });

    // Unlinked trade void STILL succeeds cleanly!
    const unlinkedBuyRes = await app.inject({
      method: "POST",
      url: "/api/v1/trades",
      headers: writeHeaders(ownerA, wsId),
      payload: {
        portfolioId: okiPort1.id,
        instrumentId: instIssue,
        kind: "buy",
        occurredAt: "2027-06-03T10:00:00.000Z",
        taxDay: "2027-06-03",
        quantity: { atoms: "100000000", scale: 8 },
        gross: { minor: "5000", currency: "PLN" },
        fee: { minor: "0", currency: "PLN" },
        postCashMovement: true,
      },
    });
    expect(unlinkedBuyRes.statusCode).toBe(201);
    const unlinkedTradeId = (unlinkedBuyRes.json() as { trade: { id: Id } }).trade.id;
    await expect(
      withScope(ctx, (tx) => voidTrade(tx, unlinkedTradeId), { pool: appPool }),
    ).resolves.toBeDefined();

    // --- I6: Persist & wire art. 24 issue_price AND linear_discount specs through real HTTP + backfill + export/restore ---
    const putIssueClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPort1.oki.id}/classification`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        target: { kind: "instrument", instrumentId: instIssue },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "issuer_prospectus",
        validFrom: "2027-01-01",
        confirmed: true,
        valuationSpec: {
          basis: "issue_price",
          issuePriceMinor: "10000",
          issueOn: "2027-01-01",
        },
      },
    });
    expect(putIssueClsRes.statusCode).toBe(200);
    expect(
      (putIssueClsRes.json() as { classification: { valuationSpec: unknown } })
        .classification.valuationSpec,
    ).toEqual({
      basis: "issue_price",
      issuePriceMinor: "10000",
      issueOn: "2027-01-01",
    });

    // Linear discount: issuePrice=9000, nominal=10000, issueOn=2027-01-01, maturityOn=2027-07-20 (200 days)
    // On 2027-06-02 (152 days elapsed): 9000 + round(1000 * 152 / 200) = 9000 + 760 = 9760n!
    const putDiscClsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPort1.oki.id}/classification`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        target: { kind: "instrument", instrumentId: instDisc },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "issuer_prospectus",
        validFrom: "2027-01-01",
        confirmed: true,
        valuationSpec: {
          basis: "linear_discount",
          issuePriceMinor: "9000",
          nominalMinor: "10000",
          issueOn: "2027-01-01",
          maturityOn: "2027-07-20",
        },
      },
    });
    expect(putDiscClsRes.statusCode).toBe(200);

    // Zero market quotes exist for instIssue or instDisc — yet real production adapter values BOTH via persisted valuationSpec!
    // Total investment on 2027-06-02 = 10,000n (issue_price) + 9,760n (linear_discount) = 19,760n!
    const daysAfterI6 = await withScope(ctx, (tx) => readOkiDays(tx, okiPort1.id, 2027), { pool: appPool });
    expect(
      daysAfterI6.find((d) => d.day === "2027-06-02" && d.group === "investment")?.minor,
    ).toBe(19_760n);

    // --- I1: Shortening closed_on via PATCH /oki/accounts/:id immediately recalculates published oki_days! ---
    const patchCloseRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/oki/accounts/${okiPort1.oki.id}`,
      headers: writeHeaders(ownerA, wsId),
      payload: {
        revision: okiPort1.oki.revision,
        closedOn: "2027-06-03",
      },
    });
    expect(patchCloseRes.statusCode).toBe(200);
    const daysAfterClose = await withScope(ctx, (tx) => readOkiDays(tx, okiPort1.id, 2027), { pool: appPool });
    expect(daysAfterClose.some((d) => d.day > "2027-06-03")).toBe(false);
    expect(daysAfterClose.some((d) => d.day === "2027-06-03")).toBe(true);

    // --- I6 + C3 Export & Restore round-trip ---
    const cleanZip = await collectAsyncIterable(
      exportAll(ctx, { view: "mine", pool: appPool, bootstrapDb: bootstrapPool, keyring }),
    );
    const targetWs = await createHouseholdWorkspace(
      ownerA.userId,
      { name: "Pass1 Restored I6", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const targetCtx: Ctx = { workspace_id: targetWs.workspace.id, user_id: ownerA.userId, role: "owner" };
    const planI6 = await planRestore(targetCtx, cleanZip, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    await withScope(
      targetCtx,
      async (tx) => {
        await restoreArchive(tx, targetCtx, cleanZip, planI6.digest, {
          includePrivate: true,
          includeShared: false,
          keyring,
        });
      },
      { pool: appPool },
    );

    const restoredPortId = (
      await withScope(
        targetCtx,
        (tx) => tx.client.query<{ portfolio_id: Id }>(`SELECT portfolio_id FROM public.oki_accounts LIMIT 1`),
        { pool: appPool },
      )
    ).rows[0]!.portfolio_id;
    const restoredI6Days = await withScope(
      targetCtx,
      (tx) => readOkiDays(tx, restoredPortId, 2027),
      { pool: appPool },
    );
    expect(
      restoredI6Days.find((d) => d.day === "2027-06-02" && d.group === "investment")?.minor,
    ).toBe(19_760n);

    // C3 restore tamper check: archive where a voided tx is linked by oki_cash_events OR flow_occurrences MUST be rejected!
    const tamperTxStatusToVoided = async (targetTxId: Id): Promise<Uint8Array> => {
      const reader = new ZipReader(new Uint8ArrayReader(cleanZip));
      const entries = await reader.getEntries();
      const files = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (entry.directory || !entry.getData) continue;
        const w = new Uint8ArrayWriter();
        await entry.getData(w);
        files.set(entry.filename, await w.getData());
      }
      await reader.close();

      const txPath = "transactions.json";
      const txRows = JSON.parse(Buffer.from(files.get(txPath)!).toString("utf8")) as Array<
        Record<string, unknown>
      >;
      for (const r of txRows) {
        if (String(r.id).toLowerCase() === targetTxId.toLowerCase()) {
          r.status = "voided";
          r.voided_at = "2027-06-04T00:00:00.000Z";
        }
      }
      const nextTxBytes = new Uint8Array(Buffer.from(JSON.stringify(txRows, null, 2), "utf8"));
      files.set(txPath, nextTxBytes);
      const manifest = JSON.parse(Buffer.from(files.get("manifest.json")!).toString("utf8")) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      const entry = manifest.files.find((f) => f.path === txPath);
      if (entry) {
        entry.sha256 = crypto.createHash("sha256").update(nextTxBytes).digest("hex");
        entry.bytes = nextTxBytes.byteLength;
      }
      files.set("manifest.json", new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")));

      const outWriter = new Uint8ArrayWriter();
      const zw = new ZipWriter(outWriter, { bufferedWrite: true });
      for (const [name, data] of files.entries()) {
        await zw.add(name, new Uint8ArrayReader(data));
      }
      await zw.close();
      return outWriter.getData();
    };

    const voidedTargetWs = await createHouseholdWorkspace(
      ownerA.userId,
      { name: "C3 Voided Reject Target", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const voidedTargetCtx: Ctx = { workspace_id: voidedTargetWs.workspace.id, user_id: ownerA.userId, role: "owner" };

    const badOkiLinkZip = await tamperTxStatusToVoided(buyTrade.linkedTransactionId!);
    await expect(
      planRestore(voidedTargetCtx, badOkiLinkZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_VOIDED_LINKED_TRANSACTION" });

    const badOccLinkZip = await tamperTxStatusToVoided(buyDisc.linkedTransactionId!);
    await expect(
      planRestore(voidedTargetCtx, badOccLinkZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_VOIDED_LINKED_TRANSACTION" });

    // --- I2 DB: fx_snapshots with basis='raw' MUST be rejected by loadScopeOkiInputs/backfill ---
    const rawFxWs = await createHouseholdWorkspace(
      ownerA.userId,
      { name: "I2 Raw Fx Snapshot Reject", baseCurrency: "PLN", timezone: "Europe/Warsaw", country: "PL" },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [rawFxWs.workspace.id],
    );
    const rawFxCtx: Ctx = { workspace_id: rawFxWs.workspace.id, user_id: ownerA.userId, role: "owner" };
    const rawFxPrivRow = (
      await adminPool.query<{ workspace_id: Id; id: Id; owner_user_id: Id; visibility: "private" }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
         LIMIT 1`,
        [rawFxWs.workspace.id, ownerA.userId],
      )
    ).rows[0]!;
    const rawFxScope: Scope = {
      workspace_id: rawFxPrivRow.workspace_id,
      scope_id: rawFxPrivRow.id,
      owner_user_id: rawFxPrivRow.owner_user_id,
      visibility: "private",
    };

    const rawUsdAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, rawFxWs.workspace.id),
      payload: {
        name: "CHF Settlement",
        kind: "checking",
        currency: "CHF",
        visibility: "private",
        openingBalanceMinor: "10000",
        openingBalanceOn: "2027-08-01",
      },
    });
    expect(rawUsdAccRes.statusCode).toBe(201);
    const rawChfAccId = (rawUsdAccRes.json() as { account: { id: Id } }).account.id;

    const rawPortRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, rawFxWs.workspace.id),
      payload: {
        name: "OKI CHF RawFX Test",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "mixed",
        currency: "CHF",
        settlementAccountId: rawChfAccId,
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-08-01",
        },
      },
    });
    expect(rawPortRes.statusCode).toBe(201);
    const rawPort = (rawPortRes.json() as { portfolio: { id: Id; oki: { id: Id } } }).portfolio;
    await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${rawPort.oki.id}/classification`,
      headers: writeHeaders(ownerA, rawFxWs.workspace.id),
      payload: {
        target: { kind: "cash", cashKind: "foreign_cash" },
        group: "non_exempt",
        article: "art. 26 ust. 1 pkt 3",
        source: "oki_terms",
        validFrom: "2027-08-01",
        confirmed: true,
      },
    });

    // Insert a basis='raw' nbp:table_a fx_snapshot for 2027-08-02 (Mon) -> for 2027-08-03 (Tue) it MUST be rejected!
    await withScope(
      rawFxCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             source, effective_day, requested_day, mode, basis,
             from_currency, to_currency, rate_n, rate_d, source_minor, base_minor, quoted_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'nbp:table_a', '2027-08-02'::date, '2027-08-03'::date, 'tax', 'raw',
             'CHF', 'PLN', 45, 10, 10000, 45000, '2027-08-02T12:00:00Z'::timestamptz
           )`,
          [rawFxScope.workspace_id, rawFxScope.scope_id, ownerA.userId],
        );
      },
      { pool: appPool },
    );
    const rawFxRunId = await backfill(rawFxCtx, rawFxScope, "2027-08-03", "2027-08-03", { pool: appPool });
    await publish(rawFxRunId, { ctx: rawFxCtx, pool: appPool });
    const rawFxDays = await withScope(rawFxCtx, (tx) => readOkiDays(tx, rawPort.id, 2027), { pool: appPool });
    expect(
      rawFxDays.some(
        (d) =>
          d.day === "2027-08-03" &&
          d.minor === null &&
          d.missing.includes("MISSING_TAX_FX:CHF/PLN"),
      ),
    ).toBe(true);

    // --- I4 PG: verifyStagedOkiRunCompleteness rejects run missing a statutory group on a complete day ---
    await withScope(
      rawFxCtx,
      async (tx) => {
        const partialRunId = crypto.randomUUID();
        await tx.client.query(
          `INSERT INTO public.valuation_runs (
             id, workspace_id, scope_id, owner_user_id, visibility,
             generation, state, base_currency, from_day, to_day,
             source_revision, membership_epoch, missing_count, missing_summary, is_active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private',
             998, 'running', 'PLN', '2027-08-03', '2027-08-03',
             'partial-group-test', 1, 0, '[]'::jsonb, false
           )`,
          [partialRunId, rawFxScope.workspace_id, rawFxScope.scope_id, ownerA.userId],
        );
        // Stage ONLY savings & investment (omitting non_exempt!) on a complete day
        await stageOkiDays(tx, partialRunId, [
          { portfolioId: rawPort.id, day: "2027-08-03", group: "savings", minor: 0n, sourceDay: "2027-08-03", missing: [] },
          { portfolioId: rawPort.id, day: "2027-08-03", group: "investment", minor: 0n, sourceDay: "2027-08-03", missing: [] },
        ]);
        await expect(
          verifyStagedOkiRunCompleteness(tx, rawFxScope, partialRunId, "2027-08-03", "2027-08-03", [
            {
              okiAccountId: rawPort.oki.id,
              portfolioId: rawPort.id,
              taxpayerId: ownerA.userId,
              opened: "2027-08-01",
              closed: null,
              fundException: false,
              settlementAccountId: rawChfAccId,
              settlementOpeningState: "known",
            },
          ]),
        ).rejects.toMatchObject({ status: 409, code: "INCOMPLETE_OKI_VALUATION_RUN" });
      },
      { pool: appPool },
    );
  }, 120_000);

  it("Pass 3 hardening (C4 links/detach/edit/restore, I7 bidirectional receivable, I1(b) metadata rename & no stale prior carry)", async () => {
    const p3Ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Pass 3 Hardening Workspace",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const p3WsId = p3Ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [p3WsId],
    );
    const p3Ctx: Ctx = {
      workspace_id: p3WsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const p3PrivRow = (
      await adminPool.query<{
        workspace_id: Id;
        id: Id;
        owner_user_id: Id;
        visibility: "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
         LIMIT 1`,
        [p3WsId, ownerA.userId],
      )
    ).rows[0]!;
    const p3Scope: Scope = {
      workspace_id: p3PrivRow.workspace_id,
      scope_id: p3PrivRow.id,
      owner_user_id: p3PrivRow.owner_user_id,
      visibility: "private",
    };

    // Create 2 PLN accounts (settlement A and alternate B)
    const createAcc = async (name: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: writeHeaders(ownerA, p3WsId),
        payload: {
          name,
          kind: "checking",
          currency: "PLN",
          visibility: "private",
          openingBalanceMinor: "0",
          openingBalanceOn: "2027-09-01",
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { account: { id: Id } }).account.id;
    };
    const settAccA = await createAcc("OKI Settlement A");
    const settAccB = await createAcc("OKI Settlement B");

    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        name: "OKI Pass3 Portfolio",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "mixed",
        currency: "PLN",
        settlementAccountId: settAccA,
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: "2027-09-01",
        },
      },
    });
    expect(portRes.statusCode).toBe(201);
    const port = (
      portRes.json() as {
        portfolio: { id: Id; revision: string; oki: { id: Id } };
      }
    ).portfolio;

    // Classify pln_cash -> savings
    const clsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${port.oki.id}/classification`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        target: { kind: "cash", cashKind: "pln_cash" },
        group: "savings",
        article: "art. 26 ust. 1 pkt 1",
        source: "oki_terms",
        validFrom: "2027-09-01",
        confirmed: true,
      },
    });
    expect(clsRes.statusCode).toBe(200);

    // I7 HTTP: USD deposit with cashKind='settlement_receivable' MUST be rejected with 422!
    const badDepositKindRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${port.oki.id}/events`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-09-02",
        cashKind: "settlement_receivable",
        currency: "USD",
        amountMinor: "10000",
        source: "invalid_usd_deposit_receivable",
      },
    });
    expect(badDepositKindRes.statusCode).toBe(422);

    // Post a +10_000 PLN deposit transaction on settAccA and link an OKI deposit event to it
    const txCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        accountId: settAccA,
        bookedOn: "2027-09-02",
        amountMinor: "10000",
        payee: "OKI Funding",
        title: "Deposit to OKI",
      },
    });
    expect(txCreateRes.statusCode).toBe(201);
    const linkedTx = (
      txCreateRes.json() as { transaction: { id: Id; revision: string } }
    ).transaction;

    const evCreateRes = await app.inject({
      method: "POST",
      url: `/api/v1/oki/${port.oki.id}/events`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        eventKind: "deposit",
        eventDay: "2027-09-02",
        cashKind: "pln_cash",
        currency: "PLN",
        amountMinor: "10000",
        transactionId: linkedTx.id,
        source: "broker_cash_ledger",
      },
    });
    expect(evCreateRes.statusCode).toBe(201);

    // C4(b): Detaching (null) OR reassigning (settAccB) settlementAccountId while linked oki_cash_events exist -> 409 OKI_SETTLEMENT_ACCOUNT_LOCKED_BY_EVENTS!
    const detachRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${port.id}`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        settlementAccountId: null,
        revision: port.revision,
      },
    });
    expect(detachRes.statusCode).toBe(409);
    expect((detachRes.json() as { code: string }).code).toBe(
      "OKI_SETTLEMENT_ACCOUNT_LOCKED_BY_EVENTS",
    );

    const reassignRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${port.id}`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        settlementAccountId: settAccB,
        revision: port.revision,
      },
    });
    expect(reassignRes.statusCode).toBe(409);
    expect((reassignRes.json() as { code: string }).code).toBe(
      "OKI_SETTLEMENT_ACCOUNT_LOCKED_BY_EVENTS",
    );

    // C4(c) live: PATCH /transactions/:id changing amountMinor on linked tx -> 409 LINKED_OKI_CASH_EVENT!
    const editAmountRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${linkedTx.id}`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        amountMinor: "15000",
        revision: linkedTx.revision,
      },
    });
    expect(editAmountRes.statusCode).toBe(409);
    expect((editAmountRes.json() as { code: string }).code).toBe(
      "LINKED_OKI_CASH_EVENT",
    );

    // I1(b) #1: Publish run 2027-09-01..2027-09-10, then metadata-only portfolio rename MUST keep OKI run non-stale!
    const run1Id = await backfill(p3Ctx, p3Scope, "2027-09-01", "2027-09-10", {
      pool: appPool,
    });
    await publish(run1Id, { ctx: p3Ctx, pool: appPool });

    const renameRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/portfolios/${port.id}`,
      headers: writeHeaders(ownerA, p3WsId),
      payload: {
        name: "OKI Pass3 Renamed Only",
        notes: "Metadata note edit",
        revision: port.revision,
      },
    });
    expect(renameRes.statusCode).toBe(200);

    const staleAfterRename = await withScope(
      p3Ctx,
      async (tx) => {
        const vr = (
          await tx.client.query<{
            id: Id;
            workspace_id: Id;
            scope_id: Id;
            owner_user_id: Id;
            visibility: "private" | "shared";
            generation: number;
            base_currency: "PLN";
            from_day: Day;
            to_day: Day;
            source_revision: string;
          }>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                    generation::int AS generation,
                    base_currency, from_day::text AS from_day, to_day::text AS to_day,
                    source_revision
             FROM public.valuation_runs
             WHERE id = $1::uuid`,
            [run1Id],
          )
        ).rows[0]!;
        return isValuationRunStaleInTx(tx, {
          id: vr.id,
          workspaceId: vr.workspace_id,
          scopeId: vr.scope_id,
          ownerUserId: vr.owner_user_id,
          visibility: vr.visibility,
          generation: vr.generation,
          baseCurrency: vr.base_currency,
          fromDay: vr.from_day,
          toDay: vr.to_day,
          sourceRevision: vr.source_revision,
        });
      },
      { pool: appPool },
    );
    expect(staleAfterRename).toBe(false);

    // I1(b) #2: Mutate earlier day 2027-09-02 evidence directly in DB (reclassify pln_cash -> non_exempt
    //           WITHOUT republishing, making run1 stale), then run incremental recalculation starting
    //           at a LATER day (2027-09-08). Earlier day 2027-09-02 MUST be recomputed cleanly instead
    //           of carrying stale 'savings' history under the new source_revision!
    await adminPool.query(
      `UPDATE public.oki_classifications
       SET oki_group = 'non_exempt',
           legal_article = 'art. 26 ust. 1 pkt 3',
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND oki_account_id = $2::uuid
         AND cash_kind = 'pln_cash'`,
      [p3WsId, port.oki.id],
    );

    const recalcIds = await withScope(
      p3Ctx,
      (tx) => recalculateScopeWealthFromDay(tx, p3Ctx, p3Scope, "2027-09-08"),
      { pool: appPool },
    );
    expect(recalcIds.length).toBeGreaterThan(0);

    const afterLaterRecalcDays = await withScope(
      p3Ctx,
      (tx) => readOkiDays(tx, port.id, 2027),
      { pool: appPool },
    );
    // Earlier day 2027-09-02 MUST now reflect 'non_exempt' = 10_000n and 'savings' = 0n!
    expect(
      afterLaterRecalcDays.find(
        (d) => d.day === "2027-09-02" && d.group === "non_exempt",
      )?.minor,
    ).toBe(10_000n);
    expect(
      afterLaterRecalcDays.find(
        (d) => d.day === "2027-09-02" && d.group === "savings",
      )?.minor,
    ).toBe(0n);

    // C4(c) restore & I7 restore: export clean archive, then tamper linked event invariants & cash_kind
    const p3ZipBytes = await collectAsyncIterable(
      exportAll(p3Ctx, {
        view: "mine",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      }),
    );
    const tamperArchiveJson = async (
      filePath: string,
      mutate: (rows: Array<Record<string, unknown>>) => void,
    ): Promise<Uint8Array> => {
      const reader = new ZipReader(new Uint8ArrayReader(p3ZipBytes));
      const entries = await reader.getEntries();
      const files = new Map<string, Uint8Array>();
      for (const entry of entries) {
        if (entry.directory || !entry.getData) continue;
        const w = new Uint8ArrayWriter();
        await entry.getData(w);
        files.set(entry.filename, await w.getData());
      }
      await reader.close();

      const rows = JSON.parse(
        Buffer.from(files.get(filePath)!).toString("utf8"),
      ) as Array<Record<string, unknown>>;
      mutate(rows);
      const nextBytes = new Uint8Array(
        Buffer.from(JSON.stringify(rows, null, 2), "utf8"),
      );
      files.set(filePath, nextBytes);
      const manifest = JSON.parse(
        Buffer.from(files.get("manifest.json")!).toString("utf8"),
      ) as { files: Array<{ path: string; sha256: string; bytes: number }> };
      const mfEntry = manifest.files.find((f) => f.path === filePath);
      if (mfEntry) {
        mfEntry.sha256 = crypto
          .createHash("sha256")
          .update(nextBytes)
          .digest("hex");
        mfEntry.bytes = nextBytes.byteLength;
      }
      files.set(
        "manifest.json",
        new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), "utf8")),
      );
      const outWriter = new Uint8ArrayWriter();
      const zw = new ZipWriter(outWriter, { bufferedWrite: true });
      for (const [name, data] of files.entries()) {
        await zw.add(name, new Uint8ArrayReader(data));
      }
      await zw.close();
      return outWriter.getData();
    };

    const p3RestoreTargetWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Pass 3 Restore Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const p3TargetCtx: Ctx = {
      workspace_id: p3RestoreTargetWs.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };

    // Tamper #1 (C4 restore): linked event amount_minor mismatches linked transaction -> 422 ARCHIVE_INVALID_OKI_EVENT_LINK
    const badAmountLinkZip = await tamperArchiveJson(
      "oki_cash_events.json",
      (rows) => {
        rows[0]!.amount_minor = "99999";
        rows[0]!.pln_minor = "99999";
      },
    );
    await expect(
      planRestore(p3TargetCtx, badAmountLinkZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
    });

    // Tamper #2 (C4 restore): linked transaction moved to non-settlement account -> 422 ARCHIVE_INVALID_OKI_EVENT_LINK
    const badAccountLinkZip = await tamperArchiveJson(
      "transactions.json",
      (rows) => {
        for (const r of rows) {
          if (String(r.id).toLowerCase() === linkedTx.id.toLowerCase()) {
            r.account_id = settAccB;
          }
        }
      },
    );
    await expect(
      planRestore(p3TargetCtx, badAccountLinkZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
    });

    // Tamper #3 (I7 restore): USD deposit with cash_kind='settlement_receivable' -> 422 INVALID_OKI_CASH_KIND
    const badCashKindZip = await tamperArchiveJson(
      "oki_cash_events.json",
      (rows) => {
        rows[0]!.transaction_id = null;
        rows[0]!.event_kind = "deposit";
        rows[0]!.cash_kind = "settlement_receivable";
        rows[0]!.currency = "USD";
      },
    );
    await expect(
      planRestore(p3TargetCtx, badCashKindZip, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        includePrivate: true,
        includeShared: false,
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: "INVALID_OKI_CASH_KIND",
    });
  }, 120_000);

  it("I1: flags OKI run stale on Friday BYOK CSV quote correction, refuses stale incremental carry on Monday recalc, preserves restore parity, and guards non-OKI BYOK & FX snapshot carry", async () => {
    // 2027-10-01 = Fri, 2027-10-02 = Sat, 2027-10-03 = Sun, 2027-10-04 = Mon
    const friday = "2027-10-01" as Day;
    const saturday = "2027-10-02" as Day;
    const sunday = "2027-10-03" as Day;
    const monday = "2027-10-04" as Day;

    const i1Ws = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "I1 BYOK Quote Freshness Workspace",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const i1WsId = i1Ws.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [i1WsId],
    );
    const i1Ctx: Ctx = {
      workspace_id: i1WsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const i1PrivRow = (
      await adminPool.query<{
        workspace_id: Id;
        id: Id;
        owner_user_id: Id;
        visibility: "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
         LIMIT 1`,
        [i1WsId, ownerA.userId],
      )
    ).rows[0]!;
    const i1Scope: Scope = {
      workspace_id: i1PrivRow.workspace_id,
      scope_id: i1PrivRow.id,
      owner_user_id: i1PrivRow.owner_user_id,
      visibility: "private",
    };

    // Create a private OKI brokerage portfolio opened on Friday 2027-10-01
    const portRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, i1WsId),
      payload: {
        name: "OKI BYOK Freshness",
        visibility: "private",
        taxWrapper: "oki",
        assetClass: "equity",
        currency: "PLN",
        brokerName: "XTB",
        oki: {
          taxpayerId: ownerA.userId,
          taxpayerConfirmed: true,
          institutionName: "XTB",
          accountForm: "brokerage",
          openedOn: friday,
          fundException: false,
        },
      },
    });
    expect(portRes.statusCode).toBe(201);
    const okiPort = (
      portRes.json() as { portfolio: { id: Id; oki: { id: Id } } }
    ).portfolio;

    // Seed distinct GPW equity instrument (CDR) with ZERO global market_quotes
    const instRes = await adminPool.query<{ id: Id }>(
      `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
       VALUES ('PLOPTTC00011', 'XWAR', 'CDR', 'CD PROJEKT S.A.', 'equity', 'PLN', 8)
       RETURNING id`,
    );
    const cdrInstrumentId = instRes.rows[0]!.id;

    // Buy 1 share of CDR on Friday 2027-10-01
    await withScope(
      i1Ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, 'buy', '2027-10-01T10:00:00Z', 0, $6::date,
             100000000, 8, 10000, 'PLN', 0, NULL, 'active'
           )`,
          [
            i1Scope.workspace_id,
            i1Scope.scope_id,
            i1Scope.owner_user_id,
            okiPort.id,
            cdrInstrumentId,
            friday,
          ],
        );
      },
      { pool: appPool },
    );

    const clsRes = await app.inject({
      method: "PUT",
      url: `/api/v1/oki/${okiPort.oki.id}/classification`,
      headers: writeHeaders(ownerA, i1WsId),
      payload: {
        target: { kind: "instrument", instrumentId: cdrInstrumentId },
        group: "investment",
        article: "art. 26 ust. 1 pkt 2",
        source: "gpw_regulated_market",
        validFrom: friday,
        confirmed: true,
      },
    });
    expect(clsRes.statusCode).toBe(200);

    // 1. Upload Friday=100 PLN and Monday=120 PLN via BYOK CSV upload (/api/v1/quotes/import-csv)
    const uploadInitialRes = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: writeHeaders(ownerA, i1WsId),
      payload: {
        visibility: "private",
        csvText: [
          "day,instrument,currency,price,basis,mic",
          `${friday},CDR,PLN,100,raw,XWAR`,
          `${monday},CDR,PLN,120,raw,XWAR`,
        ].join("\n"),
      },
    });
    expect(uploadInitialRes.statusCode).toBe(201);
    expect((uploadInitialRes.json() as { importedCount: number }).importedCount).toBe(2);

    // 2. Backfill & publish Friday..Monday -> Fri/Sat/Sun = 10_000n, Mon = 12_000n
    const initialRunId = await backfill(i1Ctx, i1Scope, friday, monday, {
      pool: appPool,
    });
    await publish(initialRunId, { ctx: i1Ctx, pool: appPool });

    const readInvestmentByDay = async (ctx: Ctx, portfolioId: Id) => {
      const days = await withScope(ctx, (tx) => readOkiDays(tx, portfolioId, 2027), {
        pool: appPool,
      });
      return new Map(
        days
          .filter((d) => d.group === "investment")
          .map((d) => [d.day, { minor: d.minor, sourceDay: d.sourceDay }]),
      );
    };

    const initialInv = await readInvestmentByDay(i1Ctx, okiPort.id);
    expect(initialInv.get(friday)).toEqual({ minor: 10_000n, sourceDay: friday });
    expect(initialInv.get(saturday)).toEqual({ minor: 10_000n, sourceDay: friday });
    expect(initialInv.get(sunday)).toEqual({ minor: 10_000n, sourceDay: friday });
    expect(initialInv.get(monday)).toEqual({ minor: 12_000n, sourceDay: monday });

    // Confirm run is fresh initially AND remains fresh after an unchanged CSV re-upload
    const checkStaleAndSummary = async (ctx: Ctx, portfolioId: Id) =>
      withScope(
        ctx,
        async (tx) => {
          const activeRun = await resolveActiveRunForPortfolio(tx, portfolioId);
          expect(activeRun).not.toBeNull();
          const stale = await isValuationRunStaleInTx(tx, activeRun!);
          const summary = await getOkiSummary(tx, ctx, 2027, { asOf: monday });
          return { stale, summary };
        },
        { pool: appPool },
      );

    const beforeCheck = await checkStaleAndSummary(i1Ctx, okiPort.id);
    expect(beforeCheck.stale).toBe(false);
    expect(beforeCheck.summary.missing).not.toContain("STALE_OKI_VALUATION");

    const reuploadUnchangedRes = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: writeHeaders(ownerA, i1WsId),
      payload: {
        visibility: "private",
        csvText: [
          "day,instrument,currency,price,basis,mic",
          `${friday},CDR,PLN,100,raw,XWAR`,
        ].join("\n"),
      },
    });
    expect(reuploadUnchangedRes.statusCode).toBe(201);
    expect(
      (reuploadUnchangedRes.json() as { unchangedCount: number }).unchangedCount,
    ).toBe(1);
    const afterUnchangedCheck = await checkStaleAndSummary(i1Ctx, okiPort.id);
    expect(afterUnchangedCheck.stale).toBe(false);

    // 3. Correct Friday's BYOK CSV quote from 100 PLN -> 110 PLN (11_000n)
    const uploadFixRes = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: writeHeaders(ownerA, i1WsId),
      payload: {
        visibility: "private",
        csvText: [
          "day,instrument,currency,price,basis,mic",
          `${friday},CDR,PLN,110,raw,XWAR`,
        ].join("\n"),
      },
    });
    expect(uploadFixRes.statusCode).toBe(201);
    expect(uploadFixRes.json()).toMatchObject({
      importedCount: 1,
      supersededCount: 1,
    });

    // 4. BEFORE recalculation: isValuationRunStaleInTx MUST be true and getOkiSummary MUST report STALE_OKI_VALUATION!
    const staleCheck = await checkStaleAndSummary(i1Ctx, okiPort.id);
    expect(staleCheck.stale).toBe(true);
    expect(staleCheck.summary.complete).toBe(false);
    expect(staleCheck.summary.missing).toContain("STALE_OKI_VALUATION");

    // 5. Incremental recalc requested starting from MONDAY -> carry guard MUST detect Friday BYOK correction
    //    and recompute cleanly from Friday (Fri/Sat/Sun = 11_000n, Mon = 12_000n)!
    const recalcIds = await withScope(
      i1Ctx,
      (tx) => recalculateScopeWealthFromDay(tx, i1Ctx, i1Scope, monday),
      { pool: appPool },
    );
    expect(recalcIds.length).toBe(1);

    const afterRecalcInv = await readInvestmentByDay(i1Ctx, okiPort.id);
    expect(afterRecalcInv.get(friday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(afterRecalcInv.get(saturday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(afterRecalcInv.get(sunday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(afterRecalcInv.get(monday)).toEqual({ minor: 12_000n, sourceDay: monday });

    // Confirm exact parity against a full clean backfill from Friday and cleared staleness
    const afterRecalcCheck = await checkStaleAndSummary(i1Ctx, okiPort.id);
    expect(afterRecalcCheck.stale).toBe(false);
    expect(afterRecalcCheck.summary.missing).not.toContain("STALE_OKI_VALUATION");
    expect(afterRecalcCheck.summary.missing).toEqual(beforeCheck.summary.missing);

    const fullRunId = await backfill(i1Ctx, i1Scope, friday, monday, {
      pool: appPool,
    });
    await publish(fullRunId, { ctx: i1Ctx, pool: appPool });
    const fullReconInv = await readInvestmentByDay(i1Ctx, okiPort.id);
    expect([...afterRecalcInv.entries()]).toEqual([...fullReconInv.entries()]);

    // 6. Export -> Restore with superseded + current BYOK quotes MUST compute matching source_revision
    //    so restored OKI run is NOT falsely flagged stale and preserves Fri/Sat/Sun=11_000n, Mon=12_000n!
    const i1Zip = await collectAsyncIterable(
      exportAll(i1Ctx, {
        view: "mine",
        pool: appPool,
        bootstrapDb: bootstrapPool,
        keyring,
      }),
    );
    const restoreWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "I1 BYOK Restore Target",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const restoreCtx: Ctx = {
      workspace_id: restoreWs.workspace.id,
      user_id: ownerA.userId,
      role: "owner",
    };
    const restorePlan = await planRestore(restoreCtx, i1Zip, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      includePrivate: true,
      includeShared: false,
    });
    await withScope(
      restoreCtx,
      async (tx) => {
        await restoreArchive(tx, restoreCtx, i1Zip, restorePlan.digest, {
          includePrivate: true,
          includeShared: false,
          keyring,
        });
      },
      { pool: appPool },
    );

    const restoredPortfolioId = (
      await withScope(
        restoreCtx,
        (tx) =>
          tx.client.query<{ id: Id }>(
            `SELECT id FROM public.portfolios WHERE tax_wrapper = 'oki' LIMIT 1`,
          ),
        { pool: appPool },
      )
    ).rows[0]!.id;
    const restoredCheck = await checkStaleAndSummary(restoreCtx, restoredPortfolioId);
    expect(restoredCheck.stale).toBe(false);
    expect(restoredCheck.summary.missing).not.toContain("STALE_OKI_VALUATION");
    const restoredInv = await readInvestmentByDay(restoreCtx, restoredPortfolioId);
    expect(restoredInv.get(friday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(restoredInv.get(saturday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(restoredInv.get(sunday)).toEqual({ minor: 11_000n, sourceDay: friday });
    expect(restoredInv.get(monday)).toEqual({ minor: 12_000n, sourceDay: monday });

    // 7. Non-OKI scope carry guard: verify BOTH byok_market_quotes AND fx_snapshots edits <= prevDay
    //    refuse stale carry even when source_revision has no OKI digest slice!
    const nonOkiWs = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "I1 Non-OKI Carry Guard Workspace",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    const nonOkiWsId = nonOkiWs.workspace.id;
    await adminPool.query(
      `UPDATE public.workspaces
       SET enabled_modules = '["country_packs","investments_net_worth","household"]'::jsonb,
           country = 'PL',
           base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [nonOkiWsId],
    );
    const nonOkiCtx: Ctx = {
      workspace_id: nonOkiWsId,
      user_id: ownerA.userId,
      role: "owner",
    };
    const nonOkiPrivRow = (
      await adminPool.query<{
        workspace_id: Id;
        id: Id;
        owner_user_id: Id;
        visibility: "private";
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid AND visibility = 'private' AND owner_user_id = $2::uuid
         LIMIT 1`,
        [nonOkiWsId, ownerA.userId],
      )
    ).rows[0]!;
    const nonOkiScope: Scope = {
      workspace_id: nonOkiPrivRow.workspace_id,
      scope_id: nonOkiPrivRow.id,
      owner_user_id: nonOkiPrivRow.owner_user_id,
      visibility: "private",
    };

    const regularPortRes = await app.inject({
      method: "POST",
      url: "/api/v1/portfolios",
      headers: writeHeaders(ownerA, nonOkiWsId),
      payload: {
        name: "Regular Non-OKI GPW",
        visibility: "private",
        taxWrapper: "taxable",
        assetClass: "equity",
        currency: "PLN",
      },
    });
    expect(regularPortRes.statusCode).toBe(201);
    const regularPortId = (
      regularPortRes.json() as { portfolio: { id: Id } }
    ).portfolio.id;

    // Also create a EUR checking account with 100 EUR (10_000 minor) to test fx_snapshots carry guard
    const eurAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(ownerA, nonOkiWsId),
      payload: {
        name: "Non-OKI EUR Cash",
        kind: "checking",
        currency: "EUR",
        visibility: "private",
        openingBalanceMinor: "10000",
        openingBalanceOn: friday,
      },
    });
    expect(eurAccRes.statusCode).toBe(201);

    await withScope(
      nonOkiCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             $4::uuid, $5::uuid, 'buy', '2027-10-01T10:00:00Z', 0, $6::date,
             100000000, 8, 10000, 'PLN', 0, NULL, 'active'
           )`,
          [
            nonOkiScope.workspace_id,
            nonOkiScope.scope_id,
            nonOkiScope.owner_user_id,
            regularPortId,
            cdrInstrumentId,
            friday,
          ],
        );
        // Initial Friday EUR/PLN fx_snapshot = 4.0000 PLN -> 100 EUR = 40_000n PLN
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             source, effective_day, requested_day, mode, basis,
             from_currency, to_currency, rate_n, rate_d, source_minor, base_minor, quoted_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'nbp:table_a', $4::date, $4::date, 'ledger', 'fixing',
             'EUR', 'PLN', 4, 1, 10000, 40000, '2027-10-01T12:00:00Z'::timestamptz
           )`,
          [
            nonOkiScope.workspace_id,
            nonOkiScope.scope_id,
            nonOkiScope.owner_user_id,
            friday,
          ],
        );
      },
      { pool: appPool },
    );

    const nonOkiCsv1 = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: writeHeaders(ownerA, nonOkiWsId),
      payload: {
        visibility: "private",
        csvText: [
          "day,instrument,currency,price,basis,mic",
          `${friday},CDR,PLN,100,raw,XWAR`,
          `${monday},CDR,PLN,120,raw,XWAR`,
        ].join("\n"),
      },
    });
    expect(nonOkiCsv1.statusCode).toBe(201);

    const nonOkiRun1 = await backfill(nonOkiCtx, nonOkiScope, friday, monday, {
      pool: appPool,
    });
    await publish(nonOkiRun1, { ctx: nonOkiCtx, pool: appPool });

    const readWealthDays = async () =>
      withScope(
        nonOkiCtx,
        async (tx) => {
          const r = await tx.client.query<{
            day: string;
            broker_minor: string;
            cash_minor: string;
          }>(
            `SELECT wd.day::text AS day,
                    wd.broker_minor::text AS broker_minor,
                    wd.cash_minor::text AS cash_minor
             FROM public.wealth_days wd
             JOIN public.valuation_runs vr
               ON vr.id = wd.run_id AND vr.is_active = true AND vr.state = 'published'
             WHERE wd.workspace_id = $1::uuid AND wd.scope_id = $2::uuid
             ORDER BY wd.day ASC`,
            [nonOkiScope.workspace_id, nonOkiScope.scope_id],
          );
          return new Map(
            r.rows.map((row) => [
              row.day as Day,
              {
                broker: BigInt(row.broker_minor),
                cash: BigInt(row.cash_minor),
              },
            ]),
          );
        },
        { pool: appPool },
      );

    const nonOkiBefore = await readWealthDays();
    expect(nonOkiBefore.get(friday)).toEqual({ broker: 10_000n, cash: 40_000n });
    expect(nonOkiBefore.get(saturday)).toEqual({ broker: 10_000n, cash: 40_000n });
    expect(nonOkiBefore.get(sunday)).toEqual({ broker: 10_000n, cash: 40_000n });
    expect(nonOkiBefore.get(monday)).toEqual({ broker: 12_000n, cash: 40_000n });

    // 7a. Correct Friday BYOK quote to 110 PLN and request incremental recalc from MONDAY!
    const nonOkiCsvFix = await app.inject({
      method: "POST",
      url: "/api/v1/quotes/import-csv",
      headers: writeHeaders(ownerA, nonOkiWsId),
      payload: {
        visibility: "private",
        csvText: [
          "day,instrument,currency,price,basis,mic",
          `${friday},CDR,PLN,110,raw,XWAR`,
        ].join("\n"),
      },
    });
    expect(nonOkiCsvFix.statusCode).toBe(201);

    await withScope(
      nonOkiCtx,
      (tx) => recalculateScopeWealthFromDay(tx, nonOkiCtx, nonOkiScope, monday),
      { pool: appPool },
    );
    const nonOkiAfterByok = await readWealthDays();
    expect(nonOkiAfterByok.get(friday)?.broker).toBe(11_000n);
    expect(nonOkiAfterByok.get(saturday)?.broker).toBe(11_000n);
    expect(nonOkiAfterByok.get(sunday)?.broker).toBe(11_000n);
    expect(nonOkiAfterByok.get(monday)?.broker).toBe(12_000n);

    // 7b. Insert a newer Friday EUR/PLN fx_snapshot (4.50 PLN -> 45_000n) and request incremental recalc from MONDAY!
    await withScope(
      nonOkiCtx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.fx_snapshots (
             workspace_id, scope_id, owner_user_id, visibility,
             source, effective_day, requested_day, mode, basis,
             from_currency, to_currency, rate_n, rate_d, source_minor, base_minor, quoted_at
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, 'private',
             'nbp:table_a', $4::date, $4::date, 'ledger', 'fixing',
             'EUR', 'PLN', 45, 10, 10000, 45000, '2027-10-01T15:00:00Z'::timestamptz
           )`,
          [
            nonOkiScope.workspace_id,
            nonOkiScope.scope_id,
            nonOkiScope.owner_user_id,
            friday,
          ],
        );
      },
      { pool: appPool },
    );

    await withScope(
      nonOkiCtx,
      (tx) => recalculateScopeWealthFromDay(tx, nonOkiCtx, nonOkiScope, monday),
      { pool: appPool },
    );
    const nonOkiAfterFx = await readWealthDays();
    expect(nonOkiAfterFx.get(friday)).toEqual({ broker: 11_000n, cash: 45_000n });
    expect(nonOkiAfterFx.get(saturday)).toEqual({ broker: 11_000n, cash: 45_000n });
    expect(nonOkiAfterFx.get(sunday)).toEqual({ broker: 11_000n, cash: 45_000n });
    expect(nonOkiAfterFx.get(monday)).toEqual({ broker: 12_000n, cash: 45_000n });
  }, 120_000);
});
