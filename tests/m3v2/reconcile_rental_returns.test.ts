import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { getPropertyCosts } from "../../apps/api/src/propertyCosts.js";
import {
  getRentalPerformance,
  rentLedger,
} from "../../apps/api/src/rental.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  analyzeRentalPerformance,
  type Ctx,
  computeRentalPerformance,
  RENTAL_PERFORMANCE_CALC_VERSION,
  ratioToBps,
  xirr,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import {
  createTestDatabase,
  type TestDatabase,
  type TestPgPool,
} from "../pg.js";

const ORIGIN = "http://localhost:3000";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function signupAndLogin(
  app: Awaited<ReturnType<typeof buildServer>>,
  adminPool: TestPgPool,
  email: string,
  name: string,
): Promise<{
  readonly jar: CookieJar;
  readonly csrfToken: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly ctx: Ctx;
}> {
  const jar = new CookieJar();
  const signup = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
    },
    payload: {
      email,
      password: "TresoriumRentalPerf!2026",
      name,
    },
  });
  expect(signup.statusCode).toBe(200);
  jar.absorb(extractSetCookies(signup.headers));
  const userId = (signup.json() as { user: { id: string } }).user.id;
  await adminPool.query(
    'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
    [userId],
  );

  const csrfRes = await app.inject({
    method: "GET",
    url: "/api/security/csrf",
    headers: { origin: ORIGIN, cookie: jar.header() },
  });
  expect(csrfRes.statusCode).toBe(200);
  jar.absorb(extractSetCookies(csrfRes.headers));
  const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

  const wsRes = await adminPool.query<{ id: string }>(
    "SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid",
    [userId],
  );
  const workspaceId = wsRes.rows[0]!.id;

  return {
    jar,
    csrfToken,
    workspaceId,
    userId,
    ctx: {
      workspace_id: workspaceId,
      user_id: userId,
      role: "owner",
    },
  };
}

describe("M3v2-33 · Pure Rental Economic Performance (reconcile_rental_returns)", () => {
  it("reconciles exact plan vector: NOI 3000000n, CF 1000000n, ROI 10% (1/10), CoC 20% (1/5), principal & valueChange separately", () => {
    const report = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 3_600_000n,
      receivedMinor: 3_500_000n,
      operatingMinor: 600_000n,
      installmentsMinor: 1_200_000n,
      financingFeesMinor: 0n,
      principalMinor: 700_000n,
      capexMinor: 400_000n,
      priorCapexMinor: 0n,
      taxMinor: 300_000n,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 23_900_000n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          valuedOn: "2026-12-31",
          valueMinor: 31_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      datedReceipts: [{ day: "2026-12-31", minor: 3_500_000n }],
      datedOperating: [{ day: "2026-12-31", minor: 600_000n }],
      datedInstallments: [{ day: "2026-12-31", minor: 1_200_000n }],
      datedCapex: [{ day: "2026-01-01", minor: 400_000n }],
      datedTaxFlows: [{ day: "2026-12-31", minor: 300_000n }],
    });

    expect(report.version).toBe(RENTAL_PERFORMANCE_CALC_VERSION);
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.value).not.toBeNull();

    const { noi, cf, roi, cashOnCash, xirr: xirrRatio, principal, valueChange } =
      report.value!;
    expect([noi, cf]).toEqual([3_000_000n, 1_000_000n]);
    expect(roi).toEqual({ n: 1n, d: 10n });
    expect(cashOnCash).toEqual({ n: 1n, d: 5n });
    expect(principal).toBe(700_000n);
    expect(valueChange).toBe(2_000_000n);

    // Verify XIRR independently with CAPEX counted EXACTLY ONCE:
    // 2026-01-01: -5_000_000 (initial equity) - 400_000 (CAPEX once) = -5_400_000
    // 2026-12-31: +3_500_000 - 600_000 - 1_200_000 - 300_000 + (31_000_000 - 23_900_000) = +8_500_000
    const expectedXirr = xirr([
      { day: "2026-01-01", minor: -5_000_000n },
      { day: "2026-01-01", minor: -400_000n },
      { day: "2026-12-31", minor: 3_500_000n - 600_000n - 1_200_000n - 300_000n },
      { day: "2026-12-31", minor: 31_000_000n - 23_900_000n },
    ]);
    const doubleCountedCapexXirr = xirr([
      { day: "2026-01-01", minor: -5_000_000n },
      { day: "2026-01-01", minor: -800_000n },
      { day: "2026-12-31", minor: 3_500_000n - 600_000n - 1_200_000n - 300_000n },
      { day: "2026-12-31", minor: 31_000_000n - 23_900_000n },
    ]);
    expect(xirrRatio).not.toBeNull();
    expect(xirrRatio).toEqual(expectedXirr);
    expect(xirrRatio).not.toEqual(doubleCountedCapexXirr);
    expect(ratioToBps(xirrRatio!)).toBeGreaterThan(5000n);
  });

  it("does NOT extrapolate incomplete years: returns roi=null and cashOnCash=null with incomplete_year_no_extrapolation", () => {
    const halfYear = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2026-07-01" },
      asOf: "2026-06-30",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 1_800_000n,
      receivedMinor: 1_800_000n,
      operatingMinor: 300_000n,
      installmentsMinor: 600_000n,
      principalMinor: 350_000n,
      capexMinor: 400_000n,
      taxMinor: 150_000n,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 24_250_000n,
      appraisals: [],
    });

    expect(halfYear.value).not.toBeNull();
    expect(halfYear.value!.noi).toBe(1_500_000n);
    expect(halfYear.value!.cf).toBe(350_000n);
    expect(halfYear.value!.roi).toBeNull();
    expect(halfYear.value!.cashOnCash).toBeNull();
    expect(halfYear.complete).toBe(false);
    expect(halfYear.missing).toContain("incomplete_year_no_extrapolation");

    // Also when requested period is a full year but acquisition happened mid-year (ownership clipping)
    const midYearAcq = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-05-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 2_400_000n,
      receivedMinor: 2_400_000n,
      operatingMinor: 400_000n,
      installmentsMinor: 800_000n,
      principalMinor: 400_000n,
      capexMinor: 0n,
      taxMinor: 204_000n,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 24_200_000n,
      appraisals: [],
    });
    expect(midYearAcq.value!.roi).toBeNull();
    expect(midYearAcq.value!.cashOnCash).toBeNull();
    expect(midYearAcq.missing).toContain("incomplete_year_no_extrapolation");

    // I3: Full calendar year whose end date is AFTER asOf (unfinished current year) MUST NOT emit roi/cashOnCash!
    const unfinishedYear = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-06-15",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 1_800_000n,
      receivedMinor: 1_800_000n,
      operatingMinor: 300_000n,
      installmentsMinor: 600_000n,
      principalMinor: 350_000n,
      capexMinor: 0n,
      taxMinor: 153_000n,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 24_250_000n,
      appraisals: [],
    });
    expect(unfinishedYear.complete).toBe(false);
    expect(unfinishedYear.value!.roi).toBeNull();
    expect(unfinishedYear.value!.cashOnCash).toBeNull();
    expect(unfinishedYear.missing).toContain("incomplete_year_no_extrapolation");
  });

  it("handles zero cost basis, missing/zero equity, missing private tax, and shared-view tax hiding with explicit reasons", () => {
    const zeroBasisAndMissingEquity = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 0n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: null,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 1_200_000n,
      receivedMinor: 1_200_000n,
      operatingMinor: 200_000n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 102_000n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [],
    });
    expect(zeroBasisAndMissingEquity.value!.roi).toBeNull();
    expect(zeroBasisAndMissingEquity.value!.cashOnCash).toBeNull();
    expect(zeroBasisAndMissingEquity.missing).toContain("zero_cost_basis");
    expect(zeroBasisAndMissingEquity.missing).toContain("missing_equity");

    const zeroEquity = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 20_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 0n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 2_000_000n,
      receivedMinor: 2_000_000n,
      operatingMinor: 0n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 170_000n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [],
    });
    expect(zeroEquity.value!.roi).toEqual({ n: 1n, d: 10n });
    expect(zeroEquity.value!.cashOnCash).toBeNull();
    expect(zeroEquity.missing).toContain("zero_equity");

    // Shared view hiding private tax -> cf=null, cashOnCash=null, xirr=null while noi & roi work!
    const sharedHidden = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 3_600_000n,
      receivedMinor: 3_500_000n,
      operatingMinor: 600_000n,
      installmentsMinor: 1_200_000n,
      principalMinor: 700_000n,
      capexMinor: 400_000n,
      taxMinor: null,
      taxHiddenInSharedView: true,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 23_900_000n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          valuedOn: "2026-12-31",
          valueMinor: 28_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
    });
    expect(sharedHidden.value!.noi).toBe(3_000_000n);
    expect(sharedHidden.value!.roi).toEqual({ n: 1n, d: 10n });
    expect(sharedHidden.value!.principal).toBe(700_000n);
    expect(sharedHidden.value!.valueChange).toBe(-1_000_000n); // depreciation is negative
    expect(sharedHidden.value!.cf).toBeNull();
    expect(sharedHidden.value!.cashOnCash).toBeNull();
    expect(sharedHidden.value!.xirr).toBeNull();
    expect(sharedHidden.missing).toContain("private_tax_hidden_in_shared_view");

    // Missing receipt FX (receivedMinor: null) -> nullifies cf, cashOnCash, and xirr while preserving NOI & ROI
    const missingReceiptFx = analyzeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 29_000_000n,
      purchaseFeesMinor: 600_000n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 3_600_000n,
      receivedMinor: null,
      operatingMinor: 600_000n,
      installmentsMinor: 1_200_000n,
      principalMinor: 700_000n,
      capexMinor: 400_000n,
      taxMinor: 300_000n,
      startDebtMinor: 24_600_000n,
      endDebtMinor: 23_900_000n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000099",
          valuedOn: "2026-12-31",
          valueMinor: 31_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      extraMissing: ["missing_fx_rate:EUR->PLN", "missing_receipt_fx"],
    });
    expect(missingReceiptFx.components.receivedMinor).toBeNull();
    expect(missingReceiptFx.report.complete).toBe(false);
    expect(missingReceiptFx.report.value!.noi).toBe(3_000_000n);
    expect(missingReceiptFx.report.value!.roi).toEqual({ n: 1n, d: 10n });
    expect(missingReceiptFx.report.value!.cf).toBeNull();
    expect(missingReceiptFx.report.value!.cashOnCash).toBeNull();
    expect(missingReceiptFx.report.value!.xirr).toBeNull();
    expect(missingReceiptFx.xirrSchedule).toEqual([]);
    expect(missingReceiptFx.report.missing).toContain("missing_receipt_fx");
  });

  it("handles XIRR edge cases: ambiguous multiple sign changes, no sign change, disposal proceeds, and same-day/purchase appraisal filtering", () => {
    // 1. Multiple sign changes (-, +, -, +) -> xirr = null with xirr_ambiguous_root
    const ambiguous = analyzeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 20_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 3_000_000n,
      receivedMinor: 3_000_000n,
      operatingMinor: 0n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 4_000_000n,
      taxMinor: 255_000n,
      startDebtMinor: 15_000_000n,
      endDebtMinor: 15_000_000n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          valuedOn: "2026-12-31",
          valueMinor: 22_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      datedReceipts: [{ day: "2026-03-01", minor: 3_000_000n }],
      datedCapex: [{ day: "2026-06-01", minor: 4_000_000n }],
      datedTaxFlows: [{ day: "2026-12-31", minor: 255_000n }],
    });
    expect(ambiguous.report.value!.xirr).toBeNull();
    expect(ambiguous.report.missing).toContain("xirr_ambiguous_root");

    // 1b. No sign change (all outflows: terminal net equity <= 0 because debt > value) -> xirr_no_sign_change
    const noSignChange = analyzeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 20_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 5_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 0n,
      receivedMinor: 0n,
      operatingMinor: 100_000n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 0n,
      startDebtMinor: 15_000_000n,
      endDebtMinor: 15_000_000n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000019",
          valuedOn: "2026-12-31",
          valueMinor: 14_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
    });
    expect(noSignChange.report.value!.xirr).toBeNull();
    expect(noSignChange.report.missing).toContain("xirr_no_sign_change");

    // 2. Disposal proceeds net of debt at disposal + same-day appraisal collapsing / purchase exclusion
    const disposed = analyzeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 10_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 10_000_000n,
      disposedOn: "2026-12-31",
      disposalProceedsMinor: 11_000_000n,
      dueMinor: 1_200_000n,
      receivedMinor: 1_200_000n,
      operatingMinor: 200_000n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 100_000n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [],
      datedReceipts: [{ day: "2026-12-31", minor: 1_200_000n }],
      datedOperating: [{ day: "2026-12-31", minor: 200_000n }],
      datedTaxFlows: [{ day: "2026-12-31", minor: 100_000n }],
    });
    expect(disposed.endValuation?.source).toBe("disposal");
    expect(disposed.report.value!.valueChange).toBe(1_000_000n);
    expect(disposed.report.value!.xirr).not.toBeNull();
    // -10_000_000 on 2026-01-01 -> +11_900_000 on 2026-12-31 (~19% annual return)
    expect(ratioToBps(disposed.report.value!.xirr!)).toBeGreaterThan(1850n);
    expect(ratioToBps(disposed.report.value!.xirr!)).toBeLessThan(1950n);

    // 3. Purchase appraisal on acquisition day must NOT masquerade as closing valuation
    const purchaseOnly = computeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 20_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 20_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 2_000_000n,
      receivedMinor: 2_000_000n,
      operatingMinor: 0n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 170_000n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000011",
          valuedOn: "2026-01-01",
          valueMinor: 20_000_000n,
          sourceCurrency: "PLN",
          method: "purchase",
          fxMissing: false,
        },
      ],
    });
    expect(purchaseOnly.value!.valueChange).toBeNull();
    expect(purchaseOnly.value!.xirr).toBeNull();
    expect(purchaseOnly.missing).toContain("missing_end_valuation");

    // 4. Same-day appraisal corrections collapse to latest (createdAt DESC, id DESC)
    const collapsed = analyzeRentalPerformance({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 20_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 20_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 2_000_000n,
      receivedMinor: 2_000_000n,
      operatingMinor: 0n,
      installmentsMinor: 0n,
      principalMinor: 0n,
      capexMinor: 0n,
      taxMinor: 170_000n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000020",
          valuedOn: "2026-12-31",
          valueMinor: 21_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
          createdAt: "2026-12-31T08:00:00.000Z",
        },
        {
          id: "00000000-0000-4000-8000-000000000021",
          valuedOn: "2026-12-31",
          valueMinor: 22_500_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
          createdAt: "2026-12-31T12:00:00.000Z",
        },
      ],
    });
    expect(collapsed.endValuation?.valueMinor).toBe(22_500_000n);
    expect(collapsed.report.value!.valueChange).toBe(2_500_000n);
  });
});

describe("M3v2-33 · Rental Performance API, Shared-View Privacy & Guard Matrix", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let storageDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let testNow = "2027-02-01T12:00:00.000Z";

  beforeAll(async () => {
    db = await createTestDatabase();
    const freshUrl = await db.createFreshDatabase();
    const res = await migrate({ connectionString: freshUrl });
    expect(res.appliedVersions).toEqual(await getExpectedMigrationVersions());

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl),
    );

    storageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-rental-perf-test-"),
    );
    storage = createDiskStorageBackend(path.join(storageDir, "docs"));
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    const authOptions: AuthOptions = {
      secret: "tresorium-m3v2-33-test-secret-0123456789abcdef",
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      keyring,
    };

    app = await buildServer({
      logger: false,
      databaseUrl: freshUrl,
      scopePool: appPool,
      staticDir: false,
      authOptions,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(storageDir, "buf"),
      rateLimit: false,
      jobs: false,
      now: () => testNow,
    });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (storageDir) {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("reconciles end-to-end DB + GET /api/v1/assets/:id/rental-performance with RentLedger, PropertyCosts, and private RentalTax", async () => {
    const user = await signupAndLogin(
      app,
      adminPool,
      "landlord-perf@example.com",
      "Landlord Perf",
    );

    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload,
      });

    const put = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "PUT",
        url,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload,
      });

    // Enable investments_net_worth & asset_costs modules
    const modRes = await put("/api/v1/modules", {
      enabledModules: ["investments_net_worth", "asset_costs"],
    });
    expect(modRes.statusCode, modRes.body).toBe(200);

    // Create checking account
    const accRes = await post("/api/v1/accounts", {
      name: "Rental Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "10000000",
      openingBalanceOn: "2026-01-01",
    });
    expect(accRes.statusCode, accRes.body).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    // Create real-estate property (290k PLN acquisition on 2026-01-01)
    const propRes = await post("/api/v1/assets/properties", {
      name: "Mieszkanie Mokotow",
      assetKind: "real_estate",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: "29000000",
      visibility: "private",
    });
    expect(propRes.statusCode, propRes.body).toBe(201);
    const propJson = propRes.json() as {
      property: { id: string; revision: string };
    };
    const assetId = propJson.property.id;

    // Set profile (purchase fees 6k, invested equity 50k -> total cost basis with 4k capex = 300k),
    // rent usage period, and 100% ownership
    const usageRes = await put(`/api/v1/assets/${assetId}/usage`, {
      revision: propJson.property.revision,
      profile: {
        areaMilliM2: "50000",
        purchaseFeesMinor: "600000",
        equityMinor: "5000000",
      },
      usagePeriods: [
        { fromDay: "2026-01-01", toDay: null, kind: "rent" },
      ],
      ownershipPeriods: [
        { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "1" },
      ],
    });
    expect(usageRes.statusCode, usageRes.body).toBe(200);
    const usageId = (
      usageRes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    // Create mortgage linked to property (246k PLN started 2026-01-01)
    const loanRes = await post("/api/v1/assets/loans", {
      name: "Mortgage Mokotow",
      propertyId: assetId,
      loanKind: "mortgage",
      currency: "PLN",
      principalMinor: "24600000",
      currentBalanceMinor: "24600000",
      annualRateBps: 500,
      termMonths: 360,
      remainingMonths: 360,
      scheduledPaymentMinor: "1200000",
      startedOn: "2026-01-01",
      visibility: "private",
    });
    expect(loanRes.statusCode, loanRes.body).toBe(201);
    const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

    // Record rent due: 36,000 PLN on 2026-12-01
    const dueRes = await post(`/api/v1/assets/${assetId}/rent/dues`, {
      usageId,
      dueOn: "2026-12-01",
      minor: "3600000",
      currency: "PLN",
    });
    expect(dueRes.statusCode, dueRes.body).toBe(201);
    const dueId = (dueRes.json() as { due: { id: string } }).due.id;

    // Record rent inflow tx (35,000 PLN rent) + separate confirmed pass-through utilities tx (2,000 PLN)
    const rentTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-12-31",
      amountMinor: "3500000",
      payee: "Tenant Jan",
      title: "Annual rent payment",
    });
    expect(rentTxRes.statusCode, rentTxRes.body).toBe(201);
    const rentTxId = (rentTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const ptTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-12-31",
      amountMinor: "200000",
      payee: "Tenant Jan",
      title: "Utilities pass-through",
    });
    expect(ptTxRes.statusCode, ptTxRes.body).toBe(201);
    const ptTxId = (ptTxRes.json() as { transaction: { id: string } })
      .transaction.id;

    const rcpt1 = await post(`/api/v1/assets/${assetId}/rent/receipts`, {
      dueId,
      transactionId: rentTxId,
      minor: "3500000",
      classification: "rent",
      confirmed: true,
    });
    expect(rcpt1.statusCode, rcpt1.body).toBe(201);

    const rcpt2 = await post(`/api/v1/assets/${assetId}/rent/receipts`, {
      dueId,
      transactionId: ptTxId,
      minor: "200000",
      classification: "pass_through",
      confirmed: true,
    });
    expect(rcpt2.statusCode, rcpt2.body).toBe(201);

    // Record refundable deposit (4,000 PLN) — MUST NOT affect NOI, CF, ROI, CoC, or XIRR
    const depTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-01-02",
      amountMinor: "400000",
      payee: "Tenant Jan",
      title: "Security deposit",
    });
    expect(depTxRes.statusCode, depTxRes.body).toBe(201);
    const depRes = await post(`/api/v1/assets/${assetId}/rent/deposits`, {
      kind: "received",
      minor: "400000",
      currency: "PLN",
      transactionId: (depTxRes.json() as { transaction: { id: string } })
        .transaction.id,
    });
    expect(depRes.statusCode, depRes.body).toBe(201);

    // Operating cost: 6,000 PLN on 2026-12-31
    const opTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-12-31",
      amountMinor: "-600000",
      payee: "Wspolnota",
      title: "Annual HOA",
    });
    expect(opTxRes.statusCode, opTxRes.body).toBe(201);
    const opTx = (
      opTxRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;
    const opAlloc = await put(`/api/v1/transactions/${opTx.id}/asset-parts`, {
      revision: opTx.revision,
      parts: [{ assetId, splitId: null, minor: "600000", kind: "admin_hoa" }],
    });
    expect(opAlloc.statusCode, opAlloc.body).toBe(200);

    // CAPEX: 4,000 PLN on 2026-01-01 (counted ONCE!)
    const capexTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-01-01",
      amountMinor: "-400000",
      payee: "Ekipa Remontowa",
      title: "Bathroom refresh",
    });
    expect(capexTxRes.statusCode, capexTxRes.body).toBe(201);
    const capexTx = (
      capexTxRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;
    const capexAlloc = await put(
      `/api/v1/transactions/${capexTx.id}/asset-parts`,
      {
        revision: capexTx.revision,
        parts: [
          { assetId, splitId: null, minor: "400000", kind: "renovation" },
        ],
      },
    );
    expect(capexAlloc.statusCode, capexAlloc.body).toBe(200);

    // Loan installment: 12,000 PLN total on 2026-12-31 (exact principal+extra from loan engine)
    const instTxRes = await post("/api/v1/transactions", {
      accountId,
      bookedOn: "2026-12-31",
      amountMinor: "-1200000",
      payee: "Bank Mortgage",
      title: "Mortgage payment",
    });
    expect(instTxRes.statusCode, instTxRes.body).toBe(201);
    const instTxId = (instTxRes.json() as { transaction: { id: string } })
      .transaction.id;
    const instRes = await post(`/api/v1/assets/loans/${loanId}/installments`, {
      paidOn: "2026-12-31",
      paymentMinor: "1200000",
      linkedTransactionId: instTxId,
    });
    expect(instRes.statusCode, instRes.body).toBe(201);
    const instJson = instRes.json() as {
      installment: {
        principal: { minor: string };
        extra: { minor: string };
      };
    };
    const expectedPrincipal =
      BigInt(instJson.installment.principal.minor) +
      BigInt(instJson.installment.extra.minor);

    // Closing appraisal: 310,000 PLN on 2026-12-31
    const apprRes = await post(`/api/v1/assets/properties/${assetId}/appraisals`, {
      valuedOn: "2026-12-31",
      valueMinor: "31000000",
      method: "appraisal",
    });
    expect(apprRes.statusCode, apprRes.body).toBe(201);

    // Polish ryczałt on 35,000 PLN (3_500_000n) @ 8.5% = 297_500n
    // NOI = 3_600_000 - 600_000 = 3_000_000n
    // CF = 3_500_000 - 600_000 - 1_200_000 - 297_500 - 400_000 = 1_002_500n
    // ROI = 3_000_000 / (29_000_000 + 600_000 + 400_000) = 3_000_000 / 30_000_000 = 1/10
    // CoC = 1_002_500 / 5_000_000 = 401 / 2000
    const [domainPerf, domainLedger, domainCosts] = await withScope(
      user.ctx,
      async (tx) => {
        const period = { from: "2026-01-01", to: "2027-01-01" };
        const p = await getRentalPerformance(tx, user.ctx, assetId, period, {
          now: () => testNow,
        });
        const l = await rentLedger(tx, assetId, period);
        const c = await getPropertyCosts(tx, assetId, period);
        return [p, l, c] as const;
      },
      { pool: appPool },
    );

    expect(domainLedger.value?.due).toBe(3_600_000n);
    expect(domainLedger.value?.received).toBe(3_500_000n);
    expect(domainLedger.value?.passThrough).toBe(200_000n);
    expect(domainLedger.value?.depositLiability).toBe(400_000n);
    expect(domainCosts.value?.operating).toBe(600_000n);
    expect(domainCosts.value?.capex).toBe(400_000n);
    expect(domainCosts.value?.debtService).toBe(1_200_000n);

    expect(domainPerf.complete).toBe(true);
    expect(domainPerf.missing).toEqual([]);
    expect(domainPerf.value).not.toBeNull();
    expect(domainPerf.value!.noi).toBe(3_000_000n);
    expect(domainPerf.value!.cf).toBe(1_002_500n);
    expect(domainPerf.value!.roi).toEqual({ n: 1n, d: 10n });
    expect(domainPerf.value!.cashOnCash).toEqual({ n: 401n, d: 2000n });
    expect(domainPerf.value!.principal).toBe(expectedPrincipal);
    expect(domainPerf.value!.valueChange).toBe(2_000_000n);
    expect(domainPerf.value!.xirr).not.toBeNull();

    // HTTP route check
    const httpRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${assetId}/rental-performance?from=2026-01-01&to=2027-01-01&view=mine`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(httpRes.statusCode, httpRes.body).toBe(200);
    const body = httpRes.json() as {
      taxHiddenInSharedView: boolean;
      isFullYear: boolean;
      report: {
        complete: boolean;
        value: {
          noi: string;
          cf: string | null;
          roi: { n: string; d: string } | null;
          cashOnCash: { n: string; d: string } | null;
          xirr: { n: string; d: string } | null;
          principal: string;
          valueChange: string | null;
        };
      };
      components: { taxMinor: string | null; costBasisMinor: string | null };
    };
    expect(body.taxHiddenInSharedView).toBe(false);
    expect(body.isFullYear).toBe(true);
    expect(body.report.complete).toBe(true);
    expect(body.report.value.noi).toBe("3000000");
    expect(body.report.value.cf).toBe("1002500");
    expect(body.report.value.roi).toEqual({ n: "1", d: "10" });
    expect(body.report.value.cashOnCash).toEqual({ n: "401", d: "2000" });
    expect(body.report.value.principal).toBe(expectedPrincipal.toString(10));
    expect(body.report.value.valueChange).toBe("2000000");
    expect(body.report.value.xirr).not.toBeNull();
    expect(body.components.taxMinor).toBe("297500");
    expect(body.components.costBasisMinor).toBe("30000000");

    // Incomplete year via HTTP -> no extrapolation (roi=null, cashOnCash=null, incomplete_year_no_extrapolation)
    const partialRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${assetId}/rental-performance?from=2026-01-01&to=2026-07-01&view=mine`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(partialRes.statusCode, partialRes.body).toBe(200);
    const partialBody = partialRes.json() as {
      isFullYear: boolean;
      report: {
        complete: boolean;
        missing: string[];
        value: { roi: unknown; cashOnCash: unknown };
      };
    };
    expect(partialBody.isFullYear).toBe(false);
    expect(partialBody.report.complete).toBe(false);
    expect(partialBody.report.value.roi).toBeNull();
    expect(partialBody.report.value.cashOnCash).toBeNull();
    expect(partialBody.report.missing).toContain(
      "incomplete_year_no_extrapolation",
    );

    // Regression #3: archiving a paid-off/historical loan MUST preserve its historical
    // debt service & principal paydown, staying 100% consistent with getPropertyCosts.debtService
    await adminPool.query(
      "UPDATE public.loans SET archived_at = now() WHERE id = $1::uuid",
      [loanId],
    );
    const [perfArchivedLoan, costsArchivedLoan] = await withScope(
      user.ctx,
      async (tx) => {
        const period = { from: "2026-01-01", to: "2027-01-01" };
        const p = await getRentalPerformance(tx, user.ctx, assetId, period, {
          now: () => testNow,
        });
        const c = await getPropertyCosts(tx, assetId, period);
        return [p, c] as const;
      },
      { pool: appPool },
    );
    expect(costsArchivedLoan.value?.debtService).toBe(1_200_000n);
    expect(perfArchivedLoan.complete).toBe(true);
    expect(perfArchivedLoan.value!.principal).toBe(expectedPrincipal);
    expect(perfArchivedLoan.value!.cf).toBe(1_002_500n);

    // Regression #1 (DB/API): EUR property with EUR receipt and missing NBP FX quote
    // must keep NOI & ROI intact in EUR while nullifying CF, Cash-on-Cash, and XIRR (never mixing currencies)
    const eurAccRes = await post("/api/v1/accounts", {
      name: "Rental EUR Checking",
      kind: "checking",
      currency: "EUR",
      visibility: "private",
      openingBalanceMinor: "100000",
      openingBalanceOn: "2026-01-01",
    });
    expect(eurAccRes.statusCode, eurAccRes.body).toBe(201);
    const eurAccId = (eurAccRes.json() as { account: { id: string } }).account
      .id;
    const eurPropRes = await post("/api/v1/assets/properties", {
      name: "EUR Flat Berlin",
      assetKind: "real_estate",
      currency: "EUR",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: "20000000",
      visibility: "private",
    });
    expect(eurPropRes.statusCode, eurPropRes.body).toBe(201);
    const eurProp = (
      eurPropRes.json() as { property: { id: string; revision: string } }
    ).property;
    const eurUsageRes = await put(`/api/v1/assets/${eurProp.id}/usage`, {
      revision: eurProp.revision,
      profile: { purchaseFeesMinor: "0", equityMinor: "5000000" },
      usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "rent" }],
      ownershipPeriods: [
        { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "1" },
      ],
    });
    expect(eurUsageRes.statusCode, eurUsageRes.body).toBe(200);
    const eurUsageId = (
      eurUsageRes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;
    const eurDueRes = await post(`/api/v1/assets/${eurProp.id}/rent/dues`, {
      usageId: eurUsageId,
      dueOn: "2026-06-15",
      minor: "2000000",
      currency: "EUR",
    });
    expect(eurDueRes.statusCode, eurDueRes.body).toBe(201);
    const eurDueId = (eurDueRes.json() as { due: { id: string } }).due.id;
    const eurTxRes = await post("/api/v1/transactions", {
      accountId: eurAccId,
      bookedOn: "2026-06-15",
      amountMinor: "2000000",
      payee: "EUR Tenant",
      title: "Foreign currency rent",
    });
    expect(eurTxRes.statusCode, eurTxRes.body).toBe(201);
    const eurTxId = (eurTxRes.json() as { transaction: { id: string } })
      .transaction.id;
    const eurRcptRes = await post(
      `/api/v1/assets/${eurProp.id}/rent/receipts`,
      {
        dueId: eurDueId,
        transactionId: eurTxId,
        minor: "2000000",
        classification: "rent",
        confirmed: true,
      },
    );
    expect(eurRcptRes.statusCode, eurRcptRes.body).toBe(201);

    const missingFxRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${eurProp.id}/rental-performance?from=2026-01-01&to=2027-01-01&view=mine`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(missingFxRes.statusCode, missingFxRes.body).toBe(200);
    const missingFxBody = missingFxRes.json() as {
      components: { receivedMinor: string | null; taxMinor: string | null };
      xirrSchedule: unknown[];
      report: {
        complete: boolean;
        missing: string[];
        value: {
          noi: string;
          cf: string | null;
          roi: { n: string; d: string } | null;
          cashOnCash: { n: string; d: string } | null;
          xirr: { n: string; d: string } | null;
        };
      };
    };
    expect(missingFxBody.report.complete).toBe(false);
    expect(missingFxBody.report.value.noi).toBe("2000000");
    expect(missingFxBody.report.value.roi).toEqual({ n: "1", d: "10" });
    expect(missingFxBody.components.taxMinor).toBeNull();
    expect(missingFxBody.report.value.cf).toBeNull();
    expect(missingFxBody.report.value.cashOnCash).toBeNull();
    expect(missingFxBody.report.value.xirr).toBeNull();
    expect(missingFxBody.xirrSchedule).toEqual([]);
    expect(missingFxBody.report.missing).toContain("missing_fx_rate");

    // Non-real_estate asset (vehicle) -> 422 REAL_ESTATE_ONLY
    const carRes = await post("/api/v1/assets/properties", {
      name: "Skoda Octavia",
      assetKind: "vehicle",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: "12000000",
      visibility: "private",
    });
    expect(carRes.statusCode, carRes.body).toBe(201);
    const carId = (carRes.json() as { property: { id: string } }).property.id;
    const carPerf = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${carId}/rental-performance?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(carPerf.statusCode).toBe(422);
    expect((carPerf.json() as { code: string }).code).toBe("REAL_ESTATE_ONLY");

    // PAT auth -> 403 (session-only)
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Read Finance PAT",
        scopes: ["read:finance"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode, patRes.body).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;
    const patPerf = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${assetId}/rental-performance?from=2026-01-01&to=2027-01-01`,
      headers: { authorization: `Bearer ${patToken}` },
    });
    expect(patPerf.statusCode).toBe(403);

    // Disabled asset_costs module -> 403
    const disRes = await put("/api/v1/modules", {
      enabledModules: ["investments_net_worth"],
    });
    expect(disRes.statusCode, disRes.body).toBe(200);
    const modDisabledPerf = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${assetId}/rental-performance?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(modDisabledPerf.statusCode).toBe(403);
  });

  it("hides private taxpayer tax completely in shared view (view=ours), enforces 404 on private/cross-scope assets, and passes EN/PL locale parity", async () => {
    const alice = await signupAndLogin(
      app,
      adminPool,
      "alice-shared-perf@example.com",
      "Alice",
    );
    const bob = await signupAndLogin(
      app,
      adminPool,
      "bob-shared-perf@example.com",
      "Bob",
    );

    // Alice creates a household workspace & invites Bob
    const hhRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: {
        origin: ORIGIN,
        cookie: alice.jar.header(),
        "x-csrf-token": alice.csrfToken,
        "x-workspace-id": alice.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "Alice & Bob Home",
        kind: "household",
        country: "PL",
        baseCurrency: "PLN",
      },
    });
    expect(hhRes.statusCode, hhRes.body).toBe(201);
    const hhId = (hhRes.json() as { workspace: { id: string } }).workspace.id;

    const aliceHeaders = (idemp = false) => ({
      origin: ORIGIN,
      cookie: alice.jar.header(),
      "x-csrf-token": alice.csrfToken,
      "x-workspace-id": hhId,
      "content-type": "application/json",
      ...(idemp ? { "idempotency-key": crypto.randomUUID() } : {}),
    });

    // Enable household, investments_net_worth & asset_costs in household
    const modRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: aliceHeaders(true),
      payload: {
        enabledModules: ["household", "investments_net_worth", "asset_costs"],
      },
    });
    expect(modRes.statusCode, modRes.body).toBe(200);

    // Invite Bob & accept
    const invRes = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites",
      headers: aliceHeaders(false),
      payload: { email: "bob-shared-perf@example.com", role: "member" },
    });
    expect(invRes.statusCode, invRes.body).toBe(201);
    const inviteToken = (invRes.json() as { token: string }).token;

    const accInv = await app.inject({
      method: "POST",
      url: "/api/v1/household/invites/accept",
      headers: {
        origin: ORIGIN,
        cookie: bob.jar.header(),
        "x-csrf-token": bob.csrfToken,
        "content-type": "application/json",
      },
      payload: { token: inviteToken },
    });
    expect(accInv.statusCode, accInv.body).toBe(200);

    // Create a SHARED property (acquired 2025-01-01 so we can verify multi-year view=all tax lookup!)
    // and a PRIVATE property for Alice in the household
    const sharedPropRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: aliceHeaders(true),
      payload: {
        name: "Shared Flat",
        assetKind: "real_estate",
        currency: "PLN",
        acquiredOn: "2025-01-01",
        acquisitionCostMinor: "20000000",
        visibility: "shared",
      },
    });
    expect(sharedPropRes.statusCode, sharedPropRes.body).toBe(201);
    const sharedProp = (
      sharedPropRes.json() as { property: { id: string; revision: string } }
    ).property;

    const privPropRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: aliceHeaders(true),
      payload: {
        name: "Alice Private Studio",
        assetKind: "real_estate",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "15000000",
        visibility: "private",
      },
    });
    expect(privPropRes.statusCode, privPropRes.body).toBe(201);
    const privPropId = (privPropRes.json() as { property: { id: string } })
      .property.id;

    // Set usage & equity on shared property (rented from 2025-01-01; zero receipts in 2025, 20k in 2026)
    const sharedUsageRes = await app.inject({
      method: "PUT",
      url: `/api/v1/assets/${sharedProp.id}/usage`,
      headers: aliceHeaders(true),
      payload: {
        revision: sharedProp.revision,
        profile: { purchaseFeesMinor: "0", equityMinor: "5000000" },
        usagePeriods: [{ fromDay: "2025-01-01", toDay: null, kind: "rent" }],
        ownershipPeriods: [
          { fromDay: "2025-01-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      },
    });
    expect(sharedUsageRes.statusCode).toBe(200);
    const sharedUsageId = (
      sharedUsageRes.json() as { usagePeriods: Array<{ id: string }> }
    ).usagePeriods[0]!.id;

    // Shared checking account + actual 2026 rent receipt (20,000 PLN); 2025 has 0 receipts
    const sharedAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: aliceHeaders(true),
      payload: {
        name: "Shared Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2025-01-01",
      },
    });
    expect(sharedAccRes.statusCode, sharedAccRes.body).toBe(201);
    const sharedAccId = (sharedAccRes.json() as { account: { id: string } })
      .account.id;

    // Rent due 20,000 PLN on shared property (NOI = 20,000 PLN, ROI = 20k/200k = 1/10)
    const dueRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${sharedProp.id}/rent/dues`,
      headers: aliceHeaders(true),
      payload: {
        usageId: sharedUsageId,
        dueOn: "2026-06-01",
        minor: "2000000",
        currency: "PLN",
      },
    });
    expect(dueRes.statusCode).toBe(201);
    const sharedDueId = (dueRes.json() as { due: { id: string } }).due.id;

    const sharedRentTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: aliceHeaders(true),
      payload: {
        accountId: sharedAccId,
        bookedOn: "2026-06-01",
        amountMinor: "2000000",
        payee: "Shared Tenant",
        title: "2026 Rent",
      },
    });
    expect(sharedRentTxRes.statusCode, sharedRentTxRes.body).toBe(201);
    const sharedRentTxId = (
      sharedRentTxRes.json() as { transaction: { id: string } }
    ).transaction.id;

    const sharedRcptRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${sharedProp.id}/rent/receipts`,
      headers: aliceHeaders(true),
      payload: {
        dueId: sharedDueId,
        transactionId: sharedRentTxId,
        minor: "2000000",
        classification: "rent",
        confirmed: true,
      },
    });
    expect(sharedRcptRes.statusCode, sharedRcptRes.body).toBe(201);

    // Alice records private rental tax inputs crossing 100k threshold — must NEVER leak into view=ours!
    const taxRes = await app.inject({
      method: "PUT",
      url: "/api/v1/rental-tax/2026",
      headers: aliceHeaders(true),
      payload: {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        inputs: [
          {
            propertyRef: sharedProp.id,
            day: "2026-06-01",
            eligibleMinor: "2000000",
            related: false,
            confirmed: true,
          },
          {
            propertyRef: "secret-alice-other-flat",
            day: "2026-07-01",
            eligibleMinor: "12000000",
            related: false,
            confirmed: true,
          },
        ],
      },
    });
    expect(taxRes.statusCode).toBe(200);

    // 1. view=ours on shared property (as Alice AND as Bob) -> NO private tax leaked!
    for (const viewer of [alice, bob]) {
      const oursRes = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${sharedProp.id}/rental-performance?from=2026-01-01&to=2027-01-01&view=ours`,
        headers: {
          origin: ORIGIN,
          cookie: viewer.jar.header(),
          "x-workspace-id": hhId,
        },
      });
      expect(oursRes.statusCode).toBe(200);
      const text = oursRes.body;
      expect(text).not.toContain("secret-alice-other-flat");
      expect(text).not.toContain("rental_tax_profile");
      expect(text).not.toContain("rental_tax_input");

      const json = oursRes.json() as {
        taxHiddenInSharedView: boolean;
        components: { taxMinor: string | null };
        xirrSchedule: unknown[];
        report: {
          complete: boolean;
          missing: string[];
          value: {
            noi: string;
            roi: { n: string; d: string } | null;
            cf: string | null;
            cashOnCash: { n: string; d: string } | null;
            xirr: { n: string; d: string } | null;
          };
        };
      };
      expect(json.taxHiddenInSharedView).toBe(true);
      expect(json.components.taxMinor).toBeNull();
      expect(json.xirrSchedule).toEqual([]);
      expect(json.report.value.noi).toBe("2000000");
      expect(json.report.value.roi).toEqual({ n: "1", d: "10" });
      expect(json.report.value.cf).toBeNull();
      expect(json.report.value.cashOnCash).toBeNull();
      expect(json.report.value.xirr).toBeNull();
      expect(json.report.missing).toContain("private_tax_hidden_in_shared_view");
    }

    // Regression #2: Multi-year [2025-01-01, 2027-01-01) shared-property lookup in view=all
    // must check per-year receipts so 2025 (0 receipts -> 0 tax) does not falsely fail taxOk
    // when 2026 has private tax allocation!
    const multiYearAllRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${sharedProp.id}/rental-performance?from=2025-01-01&to=2027-01-01&view=all`,
      headers: aliceHeaders(),
    });
    expect(multiYearAllRes.statusCode, multiYearAllRes.body).toBe(200);
    const multiYearBody = multiYearAllRes.json() as {
      taxHiddenInSharedView: boolean;
      fullYearsCount: number;
      components: { taxMinor: string | null };
      report: {
        missing: string[];
        value: { cf: string | null; cashOnCash: { n: string; d: string } | null };
      };
    };
    expect(multiYearBody.taxHiddenInSharedView).toBe(false);
    expect(multiYearBody.fullYearsCount).toBe(2);
    expect(multiYearBody.components.taxMinor).not.toBeNull();
    expect(BigInt(multiYearBody.components.taxMinor!)).toBeGreaterThan(0n);
    expect(multiYearBody.report.value.cf).not.toBeNull();
    expect(multiYearBody.report.value.cashOnCash).not.toBeNull();
    expect(multiYearBody.report.missing).not.toContain(
      "missing_rental_tax_allocation",
    );

    // 2. view=ours on Alice's private property -> 404
    const privInOurs = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${privPropId}/rental-performance?from=2026-01-01&to=2027-01-01&view=ours`,
      headers: aliceHeaders(),
    });
    expect(privInOurs.statusCode).toBe(404);

    // 3. Bob accessing Alice's private property -> 404 (RLS isolation)
    const bobCrossScope = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${privPropId}/rental-performance?from=2026-01-01&to=2027-01-01&view=all`,
      headers: {
        origin: ORIGIN,
        cookie: bob.jar.header(),
        "x-workspace-id": hhId,
      },
    });
    expect(bobCrossScope.statusCode).toBe(404);

    // 4. EN/PL locale parity check
    await assertM3v2Namespaces();
  });

  it("enforces I3 (unfinished current year returns roi=null, cashOnCash=null), I5 (persisted mixed-excess verification reaches rental-performance & invalidates on revenue change), and I6 (confirmed owner_utilities included in receivedMinor/CF while pass_through excluded)", async () => {
    const user = await signupAndLogin(
      app,
      adminPool,
      "i3-i5-i6-perf@example.com",
      "Block2 Perf Landlord",
    );

    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload,
      });

    const put = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "PUT",
        url,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload,
      });

    expect(
      (
        await put("/api/v1/modules", {
          enabledModules: ["investments_net_worth", "asset_costs"],
        })
      ).statusCode,
    ).toBe(200);

    const accRes = await post("/api/v1/accounts", {
      name: "Block2 Checking",
      kind: "checking",
      currency: "PLN",
      visibility: "private",
      openingBalanceMinor: "10000000",
      openingBalanceOn: "2026-01-01",
    });
    expect(accRes.statusCode).toBe(201);
    const accId = (accRes.json() as { account: { id: string } }).account.id;

    // Helper to create a rented property with equity & appraisal
    const makeProp = async (name: string, acqCost: string, equity: string) => {
      const pRes = await post("/api/v1/assets/properties", {
        name,
        assetKind: "real_estate",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: acqCost,
        visibility: "private",
      });
      expect(pRes.statusCode).toBe(201);
      const p = (pRes.json() as { property: { id: string; revision: string } })
        .property;
      const uRes = await put(`/api/v1/assets/${p.id}/usage`, {
        revision: p.revision,
        profile: { purchaseFeesMinor: "0", equityMinor: equity },
        usagePeriods: [{ fromDay: "2026-01-01", toDay: null, kind: "rent" }],
        ownershipPeriods: [
          { fromDay: "2026-01-01", toDay: null, shareN: "1", shareD: "1" },
        ],
      });
      expect(uRes.statusCode).toBe(200);
      const usageId = (
        uRes.json() as { usagePeriods: Array<{ id: string }> }
      ).usagePeriods[0]!.id;
      return { id: p.id, usageId };
    };

    const propA = await makeProp("Prop A Unrelated", "20000000", "5000000");
    const propB = await makeProp("Prop B Related", "20000000", "5000000");

    // --- I6: Confirmed owner_utilities enters receivedMinor & CF; confirmed pass_through stays excluded ---
    const due2026 = await post(`/api/v1/assets/${propA.id}/rent/dues`, {
      usageId: propA.usageId,
      dueOn: "2026-03-01",
      minor: "1000000",
      currency: "PLN",
    });
    expect(due2026.statusCode).toBe(201);
    const due2026Id = (due2026.json() as { due: { id: string } }).due.id;

    const bookReceipt = async (
      propId: string,
      dueId: string,
      bookedOn: string,
      minor: string,
      classification: "rent" | "owner_utilities" | "pass_through",
    ) => {
      const txRes = await post("/api/v1/transactions", {
        accountId: accId,
        bookedOn,
        amountMinor: minor,
        payee: "Tenant",
        title: `${classification} ${bookedOn}`,
      });
      expect(txRes.statusCode).toBe(201);
      const rRes = await post(`/api/v1/assets/${propId}/rent/receipts`, {
        dueId,
        transactionId: (txRes.json() as { transaction: { id: string } })
          .transaction.id,
        minor,
        classification,
        confirmed: true,
      });
      expect(rRes.statusCode, rRes.body).toBe(201);
    };

    await bookReceipt(propA.id, due2026Id, "2026-03-01", "1000000", "rent");
    await bookReceipt(
      propA.id,
      due2026Id,
      "2026-03-05",
      "200000",
      "owner_utilities",
    );
    await bookReceipt(
      propA.id,
      due2026Id,
      "2026-03-06",
      "150000",
      "pass_through",
    );

    // Owner paid 200,000 utility bill
    const utilTxRes = await post("/api/v1/transactions", {
      accountId: accId,
      bookedOn: "2026-03-05",
      amountMinor: "-200000",
      payee: "Utility Co",
      title: "Owner utility bill",
    });
    expect(utilTxRes.statusCode).toBe(201);
    const utilTx = (
      utilTxRes.json() as { transaction: { id: string; revision: string } }
    ).transaction;
    expect(
      (
        await put(`/api/v1/transactions/${utilTx.id}/asset-parts`, {
          revision: utilTx.revision,
          parts: [
            {
              assetId: propA.id,
              splitId: null,
              minor: "200000",
              kind: "utilities",
            },
          ],
        })
      ).statusCode,
    ).toBe(200);

    // Query full 2026 after year-end (testNow = 2027-02-01):
    // receivedMinor = 1,000,000 rent + 200,000 confirmed owner_utilities = 1,200,000 (pass_through 150,000 excluded!)
    // tax = 8.5% * 1,200,000 = 102,000
    // operating = 200,000
    // cf = 1,200,000 - 200,000 - 102,000 = 898,000
    const i6Res = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${propA.id}/rental-performance?from=2026-01-01&to=2027-01-01&view=mine`,
      headers: { origin: ORIGIN, cookie: user.jar.header() },
    });
    expect(i6Res.statusCode, i6Res.body).toBe(200);
    const i6Body = i6Res.json() as {
      components: { receivedMinor: string; taxMinor: string };
      report: { value: { cf: string } };
    };
    expect(i6Body.components.receivedMinor).toBe("1200000");
    expect(i6Body.components.taxMinor).toBe("102000");
    expect(i6Body.report.value.cf).toBe("898000");

    // --- I3: Unfinished current calendar year via live HTTP returns roi=null, cashOnCash=null, complete=false ---
    try {
      testNow = "2026-06-15T12:00:00.000Z";
      const unfinishedRes = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${propA.id}/rental-performance?from=2026-01-01&to=2027-01-01&view=mine`,
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(unfinishedRes.statusCode, unfinishedRes.body).toBe(200);
      const unfinishedBody = unfinishedRes.json() as {
        isFullYear: boolean;
        report: {
          complete: boolean;
          asOf: string;
          missing: string[];
          value: { roi: unknown; cashOnCash: unknown };
        };
      };
      expect(unfinishedBody.isFullYear).toBe(false);
      expect(unfinishedBody.report.complete).toBe(false);
      expect(unfinishedBody.report.asOf).toBe("2026-06-15");
      expect(unfinishedBody.report.value.roi).toBeNull();
      expect(unfinishedBody.report.value.cashOnCash).toBeNull();
      expect(unfinishedBody.report.missing).toContain(
        "incomplete_year_no_extrapolation",
      );

      // --- I5: Verified mixed-excess split in 2027 persists & flows into GET /rental-performance, and invalidates on revenue mutation! ---
      testNow = "2028-02-01T12:00:00.000Z";

      // Opening (2026-12-31) & closing (2027-12-31) appraisals for Prop A so 2027 valueChange & XIRR are complete
      expect(
        (
          await post(`/api/v1/assets/properties/${propA.id}/appraisals`, {
            valuedOn: "2026-12-31",
            valueMinor: "20000000",
            method: "appraisal",
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await post(`/api/v1/assets/properties/${propA.id}/appraisals`, {
            valuedOn: "2027-12-31",
            valueMinor: "21000000",
            method: "appraisal",
          })
        ).statusCode,
      ).toBe(201);

      const due2027A = await post(`/api/v1/assets/${propA.id}/rent/dues`, {
        usageId: propA.usageId,
        dueOn: "2027-02-10",
        minor: "8000000",
        currency: "PLN",
      });
      expect(due2027A.statusCode).toBe(201);
      const due2027AId = (due2027A.json() as { due: { id: string } }).due.id;

      const due2027B = await post(`/api/v1/assets/${propB.id}/rent/dues`, {
        usageId: propB.usageId,
        dueOn: "2027-07-10",
        minor: "4000000",
        currency: "PLN",
      });
      expect(due2027B.statusCode).toBe(201);
      const due2027BId = (due2027B.json() as { due: { id: string } }).due.id;

      // 80k unrelated (Feb) + 40k related (Jul) = 120k mixed in 2027
      await bookReceipt(propA.id, due2027AId, "2027-02-10", "8000000", "rent");
      await bookReceipt(propB.id, due2027BId, "2027-07-10", "4000000", "rent");

      // Classify both properties WITHOUT verifying mixed excess yet -> performance CF/CoC/XIRR must be null
      const clsOnlyPut = await put("/api/v1/rental-tax/2027", {
        expectedRevision: "0",
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        classifications: [
          { propertyRef: propA.id, related: false, confirmed: true },
          { propertyRef: propB.id, related: true, confirmed: true },
        ],
      });
      expect(clsOnlyPut.statusCode, clsOnlyPut.body).toBe(200);
      const clsOnlyJson = clsOnlyPut.json() as {
        profile: { revision: string };
        currentRevenueFingerprint: string;
      };
      const revAfterCls = clsOnlyJson.profile.revision;
      const fpAfterCls = clsOnlyJson.currentRevenueFingerprint;

      const perfBeforeVerify = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${propA.id}/rental-performance?from=2027-01-01&to=2028-01-01&view=mine`,
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(perfBeforeVerify.statusCode).toBe(200);
      const perfBeforeBody = perfBeforeVerify.json() as {
        report: {
          complete: boolean;
          missing: string[];
          value: { cf: unknown; cashOnCash: unknown; xirr: unknown };
        };
      };
      expect(perfBeforeBody.report.complete).toBe(false);
      expect(perfBeforeBody.report.value.cf).toBeNull();
      expect(perfBeforeBody.report.value.cashOnCash).toBeNull();
      expect(perfBeforeBody.report.value.xirr).toBeNull();
      expect(perfBeforeBody.report.missing).toContain(
        "unverified_mixed_related_excess_split",
      );

      // Persist verifiedMixedExcessSplit: true via PUT /api/v1/rental-tax/2027 bound to currentRevenueFingerprint
      const verifyPut = await put("/api/v1/rental-tax/2027", {
        expectedRevision: revAfterCls,
        maritalElection: false,
        maritalCommunityConfirmed: false,
        statementFiledConfirmed: false,
        verifiedMixedExcessSplit: true,
        verifiedRevenueFingerprint: fpAfterCls,
      });
      expect(verifyPut.statusCode, verifyPut.body).toBe(200);
      const verifyBody = verifyPut.json() as {
        profile: {
          verifiedMixedExcessSplit: boolean;
          verifiedRevenueFingerprint: string | null;
        };
        report: { complete: boolean; value: { tax: string } | null };
      };
      expect(verifyBody.profile.verifiedMixedExcessSplit).toBe(true);
      expect(verifyBody.profile.verifiedRevenueFingerprint).toMatch(
        /^[0-9a-f]{64}$/,
      );
      expect(verifyBody.report.complete).toBe(true);
      expect(verifyBody.report.value?.tax).toBe("1150000");

      // Now GET /api/v1/assets/:id/rental-performance returns COMPLETE non-null CF, CoC, XIRR!
      const perfAfterVerify = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${propA.id}/rental-performance?from=2027-01-01&to=2028-01-01&view=mine`,
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(perfAfterVerify.statusCode, perfAfterVerify.body).toBe(200);
      const perfAfterBody = perfAfterVerify.json() as {
        report: {
          complete: boolean;
          missing: string[];
          value: { cf: string | null; cashOnCash: unknown; xirr: unknown };
        };
      };
      expect(perfAfterBody.report.complete).toBe(true);
      expect(perfAfterBody.report.missing).toEqual([]);
      expect(perfAfterBody.report.value.cf).not.toBeNull();
      expect(perfAfterBody.report.value.cashOnCash).not.toBeNull();
      expect(perfAfterBody.report.value.xirr).not.toBeNull();

      // Add a new 2027 rent receipt -> fingerprint mismatches -> MUST automatically invalidate verification!
      const due2027Extra = await post(`/api/v1/assets/${propB.id}/rent/dues`, {
        usageId: propB.usageId,
        dueOn: "2027-11-10",
        minor: "500000",
        currency: "PLN",
      });
      expect(due2027Extra.statusCode).toBe(201);
      await bookReceipt(
        propB.id,
        (due2027Extra.json() as { due: { id: string } }).due.id,
        "2027-11-10",
        "500000",
        "rent",
      );

      const staleTaxGet = await app.inject({
        method: "GET",
        url: "/api/v1/rental-tax/2027",
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(staleTaxGet.statusCode).toBe(200);
      const staleTaxBody = staleTaxGet.json() as {
        report: { complete: boolean; value: unknown; missing: string[] };
      };
      expect(staleTaxBody.report.complete).toBe(false);
      expect(staleTaxBody.report.value).toBeNull();
      expect(staleTaxBody.report.missing).toContain(
        "mixed_excess_verification_stale",
      );

      const stalePerfGet = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${propA.id}/rental-performance?from=2027-01-01&to=2028-01-01&view=mine`,
        headers: { origin: ORIGIN, cookie: user.jar.header() },
      });
      expect(stalePerfGet.statusCode).toBe(200);
      const stalePerfBody = stalePerfGet.json() as {
        report: {
          complete: boolean;
          missing: string[];
          value: { cf: unknown; cashOnCash: unknown; xirr: unknown };
        };
      };
      expect(stalePerfBody.report.complete).toBe(false);
      expect(stalePerfBody.report.value.cf).toBeNull();
      expect(stalePerfBody.report.value.cashOnCash).toBeNull();
      expect(stalePerfBody.report.value.xirr).toBeNull();
      expect(stalePerfBody.report.missing).toContain(
        "mixed_excess_verification_stale",
      );
    } finally {
      testNow = "2027-02-01T12:00:00.000Z";
    }
  }, 90_000);

  it("uses effectiveEndInclusive for XIRR terminal equity and enforces Rental.tsx I5/I7 stale-state guards", async () => {
    const common = {
      assetId: "00000000-0000-4000-8000-000000000099",
      currency: "PLN" as const,
      asOf: "2026-06-15",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 10_000_000n,
      purchaseFeesMinor: 0n,
      investedEquityMinor: 10_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      dueMinor: 0n,
      receivedMinor: 0n,
      operatingMinor: 0n,
      capexMinor: 0n,
      installmentsMinor: 0n,
      financingFeesMinor: 0n,
      principalMinor: 0n,
      taxMinor: 0n,
      startDebtMinor: 0n,
      endDebtMinor: 0n,
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000101",
          valuedOn: "2026-06-15",
          valueMinor: 11_000_000n,
          sourceCurrency: "PLN" as const,
          fxMissing: false,
          method: "appraisal" as const,
          createdAt: "2026-06-15T10:00:00.000Z",
          revision: "1",
        },
      ],
    };
    const elapsedRes = analyzeRentalPerformance({
      ...common,
      period: { from: "2026-01-01", to: "2026-06-16" },
    });
    const fullYearRes = analyzeRentalPerformance({
      ...common,
      period: { from: "2026-01-01", to: "2027-01-01" },
    });
    expect(elapsedRes.report.value?.xirr).not.toBeNull();
    expect(fullYearRes.report.value?.xirr).toEqual(elapsedRes.report.value?.xirr);
    expect(
      fullYearRes.xirrSchedule.find((f) => f.kind === "terminal_equity")?.day,
    ).toBe("2026-06-15");

    const rentalUiSource = await fs.readFile(
      path.resolve(process.cwd(), "apps/web/src/features/Rental.tsx"),
      "utf8",
    );
    expect(rentalUiSource).toContain("payload.profile.verifiedMixedExcessSplit && !isStaleVerification");
    expect(rentalUiSource).toContain("verifiedRelatedExcessMinor");
    expect(rentalUiSource).toContain("periodIsFresh");
  });
});
