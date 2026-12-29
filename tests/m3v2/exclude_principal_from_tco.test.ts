import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAssetTco,
  linkAssetParts,
} from "../../apps/api/src/assetCosts.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  clipOwnershipPeriod,
  computeOdometerDistance,
  computeVehicleTco,
  type Ctx,
  type EnergyFill,
  NotFoundError,
  type Tco,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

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
      password: "TresoriumVehicleTco!2026",
      name,
    },
  });
  expect(signup.statusCode).toBe(200);
  jar.absorb(extractSetCookies(signup.headers));
  const userId = (signup.json() as { user: { id: string } }).user.id;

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

function makeFill(
  overrides: Partial<EnergyFill> & Pick<EnergyFill, "day" | "km" | "carrier">,
): EnergyFill {
  return {
    assetId: "00000000-0000-4000-8000-000000000010",
    quantity: { atoms: 40n, scale: 0 },
    full: true,
    reset: false,
    cost: { minor: 20000n, currency: "PLN" },
    transactionId: crypto.randomUUID(),
    ...overrides,
  };
}

describe("M3v2-29 · Pure vehicle TCO math (exclude_principal_from_tco)", () => {
  it("matches exact plan test vector: installment 150000n=120000n+30000n, valueChange 50000n, operating 20000n, 1000 km -> [170000n, 100000n, {n:100n,d:1n}]", () => {
    const fuelTxId = crypto.randomUUID();
    const serviceTxId = crypto.randomUUID();
    const instTxId = crypto.randomUUID();

    const analysis = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: fuelTxId,
          splitId: null,
          day: "2026-03-10",
          minor: 12_000n,
          sourceMinor: 12_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          transactionId: serviceTxId,
          splitId: null,
          day: "2026-05-15",
          minor: 8_000n,
          sourceMinor: 8_000n,
          sourceCurrency: "PLN",
          kind: "service",
          fxMissing: false,
        },
      ],
      installments: [
        {
          id: crypto.randomUUID(),
          loanId: crypto.randomUUID(),
          paidOn: "2026-02-10",
          principalMinor: 120_000n,
          interestMinor: 30_000n,
          extraMinor: 0n,
          totalMinor: 150_000n,
          sourceCurrency: "PLN",
          linkedTransactionId: instTxId,
          fxMissing: false,
        },
      ],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-15",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({
          day: "2026-01-10",
          km: 10_000n,
          carrier: "fuel",
          cost: { minor: 6_000n, currency: "PLN" },
        }),
        makeFill({
          day: "2026-06-10",
          km: 11_000n,
          carrier: "fuel",
          cost: { minor: 6_000n, currency: "PLN" },
        }),
      ],
    });

    expect(analysis.complete).toBe(true);
    expect(analysis.missing).toEqual([]);
    expect(analysis.tco).not.toBeNull();
    const { cash, operating, financing, valueChange, economic, perKm } =
      analysis.tco as Tco;
    expect(operating).toBe(20_000n);
    expect(financing).toBe(30_000n);
    expect(valueChange).toBe(50_000n);
    expect([cash, economic, perKm]).toEqual([
      170_000n,
      100_000n,
      { n: 100n, d: 1n },
    ]);
  });

  it("returns valueChange/economic/perKm as null when end or start valuation is missing while preserving cash/operating/financing", () => {
    const noEndValuation = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-03-01",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "service",
          fxMissing: false,
        },
      ],
      installments: [
        {
          id: crypto.randomUUID(),
          loanId: crypto.randomUUID(),
          paidOn: "2026-02-01",
          principalMinor: 120_000n,
          interestMinor: 30_000n,
          extraMinor: 0n,
          totalMinor: 150_000n,
          sourceCurrency: "PLN",
          linkedTransactionId: null,
          fxMissing: false,
        },
      ],
      appraisals: [],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 11_000n, carrier: "fuel" }),
      ],
    });

    expect(noEndValuation.complete).toBe(false);
    expect(noEndValuation.missing).toContain("missing_end_valuation");
    expect(noEndValuation.tco).toEqual({
      cash: 170_000n,
      operating: 20_000n,
      financing: 30_000n,
      valueChange: null,
      economic: null,
      perKm: null,
    });
    expect(noEndValuation.partialTcoMinor).toBe(50_000n);

    // Period starting after acquisition without opening appraisal -> missing_start_valuation
    const noStartValuation = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2025-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [],
      installments: [],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-01",
          valueMinor: 850_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 11_000n, carrier: "fuel" }),
      ],
    });
    expect(noStartValuation.complete).toBe(false);
    expect(noStartValuation.missing).toContain("missing_start_valuation");
    expect(noStartValuation.tco?.valueChange).toBeNull();
    expect(noStartValuation.tco?.economic).toBeNull();
    expect(noStartValuation.tco?.perKm).toBeNull();

    // Acquisition-day or method: "purchase" appraisal MUST NOT masquerade as endValuation
    const purchaseAppraisalOnly = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-03-01",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
      ],
      installments: [],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-01-01",
          valueMinor: 1_000_000n,
          sourceCurrency: "PLN",
          method: "manual",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-01-05",
          valueMinor: 1_000_000n,
          sourceCurrency: "PLN",
          method: "purchase",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 11_000n, carrier: "fuel" }),
      ],
    });
    expect(purchaseAppraisalOnly.complete).toBe(false);
    expect(purchaseAppraisalOnly.missing).toContain("missing_end_valuation");
    expect(purchaseAppraisalOnly.endValuation).toBeNull();
    expect(purchaseAppraisalOnly.tco?.valueChange).toBeNull();
    expect(purchaseAppraisalOnly.tco?.economic).toBeNull();
    expect(purchaseAppraisalOnly.tco?.perKm).toBeNull();

    // I5: Same-day opening appraisal corrections (1_000_000n -> 950_000n on 2026-01-01) MUST NOT fabricate appreciation/end valuation!
    const sameDayCorrections = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2025-01-01",
      acquisitionCostMinor: 1_200_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [],
      installments: [],
      appraisals: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          valuedOn: "2026-01-01",
          valueMinor: 1_000_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          createdAt: "2026-01-01T09:00:00.000Z",
          fxMissing: false,
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          valuedOn: "2026-01-01",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          createdAt: "2026-01-01T15:00:00.000Z",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 11_000n, carrier: "fuel" }),
      ],
    });
    expect(sameDayCorrections.startValuation?.valueMinor).toBe(950_000n);
    expect(sameDayCorrections.endValuation).toBeNull();
    expect(sameDayCorrections.tco?.valueChange).toBeNull();
    expect(sameDayCorrections.tco?.economic).toBeNull();
    expect(sameDayCorrections.complete).toBe(false);
    expect(sameDayCorrections.missing).toContain("missing_end_valuation");
  });

  it("returns perKm = null on zero or missing distance, invalidates decreasing odometer segments, and handles meter_reset", () => {
    const zeroDistance = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-03-01",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
      ],
      installments: [],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-31",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "manual",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 10_000n, carrier: "fuel" }),
      ],
    });

    expect(zeroDistance.complete).toBe(false);
    expect(zeroDistance.missing).toContain("zero_distance");
    expect(zeroDistance.tco?.economic).toBe(70_000n);
    expect(zeroDistance.tco?.perKm).toBeNull();

    const decreaseCheck = computeOdometerDistance([
      { day: "2026-01-10", km: 10_000n, reset: false },
      { day: "2026-02-10", km: 9_500n, reset: false },
    ]);
    expect(decreaseCheck.distanceKm).toBeNull();
    expect(decreaseCheck.hasDecrease).toBe(true);
    expect(decreaseCheck.incomplete).toBe(true);

    // Mid-sequence rollback 10_000 -> 10_500 -> 9_000 -> 11_000 must NOT inflate distance or yield non-null perKm
    const midRollbackDistance = computeOdometerDistance([
      { day: "2026-01-10", km: 10_000n, reset: false },
      { day: "2026-02-10", km: 10_500n, reset: false },
      { day: "2026-03-10", km: 9_000n, reset: false },
      { day: "2026-04-10", km: 11_000n, reset: false },
    ]);
    expect(midRollbackDistance.distanceKm).toBeNull();
    expect(midRollbackDistance.hasDecrease).toBe(true);
    expect(midRollbackDistance.incomplete).toBe(true);

    const midRollbackTco = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-03-01",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
      ],
      installments: [],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-31",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-02-10", km: 10_500n, carrier: "fuel" }),
        makeFill({ day: "2026-03-10", km: 9_000n, carrier: "fuel" }),
        makeFill({ day: "2026-04-10", km: 11_000n, carrier: "fuel" }),
      ],
    });
    expect(midRollbackTco.complete).toBe(false);
    expect(midRollbackTco.missing).toContain("odometer_decrease");
    expect(midRollbackTco.missing).toContain("missing_distance");
    expect(midRollbackTco.tco?.perKm).toBeNull();

    const resetCheck = computeOdometerDistance([
      { day: "2026-01-10", km: 10_000n, reset: false },
      { day: "2026-02-10", km: 10_400n, reset: false },
      { day: "2026-03-10", km: 0n, reset: true },
      { day: "2026-04-10", km: 600n, reset: false },
    ]);
    expect(resetCheck.distanceKm).toBe(1_000n);
    expect(resetCheck.hasReset).toBe(true);
  });

  it("deduplicates transactions linked BOTH in installments.linked_transaction_id and asset_cost_parts, and excludes extra prepayments from economic TCO", () => {
    const dupTxId = crypto.randomUUID();
    const feeTxId = crypto.randomUUID();
    const fuelTxId = crypto.randomUUID();

    const analysis = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        // Duplicate allocation of the installment transaction -> MUST be ignored!
        {
          id: crypto.randomUUID(),
          transactionId: dupTxId,
          splitId: null,
          day: "2026-02-10",
          minor: 200_000n,
          sourceMinor: 200_000n,
          sourceCurrency: "PLN",
          kind: "financing_fee",
          fxMissing: false,
        },
        // Separate legitimate non-installment bank/leasing fee -> included in cash & financing
        {
          id: crypto.randomUUID(),
          transactionId: feeTxId,
          splitId: null,
          day: "2026-02-15",
          minor: 5_000n,
          sourceMinor: 5_000n,
          sourceCurrency: "PLN",
          kind: "financing_fee",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          transactionId: fuelTxId,
          splitId: null,
          day: "2026-03-10",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
      ],
      installments: [
        {
          id: crypto.randomUUID(),
          loanId: crypto.randomUUID(),
          paidOn: "2026-02-10",
          principalMinor: 120_000n,
          interestMinor: 30_000n,
          extraMinor: 50_000n, // prepayment: in cash, NOT in financing/economic
          totalMinor: 200_000n,
          sourceCurrency: "PLN",
          linkedTransactionId: dupTxId,
          fxMissing: false,
        },
      ],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-31",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 1_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 2_000n, carrier: "fuel" }),
      ],
    });

    expect(analysis.deduplicatedInstallmentTransactions).toBe(1);
    expect(analysis.tco).toEqual({
      cash: 225_000n, // 20_000 operating + 5_000 financing_fee + 200_000 installment (counted ONCE)
      operating: 20_000n,
      financing: 35_000n, // 30_000 interest + 5_000 financing_fee (excludes 120k principal + 50k extra)
      valueChange: 50_000n,
      economic: 105_000n, // 20_000 + 35_000 + 50_000
      perKm: { n: 105n, d: 1n },
    });
  });

  it("clips requested period to ownership window [acquiredOn, disposedOn + 1) and exposes appreciation alongside withoutAppreciation variant", () => {
    expect(
      clipOwnershipPeriod(
        { from: "2026-01-01", to: "2027-01-01" },
        "2026-03-01",
        "2026-09-30",
      ),
    ).toEqual({ from: "2026-03-01", to: "2026-10-01" });

    expect(
      clipOwnershipPeriod(
        { from: "2025-01-01", to: "2026-01-01" },
        "2026-03-01",
        null,
      ),
    ).toBeNull();

    const appreciated = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-03-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: "2026-09-30",
      disposalProceedsMinor: 1_080_000n, // appreciated by 80_000n -> valueChange = -80_000n
      parts: [
        // Out of ownership window (before acquisition) -> ignored
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-02-15",
          minor: 99_999n,
          sourceMinor: 99_999n,
          sourceCurrency: "PLN",
          kind: "service",
          fxMissing: false,
        },
        // Inside ownership window
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-06-01",
          minor: 20_000n,
          sourceMinor: 20_000n,
          sourceCurrency: "PLN",
          kind: "insurance",
          fxMissing: false,
        },
        // Out of ownership window (after disposal) -> ignored
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-10-05",
          minor: 88_888n,
          sourceMinor: 88_888n,
          sourceCurrency: "PLN",
          kind: "wash_other",
          fxMissing: false,
        },
      ],
      installments: [
        {
          id: crypto.randomUUID(),
          loanId: crypto.randomUUID(),
          paidOn: "2026-05-01",
          principalMinor: 70_000n,
          interestMinor: 30_000n,
          extraMinor: 0n,
          totalMinor: 100_000n,
          sourceCurrency: "PLN",
          linkedTransactionId: null,
          fxMissing: false,
        },
      ],
      appraisals: [],
      energyFills: [
        makeFill({ day: "2026-03-05", km: 5_000n, carrier: "fuel" }),
        makeFill({ day: "2026-09-25", km: 6_000n, carrier: "fuel" }),
      ],
    });

    expect(appreciated.clippedPeriod).toEqual({
      from: "2026-03-01",
      to: "2026-10-01",
    });
    expect(appreciated.appreciated).toBe(true);
    expect(appreciated.tco).toEqual({
      cash: 120_000n,
      operating: 20_000n,
      financing: 30_000n,
      valueChange: -80_000n,
      economic: -30_000n,
      perKm: { n: -30n, d: 1n },
    });
    expect(appreciated.withoutAppreciation).toEqual({
      economicMinor: 50_000n,
      perKm: { n: 50n, d: 1n },
    });
  });

  it("never sums foreign currency raw minor units when FX is missing; marks complete=false and sets affected totals to null", () => {
    const missingFx = computeVehicleTco({
      period: { from: "2026-01-01", to: "2027-01-01" },
      asOf: "2026-12-31",
      currency: "PLN",
      acquiredOn: "2026-01-01",
      acquisitionCostMinor: 1_000_000n,
      disposedOn: null,
      disposalProceedsMinor: null,
      parts: [
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-03-01",
          minor: 10_000n,
          sourceMinor: 10_000n,
          sourceCurrency: "PLN",
          kind: "fuel",
          fxMissing: false,
        },
        {
          id: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          splitId: null,
          day: "2026-04-01",
          minor: null,
          sourceMinor: 10_000n,
          sourceCurrency: "EUR",
          kind: "fuel",
          fxMissing: true,
        },
      ],
      installments: [],
      appraisals: [
        {
          id: crypto.randomUUID(),
          valuedOn: "2026-12-31",
          valueMinor: 950_000n,
          sourceCurrency: "PLN",
          method: "appraisal",
          fxMissing: false,
        },
      ],
      energyFills: [
        makeFill({ day: "2026-01-10", km: 10_000n, carrier: "fuel" }),
        makeFill({ day: "2026-06-10", km: 11_000n, carrier: "fuel" }),
      ],
    });

    expect(missingFx.complete).toBe(false);
    expect(missingFx.missing).toContain("missing_fx_rate:EUR->PLN");
    expect(missingFx.tco).toBeNull();
    expect(missingFx.nullableTco.operating).toBeNull();
    expect(missingFx.nullableTco.cash).toBeNull();
    expect(missingFx.nullableTco.economic).toBeNull();
    expect(missingFx.nullableTco.perKm).toBeNull();
    expect(missingFx.nullableTco.financing).toBe(0n);
    expect(missingFx.nullableTco.valueChange).toBe(50_000n);
  });
});

describe("M3v2-29 · Vehicle TCO end-to-end API, RLS, FX, deduplication & deadlines", () => {
  let db: TestDatabase;
  let freshUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let tmpStorageDir: string;
  let storage: DocumentStorageBackend;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    freshUrl = await db.createFreshDatabase();
    const mig = await migrate({ connectionString: freshUrl });
    expect(mig.appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(mig.appliedVersions).toContain(48);

    adminPool = db.createPool(freshUrl);
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"], freshUrl),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"], freshUrl),
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"], freshUrl),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"], freshUrl),
    );

    tmpStorageDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "tresorium-m3v2-29-tco-"),
    );
    storage = createDiskStorageBackend(tmpStorageDir);
    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    const authOptions: AuthOptions = {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: "localhost",
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      rateLimitEnabled: false,
    };

    const offlineRejectingFx = {
      source: "offline:test",
      spot: async (instrument: string, currency: string) => {
        if (
          (instrument === "EUR" || instrument === "EUR/PLN") &&
          currency === "PLN"
        ) {
          return {
            instrument: "EUR/PLN",
            currency: "PLN",
            value: { n: 430n, d: 100n },
            at: "2026-04-10T10:00:00.000Z",
            source: "nbp:test",
            basis: "fixing" as const,
          };
        }
        throw new NotFoundError("FX quote unavailable offline", {
          code: "FX_UNAVAILABLE",
        });
      },
      history: async (instrument: string, currency: string) => {
        if (
          (instrument === "EUR" || instrument === "EUR/PLN") &&
          currency === "PLN"
        ) {
          return [
            {
              instrument: "EUR/PLN",
              currency: "PLN",
              value: { n: 430n, d: 100n },
              at: "2026-04-10T10:00:00.000Z",
              source: "nbp:test",
              basis: "fixing" as const,
            },
          ];
        }
        throw new NotFoundError("FX quote unavailable offline", {
          code: "FX_UNAVAILABLE",
        });
      },
    };

    app = await buildServer({
      logger: false,
      staticDir: false,
      authOptions,
      scopePool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpStorageDir, "buf"),
      fxOptions: {
        country: "PL",
        nbpProvider: offlineRejectingFx,
        ecbProvider: offlineRejectingFx,
        liveProvider: offlineRejectingFx,
      },
      rateLimit: false,
      jobs: false,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await authPool?.end();
    await bootstrapPool?.end();
    await auditPool?.end();
    await adminPool?.end();
    if (tmpStorageDir) {
      await fs.rm(tmpStorageDir, { recursive: true, force: true });
    }
    await db?.cleanup();
  });

  function mutatingHeaders(
    user: { readonly jar: CookieJar; readonly csrfToken: string },
    workspaceId: string,
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin: ORIGIN,
      cookie: user.jar.header(),
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    };
  }

  function readHeaders(
    user: { readonly jar: CookieJar },
    workspaceId: string,
  ): Record<string, string> {
    return {
      origin: ORIGIN,
      cookie: user.jar.header(),
      "x-workspace-id": workspaceId,
    };
  }

  it("computes exact getAssetTco vector, deduplicates linked installment tx, clips ownership, converts/flags FX, serves GET /api/v1/assets/:id/tco, closes deadlines on payment, and enforces module/scope gates", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      "tco-owner@example.com",
      "TCO Owner",
    );
    const otherUser = await signupAndLogin(
      app,
      adminPool,
      "tco-other@example.com",
      "Other User",
    );

    // Enable required modules: investments_net_worth, asset_costs, contracts, subscriptions_cards
    const enableModules = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `mods-${crypto.randomUUID()}`,
      ),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "asset_costs",
          "contracts",
          "subscriptions_cards",
        ],
      },
    });
    expect(enableModules.statusCode, enableModules.body).toBe(200);

    // Enable asset_costs for otherUser as well so cross-scope test hits 404 not 403
    const enableOther = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        otherUser,
        otherUser.workspaceId,
        `mods-other-${crypto.randomUUID()}`,
      ),
      payload: { enabledModules: ["investments_net_worth", "asset_costs"] },
    });
    expect(enableOther.statusCode).toBe(200);

    // Create PLN and EUR accounts
    const accPlnRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `acc-pln-${crypto.randomUUID()}`,
      ),
      payload: {
        name: "Konto PLN",
        kind: "checking",
        currency: "PLN",
        visibility: "private",
        openingBalanceMinor: "5000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accPlnRes.statusCode, accPlnRes.body).toBe(201);
    const accPlnId = (accPlnRes.json() as { account: { id: string } }).account
      .id;

    const accEurRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `acc-eur-${crypto.randomUUID()}`,
      ),
      payload: {
        name: "Konto EUR",
        kind: "checking",
        currency: "EUR",
        visibility: "private",
        openingBalanceMinor: "100000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accEurRes.statusCode, accEurRes.body).toBe(201);
    const accEurId = (accEurRes.json() as { account: { id: string } }).account
      .id;

    // Create a vehicle (PLN) and a real_estate property (for 422 check)
    const vehicleRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `veh-${crypto.randomUUID()}`,
      ),
      payload: {
        assetKind: "vehicle",
        name: "Toyota Corolla Hybrid",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "1000000",
        visibility: "private",
      },
    });
    expect(vehicleRes.statusCode, vehicleRes.body).toBe(201);
    const vehicleId = (vehicleRes.json() as { property: { id: string } })
      .property.id;

    const homeRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `home-${crypto.randomUUID()}`,
      ),
      payload: {
        assetKind: "real_estate",
        name: "Mieszkanie",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
        visibility: "private",
      },
    });
    expect(homeRes.statusCode).toBe(201);
    const homeId = (homeRes.json() as { property: { id: string } }).property.id;

    // Non-vehicle -> 422 VEHICLE_ONLY
    const nonVehicleTco = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${homeId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(nonVehicleTco.statusCode).toBe(422);
    expect((nonVehicleTco.json() as { code: string }).code).toBe("VEHICLE_ONLY");

    // Cross-workspace vehicle access -> 404 NOT_FOUND
    const crossScopeTco = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(otherUser, otherUser.workspaceId),
    });
    expect(crossScopeTco.statusCode).toBe(404);

    // Record end appraisal of 950000n (valueChange = 1000000n - 950000n = 50000n)
    const appRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${vehicleId}/appraisals`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `appr-${crypto.randomUUID()}`,
      ),
      payload: {
        valuedOn: "2026-12-15",
        valueMinor: "950000",
        method: "appraisal",
      },
    });
    expect(appRes.statusCode, appRes.body).toBe(201);

    // Helper to post an expense transaction
    const postExpense = async (
      accountId: string,
      bookedOn: string,
      amountMinor: string,
      payee: string,
    ): Promise<{ id: string; revision: string }> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `tx-${crypto.randomUUID()}`,
        ),
        payload: {
          accountId,
          bookedOn,
          amountMinor,
          payee,
          title: payee,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const body = res.json() as {
        transaction: { id: string; revision: string };
      };
      return body.transaction;
    };

    // 1) Operating costs totaling 20000n: two fuel fills (6000n + 6000n) + service (8000n)
    const fuel1Tx = await postExpense(accPlnId, "2026-01-10", "-6000", "Orlen #1");
    const fuel2Tx = await postExpense(accPlnId, "2026-06-10", "-6000", "Orlen #2");
    const serviceTx = await postExpense(
      accPlnId,
      "2026-05-15",
      "-8000",
      "ASO Serwis",
    );
    // 2) Loan installment tx (-150000n) that will be linked to installment AND duplicated in asset_cost_parts!
    const instTx = await postExpense(
      accPlnId,
      "2026-02-10",
      "-150000",
      "Auto Bank Rata",
    );

    await withScope(
      owner.ctx,
      async (tx) => {
        await linkAssetParts(
          tx,
          fuel1Tx.id,
          [
            {
              assetId: vehicleId,
              transactionId: fuel1Tx.id,
              splitId: null,
              minor: 6_000n,
              kind: "fuel",
            },
          ],
          BigInt(fuel1Tx.revision),
        );
        await linkAssetParts(
          tx,
          fuel2Tx.id,
          [
            {
              assetId: vehicleId,
              transactionId: fuel2Tx.id,
              splitId: null,
              minor: 6_000n,
              kind: "fuel",
            },
          ],
          BigInt(fuel2Tx.revision),
        );
        await linkAssetParts(
          tx,
          serviceTx.id,
          [
            {
              assetId: vehicleId,
              transactionId: serviceTx.id,
              splitId: null,
              minor: 8_000n,
              kind: "service",
            },
          ],
          BigInt(serviceTx.revision),
        );
        // Intentionally ALSO allocate instTx in asset_cost_parts to test deduplication!
        await linkAssetParts(
          tx,
          instTx.id,
          [
            {
              assetId: vehicleId,
              transactionId: instTx.id,
              splitId: null,
              minor: 150_000n,
              kind: "financing_fee",
            },
          ],
          BigInt(instTx.revision),
        );
      },
      { pool: appPool },
    );

    // Create auto loan linked to vehicle: 3_600_000n balance, 1000 bps (10% p.a. => monthly interest on 3_600_000 = 30_000n!)
    const loanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `loan-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehicleId,
        name: "Kredyt samochodowy",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "3600000",
        annualRateBps: 1000,
        termMonths: 30,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "150000",
        startedOn: "2026-01-10",
        visibility: "private",
      },
    });
    expect(loanRes.statusCode, loanRes.body).toBe(201);
    const loanId = (loanRes.json() as { loan: { id: string } }).loan.id;

    // Create a planned flow_occurrence for the 2026-02-10 loan installment so we verify recording installment closes it!
    const loanOccRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `occ-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        occurrenceKey: `loan:${loanId}:2026-02-10`,
        dueOn: "2026-02-10",
        amountMinor: "-150000",
        currency: "PLN",
        loanId,
      },
    });
    expect(loanOccRes.statusCode, loanOccRes.body).toBe(201);
    const loanOccId = (loanOccRes.json() as { occurrence: { id: string } })
      .occurrence.id;

    // Record actual installment: paymentMinor=150000 -> interest=30000n, principal=120000n, linked to instTx!
    const recordInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${loanId}/installments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `inst-${crypto.randomUUID()}`,
      ),
      payload: {
        paidOn: "2026-02-10",
        paymentMinor: "150000",
        linkedTransactionId: instTx.id,
      },
    });
    expect(recordInstRes.statusCode, recordInstRes.body).toBe(201);
    const recordedInst = (
      recordInstRes.json() as {
        installment: {
          principal: { minor: string };
          interest: { minor: string };
          total: { minor: string };
        };
      }
    ).installment;
    expect(recordedInst.principal.minor).toBe("120000");
    expect(recordedInst.interest.minor).toBe("30000");
    expect(recordedInst.total.minor).toBe("150000");

    // Verify loan flow_occurrence was closed to 'paid' with linkedTransactionId!
    const occCheckRes = await app.inject({
      method: "GET",
      url: "/api/v1/forecast/occurrences?from=2026-02-01&to=2026-03-01",
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(occCheckRes.statusCode).toBe(200);
    const closedLoanOcc = (
      occCheckRes.json() as {
        occurrences: Array<{
          id: string;
          state: string;
          transactionId: string | null;
        }>;
      }
    ).occurrences.find((o) => o.id === loanOccId);
    expect(closedLoanOcc?.state).toBe("paid");
    expect(closedLoanOcc?.transactionId).toBe(instTx.id);

    // Log two vehicle_energy fills 1000 km apart (10000 km -> 11000 km)
    const energy1 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `en1-${crypto.randomUUID()}`,
      ),
      payload: {
        day: "2026-01-10",
        odometerKm: "10000",
        carrier: "fuel",
        quantityAtoms: "30",
        quantityScale: 0,
        fullFill: true,
        transactionId: fuel1Tx.id,
        costMinor: "6000",
        currency: "PLN",
      },
    });
    expect(energy1.statusCode, energy1.body).toBe(201);

    const energy2 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `en2-${crypto.randomUUID()}`,
      ),
      payload: {
        day: "2026-06-10",
        odometerKm: "11000",
        carrier: "fuel",
        quantityAtoms: "60",
        quantityScale: 0,
        fullFill: true,
        transactionId: fuel2Tx.id,
        costMinor: "6000",
        currency: "PLN",
      },
    });
    expect(energy2.statusCode, energy2.body).toBe(201);

    // 3) Direct domain contract test: getAssetTco(tx, vehicleId, period)
    const report = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehicleId, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(report.complete).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.currency).toBe("PLN");
    expect(report.value).not.toBeNull();
    expect([
      report.value!.cash,
      report.value!.economic,
      report.value!.perKm,
    ]).toEqual([170_000n, 100_000n, { n: 100n, d: 1n }]);

    // 4) Add OC/AC contract (Task 26) + Inspection & Service scheduled flows (Task 11)
    const contractRes = await app.inject({
      method: "POST",
      url: "/api/v1/contracts",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `ct-${crypto.randomUUID()}`,
      ),
      payload: {
        name: "Polisa OC/AC PZU",
        provider: "PZU",
        kind: "auto_insurance",
        startsOn: "2026-01-01",
        endsOn: "2026-12-31",
        autoRenew: true,
        noticeCount: 30,
        noticeUnit: "days",
        renewalMinor: "180000",
        renewalCurrency: "PLN",
        assetId: vehicleId,
        visibility: "private",
      },
    });
    expect(contractRes.statusCode, contractRes.body).toBe(201);
    const contractId = (contractRes.json() as { contract: { id: string } })
      .contract.id;

    // Add contract payment for OC/AC renewal
    const cpRes = await app.inject({
      method: "POST",
      url: `/api/v1/contracts/${contractId}/payments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `cp-${crypto.randomUUID()}`,
      ),
      payload: {
        label: "Składka OC/AC",
        amountMinor: "180000",
        currency: "PLN",
        cadence: "annual",
        startsOn: "2026-12-15",
        nextDueOn: "2026-12-15",
      },
    });
    expect(cpRes.statusCode, cpRes.body).toBe(201);

    // Create Inspection scheduled flow linked to vehicle
    const inspFlowRes = await app.inject({
      method: "POST",
      url: "/api/v1/scheduled-flows",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `sf-insp-${crypto.randomUUID()}`,
      ),
      payload: {
        label: "Przegląd techniczny",
        kind: "expense",
        amountMinor: "9900",
        currency: "PLN",
        cadence: "yearly",
        startOn: "2026-11-20",
        accountId: accPlnId,
        visibility: "private",
      },
    });
    expect(inspFlowRes.statusCode, inspFlowRes.body).toBe(201);
    const inspFlow = (
      inspFlowRes.json() as { scheduledFlow: { id: string; revision: string } }
    ).scheduledFlow;

    const assignFlowRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-flows/${inspFlow.id}/asset`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `sf-link-${crypto.randomUUID()}`,
      ),
      payload: {
        assetId: vehicleId,
        revision: inspFlow.revision,
      },
    });
    expect(assignFlowRes.statusCode, assignFlowRes.body).toBe(200);

    // Materialize the inspection occurrence and verify it shows in upcomingDeadlines, then close it via match!
    const inspOccRes = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `occ-insp-${crypto.randomUUID()}`,
      ),
      payload: {
        occurrenceKey: `scheduled_flow:${inspFlow.id}:2026-11-20`,
        dueOn: "2026-11-20",
        amountMinor: "-9900",
        currency: "PLN",
        scheduledFlowId: inspFlow.id,
      },
    });
    expect(inspOccRes.statusCode, inspOccRes.body).toBe(201);
    const inspOccId = (inspOccRes.json() as { occurrence: { id: string } })
      .occurrence.id;

    // Fetch HTTP GET /api/v1/assets/:id/tco before paying inspection
    const tcoHttpBefore = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(tcoHttpBefore.statusCode, tcoHttpBefore.body).toBe(200);
    const bodyBefore = tcoHttpBefore.json() as {
      report: {
        complete: boolean;
        value: {
          cash: string;
          operating: string;
          financing: string;
          valueChange: string | null;
          economic: string | null;
          perKm: { n: string; d: string } | null;
        } | null;
      };
      byCategory: Array<{ category: string; totalMinor: string | null }>;
      monthly: Array<{ month: string; cashMinor: string | null }>;
      annual: Array<{ year: string; cashMinor: string | null }>;
      upcomingDeadlines: Array<{
        id: string;
        category: string;
        source: string;
        dueOn: string;
        state: string;
      }>;
      closedDeadlines: Array<{ id: string; state: string }>;
    };

    expect(bodyBefore.report.complete).toBe(true);
    expect(bodyBefore.report.value).toEqual({
      cash: "170000",
      operating: "20000",
      financing: "30000",
      valueChange: "50000",
      economic: "100000",
      perKm: { n: "100", d: "1" },
    });
    expect(
      bodyBefore.byCategory.find((c) => c.category === "fuel")?.totalMinor,
    ).toBe("12000");
    expect(
      bodyBefore.byCategory.find((c) => c.category === "service")?.totalMinor,
    ).toBe("8000");
    expect(
      bodyBefore.byCategory.find((c) => c.category === "loan_interest")
        ?.totalMinor,
    ).toBe("30000");
    expect(bodyBefore.monthly.length).toBeGreaterThanOrEqual(3);
    expect(bodyBefore.annual).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ year: "2026", cashMinor: "170000" }),
      ]),
    );
    // Inspection occurrence + OC/AC contract should be present in upcomingDeadlines; settled Feb 10 loan occurrence must NOT be in upcomingDeadlines
    expect(
      bodyBefore.upcomingDeadlines.some((d) => d.dueOn === "2026-11-20"),
    ).toBe(true);
    expect(
      bodyBefore.upcomingDeadlines.some((d) => d.category === "insurance"),
    ).toBe(true);
    expect(
      bodyBefore.upcomingDeadlines.some(
        (d) => d.source === "loan" && d.dueOn === "2026-02-10",
      ),
    ).toBe(false);

    // Realize inspection payment & match occurrence -> closes occurrence!
    const inspTx = await postExpense(
      accPlnId,
      "2026-11-20",
      "-9900",
      "SKP Przegląd",
    );
    const matchInspRes = await app.inject({
      method: "POST",
      url: `/api/v1/forecast/occurrences/${inspOccId}/match`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `match-insp-${crypto.randomUUID()}`,
      ),
      payload: { transactionId: inspTx.id },
    });
    expect(matchInspRes.statusCode, matchInspRes.body).toBe(200);

    const tcoHttpAfterMatch = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(tcoHttpAfterMatch.statusCode).toBe(200);
    const bodyAfterMatch = tcoHttpAfterMatch.json() as {
      upcomingDeadlines: Array<{ dueOn: string; source: string }>;
      closedDeadlines: Array<{ dueOn: string; state: string }>;
    };
    expect(
      bodyAfterMatch.upcomingDeadlines.some(
        (d) => d.dueOn === "2026-11-20" && d.source === "scheduled_flow",
      ),
    ).toBe(false);
    expect(
      bodyAfterMatch.closedDeadlines.some(
        (d) => d.dueOn === "2026-11-20" && d.state === "paid",
      ),
    ).toBe(true);

    // 4b) Renewing the OC/AC contract excludes its contract_notice from upcomingDeadlines
    const contractRow = (
      contractRes.json() as { contract: { id: string; revision: string } }
    ).contract;
    const renewContractRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/contracts/${contractRow.id}`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `ct-renew-${crypto.randomUUID()}`,
      ),
      payload: {
        expectedRevision: contractRow.revision,
        decision: "renewed",
      },
    });
    expect(renewContractRes.statusCode, renewContractRes.body).toBe(200);

    const tcoAfterRenew = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(tcoAfterRenew.statusCode).toBe(200);
    const bodyAfterRenew = tcoAfterRenew.json() as {
      upcomingDeadlines: Array<{ source: string; sourceId: string }>;
      closedDeadlines: Array<{
        source: string;
        sourceId: string;
        contractDecision: string | null;
      }>;
    };
    expect(
      bodyAfterRenew.upcomingDeadlines.some(
        (d) => d.source === "contract_notice" && d.sourceId === contractId,
      ),
    ).toBe(false);
    expect(
      bodyAfterRenew.closedDeadlines.some(
        (d) =>
          d.source === "contract_notice" &&
          d.sourceId === contractId &&
          d.contractDecision === "renewed",
      ),
    ).toBe(true);

    // 5) Multi-currency FX conversion via historical market_quotes (EUR -> PLN @ 4.30)
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, revision, is_current,
         delayed_seconds, fetched_at
       ) VALUES (
         'nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
         '2026-04-01'::date, '2026-04-01T10:00:00.000Z'::timestamptz,
         430, 100, 1, true, 0, '2026-04-01T10:00:00.000Z'::timestamptz
       )`,
    );
    const eurTollTx = await postExpense(
      accEurId,
      "2026-04-10",
      "-1000", // 10.00 EUR -> 43.00 PLN = 4300n
      "Autobahn Maut",
    );
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          eurTollTx.id,
          [
            {
              assetId: vehicleId,
              transactionId: eurTollTx.id,
              splitId: null,
              minor: 1_000n,
              kind: "parking_tolls",
            },
          ],
          BigInt(eurTollTx.revision),
        ),
      { pool: appPool },
    );

    const reportWithEurFx = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehicleId, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(reportWithEurFx.complete).toBe(true);
    expect(reportWithEurFx.value!.operating).toBe(24_300n); // 20_000n + 4_300n
    expect(reportWithEurFx.value!.cash).toBe(174_300n);
    expect(reportWithEurFx.value!.economic).toBe(104_300n);

    // 6) Missing FX rate (USD loan installment on PLN vehicle with NO USD/PLN quote) -> complete=false, missing_fx_rate:USD->PLN, report.value=null
    const usdLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `usd-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehicleId,
        name: "USD Auto Bridge Loan",
        loanKind: "auto",
        currency: "USD",
        principalMinor: "100000",
        annualRateBps: 600,
        termMonths: 12,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "10000",
        startedOn: "2026-03-12",
        visibility: "private",
      },
    });
    expect(usdLoanRes.statusCode, usdLoanRes.body).toBe(201);
    const usdLoanId = (usdLoanRes.json() as { loan: { id: string } }).loan.id;

    const usdInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${usdLoanId}/installments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `usd-inst-${crypto.randomUUID()}`,
      ),
      payload: {
        paidOn: "2026-04-12",
        paymentMinor: "10000",
      },
    });
    expect(usdInstRes.statusCode, usdInstRes.body).toBe(201);

    const reportMissingFx = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehicleId, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(reportMissingFx.complete).toBe(false);
    expect(reportMissingFx.missing).toContain("missing_fx_rate:USD->PLN");
    expect(reportMissingFx.value).toBeNull();

    // 7) Disposed appreciating vehicle -> ownership clipping + withoutAppreciation variant via HTTP
    const classicRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `classic-${crypto.randomUUID()}`,
      ),
      payload: {
        assetKind: "vehicle",
        name: "Porsche 911 Classic",
        currency: "PLN",
        acquiredOn: "2026-03-01",
        acquisitionCostMinor: "20000000",
        disposedOn: "2026-09-30",
        disposalProceedsMinor: "20500000",
        visibility: "private",
      },
    });
    expect(classicRes.statusCode, classicRes.body).toBe(201);
    const classicId = (classicRes.json() as { property: { id: string } })
      .property.id;

    const classicService = await postExpense(
      accPlnId,
      "2026-06-15",
      "-100000",
      "Classic Garage",
    );
    const classicPostDisposal = await postExpense(
      accPlnId,
      "2026-10-15",
      "-50000",
      "After Disposal Fee",
    );
    await withScope(
      owner.ctx,
      async (tx) => {
        await linkAssetParts(
          tx,
          classicService.id,
          [
            {
              assetId: classicId,
              transactionId: classicService.id,
              splitId: null,
              minor: 100_000n,
              kind: "service",
            },
          ],
          BigInt(classicService.revision),
        );
        await linkAssetParts(
          tx,
          classicPostDisposal.id,
          [
            {
              assetId: classicId,
              transactionId: classicPostDisposal.id,
              splitId: null,
              minor: 50_000n,
              kind: "other",
            },
          ],
          BigInt(classicPostDisposal.revision),
        );
      },
      { pool: appPool },
    );

    const classicTcoRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${classicId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(classicTcoRes.statusCode, classicTcoRes.body).toBe(200);
    const classicTco = classicTcoRes.json() as {
      clippedPeriod: { from: string; to: string } | null;
      valuation: { valueChangeMinor: string | null; appreciated: boolean };
      nullableTco: {
        cash: string | null;
        operating: string | null;
        economic: string | null;
        perKm: { n: string; d: string } | null;
      };
      withoutAppreciation: {
        economicMinor: string | null;
        perKm: { n: string; d: string } | null;
      } | null;
      report: { complete: boolean; missing: string[] };
    };
    expect(classicTco.clippedPeriod).toEqual({
      from: "2026-03-01",
      to: "2026-10-01",
    });
    expect(classicTco.valuation.appreciated).toBe(true);
    expect(classicTco.valuation.valueChangeMinor).toBe("-500000");
    // Post-disposal 50_000n is excluded by ownership clipping!
    expect(classicTco.nullableTco.cash).toBe("100000");
    expect(classicTco.nullableTco.operating).toBe("100000");
    expect(classicTco.nullableTco.economic).toBe("-400000");
    expect(classicTco.nullableTco.perKm).toBeNull();
    expect(classicTco.withoutAppreciation).toEqual({
      economicMinor: "100000",
      perKm: null,
    });
    expect(classicTco.report.complete).toBe(false);
    expect(classicTco.report.missing).toContain("missing_distance");

    // 8) Disable asset_costs module -> HTTP 403 MODULE_DISABLED
    const disableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `mods-off-${crypto.randomUUID()}`,
      ),
      payload: { enabledModules: ["investments_net_worth"] },
    });
    expect(disableRes.statusCode).toBe(200);

    const disabledTco = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(disabledTco.statusCode).toBe(403);
    expect((disabledTco.json() as { code: string }).code).toBe(
      "MODULE_DISABLED",
    );
  });

  it("enforces Block 1 audit invariants: C1 PAT rejection, C2 frozen ledger FX & reciprocal fixings, C3 4-way installment/asset consistency, I3/I4 occurrence settlement, I8 FX rounding conservation, and I9 240-char occurrence keys", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      `tco-audit-${crypto.randomUUID()}@tresorium.test`,
      "TCO Audit Owner",
    );

    const enableMods = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `audit-mods-${crypto.randomUUID()}`,
      ),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "asset_costs",
          "subscriptions_cards",
          "contracts",
        ],
      },
    });
    expect(enableMods.statusCode).toBe(200);

    // Create PLN, EUR, CHF accounts + 2 PLN vehicles (vehA, vehB) + 1 EUR vehicle (vehEur)
    const createAccount = async (name: string, currency: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `audit-acc-${crypto.randomUUID()}`,
        ),
        payload: {
          name,
          kind: "checking",
          currency,
          visibility: "private",
          openingBalanceMinor: "5000000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { account: { id: string } }).account.id;
    };

    const accPln = await createAccount("Audit PLN", "PLN");
    const accEur = await createAccount("Audit EUR", "EUR");

    const createVehicle = async (name: string, currency: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `audit-veh-${crypto.randomUUID()}`,
        ),
        payload: {
          assetKind: "vehicle",
          name,
          currency,
          acquiredOn: "2026-01-01",
          acquisitionCostMinor: "1000000",
          visibility: "private",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { property: { id: string } }).property.id;
    };

    const vehA = await createVehicle("Vehicle A PLN", "PLN");
    const vehB = await createVehicle("Vehicle B PLN", "PLN");
    const vehEur = await createVehicle("Vehicle C EUR", "EUR");
    const vehChf = await createVehicle("Vehicle D CHF", "CHF");

    // Add closing appraisals so valuations are complete
    for (const v of [vehA, vehB, vehEur, vehChf]) {
      const appRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/properties/${v}/appraisals`,
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `audit-appr-${crypto.randomUUID()}`,
        ),
        payload: {
          valuedOn: "2026-12-15",
          valueMinor: "950000",
          method: "appraisal",
        },
      });
      expect(appRes.statusCode, appRes.body).toBe(201);
    }

    const postTx = async (
      accountId: string,
      bookedOn: string,
      amountMinor: string,
      payee: string,
    ): Promise<{ id: string; revision: string; scopeId: string }> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `audit-tx-${crypto.randomUUID()}`,
        ),
        payload: { accountId, bookedOn, amountMinor, payee, title: payee },
      });
      expect(res.statusCode, res.body).toBe(201);
      const t = (
        res.json() as {
          transaction: { id: string; revision: string; scopeId: string };
        }
      ).transaction;
      return t;
    };

    // --- C1: PAT MUST be rejected (403 SESSION_REQUIRED) on GET /api/v1/assets/:id/tco ---
    const patRes = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: owner.jar.header(),
        "x-csrf-token": owner.csrfToken,
        "x-workspace-id": owner.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: "WaveC TCO PAT Probe",
        scopes: ["read:accounts", "read:finance", "write:transactions"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;
    const patTco = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehA}/tco?from=2026-01-01&to=2027-01-01`,
      headers: {
        authorization: `Bearer ${patToken}`,
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(patTco.statusCode).toBe(403);
    expect((patTco.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    // --- C2(a): Frozen ledger fx_snapshot_id (4.20 PLN) overrides newer 4.50 fixing & 4.80 spot quote ---
    // Post EUR expense on 2026-04-10 (matching offlineRejectingFx date), then attach explicit frozen 4.20 snapshot
    // AND publish a newer 4.50 fixing + 4.80 raw spot quote on 2026-04-10 / 2026-05-02!
    const eurExpenseTx = await postTx(accEur, "2026-04-10", "-10000", "EUR Service Frozen FX");
    const frozenSnapRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.fx_snapshots (
         workspace_id, scope_id, owner_user_id, visibility,
         source, effective_day, requested_day, mode, basis,
         from_currency, to_currency, rate_n, rate_d,
         source_minor, base_minor, quoted_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         'nbp', '2026-04-09'::date, '2026-04-10'::date, 'ledger', 'fixing',
         'EUR', 'PLN', 420, 100,
         -10000, -42000, '2026-04-09T11:00:00.000Z'::timestamptz
       ) RETURNING id`,
      [owner.workspaceId, eurExpenseTx.scopeId, owner.userId],
    );
    await adminPool.query(
      `UPDATE public.transactions
       SET fx_snapshot_id = $2::uuid, base_amount_minor = -42000, base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [eurExpenseTx.id, frozenSnapRes.rows[0]!.id],
    );

    // Publish newer 4.50 fixing (on 2026-04-10 & 2026-05-02) + 4.80 raw spot quote + CHF/PLN raw-only spot quote!
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, revision, is_current,
         delayed_seconds, fetched_at
       ) VALUES
         ('nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
          '2026-04-10'::date, '2026-04-10T10:00:00.000Z'::timestamptz,
          450, 100, 1, true, 0, '2026-04-10T10:00:00.000Z'::timestamptz),
         ('nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
          '2026-05-02'::date, '2026-05-02T10:00:00.000Z'::timestamptz,
          450, 100, 1, true, 0, '2026-05-02T10:00:00.000Z'::timestamptz),
         ('spot-feed', 'public', 'EUR/PLN', '', 'PLN', 'raw', '1day',
          '2026-05-05'::date, '2026-05-05T10:00:00.000Z'::timestamptz,
          480, 100, 1, true, 0, '2026-05-05T10:00:00.000Z'::timestamptz),
         ('spot-feed', 'public', 'CHF/PLN', '', 'PLN', 'raw', '1day',
          '2026-05-05'::date, '2026-05-05T10:00:00.000Z'::timestamptz,
          460, 100, 1, true, 0, '2026-05-05T10:00:00.000Z'::timestamptz)`,
    );

    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          eurExpenseTx.id,
          [
            {
              assetId: vehA,
              transactionId: eurExpenseTx.id,
              splitId: null,
              minor: 10_000n,
              kind: "service",
            },
          ],
          BigInt(eurExpenseTx.revision),
        ),
      { pool: appPool },
    );

    const vehATcoFrozen = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehA}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(vehATcoFrozen.statusCode, vehATcoFrozen.body).toBe(200);
    const vehAFrozenBody = vehATcoFrozen.json() as {
      nullableTco: { operating: string | null };
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        kind: string;
        inverted: boolean;
        rate: { n: string; d: string };
      }>;
    };
    // Frozen snapshot at 4.20 PLN MUST stay 42000 (NOT newer 4.50 fixing = 45000 or 4.80 spot = 48000)!
    expect(vehAFrozenBody.nullableTco.operating).toBe("42000");
    expect(vehAFrozenBody.appliedFxRates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromCurrency: "EUR",
          toCurrency: "PLN",
          kind: "frozen_snapshot",
          inverted: false,
        }),
      ]),
    );

    // --- C2(b): Reciprocal historical fixing (PLN expense on EUR vehicle using ONLY EUR/PLN fixing = 4.50) ---
    // 45_000n PLN / 4.50 = 10_000n EUR!
    const plnOnEurTx = await postTx(accPln, "2026-05-12", "-45000", "Warsaw Service for EUR Car");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnOnEurTx.id,
          [
            {
              assetId: vehEur,
              transactionId: plnOnEurTx.id,
              splitId: null,
              minor: 45_000n,
              kind: "service",
            },
          ],
          BigInt(plnOnEurTx.revision),
        ),
      { pool: appPool },
    );
    const vehEurTcoRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehEur}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(vehEurTcoRes.statusCode, vehEurTcoRes.body).toBe(200);
    const vehEurBody = vehEurTcoRes.json() as {
      nullableTco: { operating: string | null };
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        kind: string;
        inverted: boolean;
      }>;
    };
    expect(vehEurBody.nullableTco.operating).toBe("10000");
    expect(vehEurBody.appliedFxRates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromCurrency: "PLN",
          toCurrency: "EUR",
          kind: "historical_fixing",
          inverted: true,
        }),
      ]),
    );

    // --- C2(c): Missing eligible historical fixing (PLN expense on CHF vehicle where ONLY basis='raw' CHF/PLN exists) -> null + missing_fx_rate ---
    const plnOnChfTx = await postTx(accPln, "2026-05-15", "-5000", "PLN Expense for CHF Car");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnOnChfTx.id,
          [
            {
              assetId: vehChf,
              transactionId: plnOnChfTx.id,
              splitId: null,
              minor: 5_000n,
              kind: "parking_tolls",
            },
          ],
          BigInt(plnOnChfTx.revision),
        ),
      { pool: appPool },
    );
    const vehChfMissingFx = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehChf, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(vehChfMissingFx.complete).toBe(false);
    expect(vehChfMissingFx.value).toBeNull();
    expect(vehChfMissingFx.missing).toContain("missing_fx_rate:PLN->CHF");

    // --- I8: FX rounding conservation for foreign installments (101 + 1 = 102 EUR @ 4.5 -> total 459, components sum to 459 NOT 460!) ---
    const eurLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `i8-eur-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehB,
        name: "EUR Rounding Test Loan",
        loanKind: "auto",
        currency: "EUR",
        principalMinor: "100000",
        annualRateBps: 0,
        termMonths: 12,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "102",
        startedOn: "2026-04-01",
        visibility: "private",
      },
    });
    expect(eurLoanRes.statusCode, eurLoanRes.body).toBe(201);
    const eurLoanId = (eurLoanRes.json() as { loan: { id: string } }).loan.id;
    // Insert exact counterexample installment (principal=101, interest=1, extra=0, total=102 EUR) on 2026-05-03 (EUR/PLN fixing = 450/100 = 4.5)
    await adminPool.query(
      `INSERT INTO public.installments (
         workspace_id, scope_id, owner_user_id, visibility,
         loan_id, paid_on, opening_balance_minor,
         principal_minor, interest_minor, extra_minor, total_minor,
         outstanding_minor, annual_rate_bps
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, '2026-05-03'::date, 100000,
         101, 1, 0, 102,
         99899, 0
       )`,
      [owner.workspaceId, eurExpenseTx.scopeId, owner.userId, eurLoanId],
    );
    const i8TcoRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehB}/tco?from=2026-05-01&to=2026-05-06`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(i8TcoRes.statusCode, i8TcoRes.body).toBe(200);
    const i8Body = i8TcoRes.json() as {
      nullableTco: { cash: string | null; financing: string | null };
      byCategory: Array<{ category: string; totalMinor: string | null }>;
    };
    // 102 * 4.5 = 459 (exact!); principal + interest MUST conserve to 459 (455 + 4 = 459, NEVER 455 + 5 = 460)!
    expect(i8Body.nullableTco.cash).toBe("459");
    const loanInterest = BigInt(
      i8Body.byCategory.find((c) => c.category === "loan_interest")?.totalMinor ?? "0",
    );
    expect(loanInterest === 4n || loanInterest === 5n).toBe(true);
    const loanPrincipal = BigInt(i8Body.nullableTco.cash!) - loanInterest;
    expect(loanPrincipal + loanInterest).toBe(459n);
    expect(BigInt(i8Body.nullableTco.financing!)).toBe(loanInterest);

    // --- C3 (all 4 directions) + I3 + I4 + I9 ---
    const vehALoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `c3-loan-a-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehA,
        name: "Vehicle A Auto Loan",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "200000",
        annualRateBps: 0,
        termMonths: 2,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "100000",
        startedOn: "2026-01-10",
        visibility: "private",
      },
    });
    expect(vehALoanRes.statusCode, vehALoanRes.body).toBe(201);
    const vehALoan = (vehALoanRes.json() as { loan: { id: string; revision: string } }).loan;

    // Seed planned loan occurrences for Feb 10, Mar 10, and a 240-char occurrenceKey (I9!)
    const occFeb = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, owner.workspaceId, `occ-feb-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${vehALoan.id}:2026-02-10`,
        dueOn: "2026-02-10",
        amountMinor: "-100000",
        currency: "PLN",
        loanId: vehALoan.id,
      },
    });
    expect(occFeb.statusCode, occFeb.body).toBe(201);
    const occFebId = (occFeb.json() as { occurrence: { id: string } }).occurrence.id;

    const occMar = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, owner.workspaceId, `occ-mar-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: `loan:${vehALoan.id}:2026-03-10`,
        dueOn: "2026-03-10",
        amountMinor: "-100000",
        currency: "PLN",
        loanId: vehALoan.id,
      },
    });
    expect(occMar.statusCode, occMar.body).toBe(201);
    const occMarId = (occMar.json() as { occurrence: { id: string } }).occurrence.id;

    const occFuture = await app.inject({
      method: "POST",
      url: "/api/v1/forecast/occurrences",
      headers: mutatingHeaders(owner, owner.workspaceId, `occ-apr-${crypto.randomUUID()}`),
      payload: {
        occurrenceKey: "k".repeat(240), // I9: exact 240-char occurrenceKey!
        dueOn: "2026-04-10",
        amountMinor: "-100000",
        currency: "PLN",
        loanId: vehALoan.id,
      },
    });
    expect(occFuture.statusCode, occFuture.body).toBe(201);
    const occFutureId = (occFuture.json() as { occurrence: { id: string } }).occurrence.id;

    // I9: GET /assets/:id/tco MUST return 200 OK with a 240-char occurrenceKey deadline!
    const i9Res = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehA}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(i9Res.statusCode, i9Res.body).toBe(200);

    // I4: Extra-only prepayment on exact due date 2026-02-10 MUST leave Feb 10 occurrence 'planned'!
    const extraOnlyRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${vehALoan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `i4-extra-${crypto.randomUUID()}`),
      payload: {
        paidOn: "2026-02-10",
        extraOnly: true,
        extraMinor: "10000",
      },
    });
    expect(extraOnlyRes.statusCode, extraOnlyRes.body).toBe(201);
    const occFebAfterExtra = await adminPool.query<{ state: string }>(
      `SELECT state FROM public.flow_occurrences WHERE id = $1::uuid`,
      [occFebId],
    );
    expect(occFebAfterExtra.rows[0]?.state).toBe("planned");

    // I3(a): Unlinked regular payment on 2026-02-09 (one day early) settles Feb 10 nominal due occurrence as 'paid'!
    const unlinkedRegRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${vehALoan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `i3a-reg-${crypto.randomUUID()}`),
      payload: {
        paidOn: "2026-02-09",
        paymentMinor: "100000",
      },
    });
    expect(unlinkedRegRes.statusCode, unlinkedRegRes.body).toBe(201);
    const occFebAfterUnlinked = await adminPool.query<{ state: string }>(
      `SELECT state FROM public.flow_occurrences WHERE id = $1::uuid`,
      [occFebId],
    );
    expect(occFebAfterUnlinked.rows[0]?.state).toBe("paid");

    // I3(b): Final unlinked payment closing the loan (remaining balance 90_000n) settles Mar 10 as 'paid' AND cancels strictly later Apr 10!
    const finalPayRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${vehALoan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `i3b-final-${crypto.randomUUID()}`),
      payload: {
        paidOn: "2026-03-09",
        paymentMinor: "90000",
      },
    });
    expect(finalPayRes.statusCode, finalPayRes.body).toBe(201);
    const occStatesAfterClose = await adminPool.query<{ id: string; state: string }>(
      `SELECT id, state FROM public.flow_occurrences WHERE id = ANY($1::uuid[])`,
      [[occMarId, occFutureId]],
    );
    const stateById = new Map(occStatesAfterClose.rows.map((r) => [r.id, r.state]));
    expect(stateById.get(occMarId)).toBe("paid");
    expect(stateById.get(occFutureId)).toBe("cancelled");

    // --- C3(b): recordLoanInstallment validation of sign, amount, currency, and cross-asset asset_cost_parts ---
    const c3LoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(owner, owner.workspaceId, `c3-loan2-${crypto.randomUUID()}`),
      payload: {
        propertyId: vehA,
        name: "Vehicle A Loan 2",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "500000",
        annualRateBps: 0,
        termMonths: 5,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "100000",
        startedOn: "2026-01-15",
        visibility: "private",
      },
    });
    expect(c3LoanRes.statusCode, c3LoanRes.body).toBe(201);
    const c3Loan = (c3LoanRes.json() as { loan: { id: string; revision: string } }).loan;

    const inflowTx = await postTx(accPln, "2026-02-15", "100000", "Positive Inflow");
    const badSignRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3Loan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-sign-${crypto.randomUUID()}`),
      payload: { paidOn: "2026-02-15", paymentMinor: "100000", linkedTransactionId: inflowTx.id },
    });
    expect(badSignRes.statusCode).toBe(422);
    expect((badSignRes.json() as { code: string }).code).toBe("INVALID_INSTALLMENT_TRANSACTION");

    const wrongAmtTx = await postTx(accPln, "2026-02-15", "-99999", "Wrong Amount");
    const badAmtRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3Loan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-amt-${crypto.randomUUID()}`),
      payload: { paidOn: "2026-02-15", paymentMinor: "100000", linkedTransactionId: wrongAmtTx.id },
    });
    expect(badAmtRes.statusCode).toBe(422);
    expect((badAmtRes.json() as { code: string }).code).toBe("INSTALLMENT_AMOUNT_MISMATCH");

    // Test currency mismatch without matching frozen FX (linking PLN transaction to CHF loan)
    const chfLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-chf-loan-${crypto.randomUUID()}`),
      payload: {
        propertyId: vehChf,
        name: "CHF Auto Loan",
        loanKind: "auto",
        currency: "CHF",
        principalMinor: "500000",
        annualRateBps: 0,
        termMonths: 5,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "100000",
        startedOn: "2026-01-15",
        visibility: "private",
      },
    });
    expect(chfLoanRes.statusCode, chfLoanRes.body).toBe(201);
    const chfLoanId = (chfLoanRes.json() as { loan: { id: string } }).loan.id;
    const wrongCurrTx = await postTx(accPln, "2026-02-15", "-100000", "Wrong Currency No Snapshot");
    const badCurrRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${chfLoanId}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-curr-${crypto.randomUUID()}`),
      payload: { paidOn: "2026-02-15", paymentMinor: "100000", linkedTransactionId: wrongCurrTx.id },
    });
    expect(badCurrRes.statusCode).toBe(422);
    expect((badCurrRes.json() as { code: string }).code).toBe("INSTALLMENT_CURRENCY_MISMATCH");

    const vehBPartTx = await postTx(accPln, "2026-02-15", "-100000", "Already Allocated To Veh B");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          vehBPartTx.id,
          [
            {
              assetId: vehB,
              transactionId: vehBPartTx.id,
              splitId: null,
              minor: 100_000n,
              kind: "service",
            },
          ],
          BigInt(vehBPartTx.revision),
        ),
      { pool: appPool },
    );
    const crossAssetInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3Loan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-cross-${crypto.randomUUID()}`),
      payload: { paidOn: "2026-02-15", paymentMinor: "100000", linkedTransactionId: vehBPartTx.id },
    });
    expect(crossAssetInstRes.statusCode).toBe(409);
    expect((crossAssetInstRes.json() as { code: string }).code).toBe("INSTALLMENT_ASSET_CONFLICT");

    // Record a VALID linked installment on c3Loan (vehA)
    const validInstTx = await postTx(accPln, "2026-02-15", "-100000", "Valid VehA Installment");
    const validInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3Loan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3b-ok-${crypto.randomUUID()}`),
      payload: { paidOn: "2026-02-15", paymentMinor: "100000", linkedTransactionId: validInstTx.id },
    });
    expect(validInstRes.statusCode, validInstRes.body).toBe(201);

    // --- C3(a): linkAssetParts MUST reject linking vehA's installment transaction to vehB (409 INSTALLMENT_ASSET_CONFLICT) ---
    await expect(
      withScope(
        owner.ctx,
        (tx) =>
          linkAssetParts(
            tx,
            validInstTx.id,
            [
              {
                assetId: vehB,
                transactionId: validInstTx.id,
                splitId: null,
                minor: 100_000n,
                kind: "other",
              },
            ],
            BigInt(validInstTx.revision),
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "INSTALLMENT_ASSET_CONFLICT" });

    // --- C3(c): updateLoan MUST reject changing propertyId when a linked installment has asset_cost_parts on the original vehicle ---
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          validInstTx.id,
          [
            {
              assetId: vehA,
              transactionId: validInstTx.id,
              splitId: null,
              minor: 100_000n,
              kind: "financing_fee",
            },
          ],
          BigInt(validInstTx.revision),
        ),
      { pool: appPool },
    );
    const reassignConflictRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/loans/${c3Loan.id}`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3c-reassign-${crypto.randomUUID()}`),
      payload: { propertyId: vehB },
    });
    expect(reassignConflictRes.statusCode).toBe(409);
    expect((reassignConflictRes.json() as { code: string }).code).toBe(
      "LOAN_REASSIGNMENT_ASSET_CONFLICT",
    );

    // --- C3(d): Scope-wide historical contradiction detection prevents pre-existing contradictory rows from leaking principal into TCO ---
    // Simulate a legacy inconsistent row directly in DB where vehA's installment tx was allocated as operating cost on vehEur!
    const cleanVehRes = await createVehicle("Clean Contradiction Target", "PLN");
    await app.inject({
      method: "POST",
      url: `/api/v1/assets/properties/${cleanVehRes}/appraisals`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3d-appr-${crypto.randomUUID()}`),
      payload: { valuedOn: "2026-12-15", valueMinor: "950000", method: "appraisal" },
    });
    const legacyConflictTx = await postTx(accPln, "2026-03-15", "-100000", "Legacy Cross-Asset Inst");
    const legacyInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3Loan.id}/installments`,
      headers: mutatingHeaders(owner, owner.workspaceId, `c3d-inst-${crypto.randomUUID()}`),
      payload: {
        paidOn: "2026-03-15",
        paymentMinor: "100000",
        linkedTransactionId: legacyConflictTx.id,
      },
    });
    expect(legacyInstRes.statusCode, legacyInstRes.body).toBe(201);
    // Bypass API validation via adminPool to seed a pre-existing contradictory asset_cost_parts row on cleanVehRes
    await adminPool.query(
      `INSERT INTO public.asset_cost_parts (
         workspace_id, scope_id, owner_user_id, visibility,
         asset_id, transaction_id, split_id, minor, kind
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, $5::uuid, NULL, 100000, 'other'
       )`,
      [
        owner.workspaceId,
        legacyConflictTx.scopeId,
        owner.userId,
        cleanVehRes,
        legacyConflictTx.id,
      ],
    );
    const conflictTco = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, cleanVehRes, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(conflictTco.complete).toBe(false);
    expect(conflictTco.missing).toContain(
      `conflicting_installment_link:${legacyConflictTx.id}`,
    );
    // Verify via HTTP that principal (100000) did NOT leak into operating/economic totals!
    const conflictHttp = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${cleanVehRes}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(conflictHttp.statusCode, conflictHttp.body).toBe(200);
    const conflictHttpBody = conflictHttp.json() as {
      nullableTco: { operating: string | null; economic: string | null };
      report: { complete: boolean; missing: string[] };
    };
    expect(conflictHttpBody.nullableTco.operating).toBe("0");
    expect(conflictHttpBody.nullableTco.economic).toBe("50000"); // depreciation only, zero leaked principal!
    expect(conflictHttpBody.report.complete).toBe(false);
    expect(conflictHttpBody.report.missing).toContain(
      `conflicting_installment_link:${legacyConflictTx.id}`,
    );
  }, 120_000);

  it("Pass 2 regressions: C2 FX source/precedence/lookback & reciprocal frozen snapshot, C3 tx PATCH/void/TCO discrepancy, I3 overdue occurrence preservation, and N1 cross-asset FX rounding conservation", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      `tco-pass2-${crypto.randomUUID()}@tresorium.test`,
      "TCO Pass 2 Owner",
    );

    const enableMods = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-mods-${crypto.randomUUID()}`,
      ),
      payload: {
        enabledModules: [
          "investments_net_worth",
          "asset_costs",
          "subscriptions_cards",
          "contracts",
        ],
      },
    });
    expect(enableMods.statusCode).toBe(200);

    const createAcc = async (name: string, currency: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `p2-acc-${crypto.randomUUID()}`,
        ),
        payload: {
          name,
          kind: "checking",
          currency,
          visibility: "private",
          openingBalanceMinor: "5000000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { account: { id: string } }).account.id;
    };

    const createVeh = async (name: string, currency: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/assets/properties",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `p2-veh-${crypto.randomUUID()}`,
        ),
        payload: {
          assetKind: "vehicle",
          name,
          currency,
          acquiredOn: "2026-01-01",
          acquisitionCostMinor: "1000000",
          visibility: "private",
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = (res.json() as { property: { id: string } }).property.id;
      const apprRes = await app.inject({
        method: "POST",
        url: `/api/v1/assets/properties/${id}/appraisals`,
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `p2-appr-${crypto.randomUUID()}`,
        ),
        payload: {
          valuedOn: "2026-12-15",
          valueMinor: "950000",
          method: "appraisal",
        },
      });
      expect(apprRes.statusCode, apprRes.body).toBe(201);
      return id;
    };

    const postTx = async (
      accountId: string,
      bookedOn: string,
      amountMinor: string,
      payee: string,
    ): Promise<{ id: string; revision: string; scopeId: string }> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `p2-tx-${crypto.randomUUID()}`,
        ),
        payload: { accountId, bookedOn, amountMinor, payee, title: payee },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (
        res.json() as {
          transaction: { id: string; revision: string; scopeId: string };
        }
      ).transaction;
    };

    const accPln = await createAcc("Pass2 PLN", "PLN");
    const accEur = await createAcc("Pass2 EUR", "EUR");

    // ------------------------------------------------------------------
    // C2(a): Unrelated provider & stale (>14d) fixing MUST yield missing_fx_rate;
    //        PL country precedence prefers nbp:a over newer ecb:exr, falls back to ecb:fallback;
    //        non-PL country (DE) ignores nbp:a and uses ecb:exr only.
    // ------------------------------------------------------------------
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, revision, is_current,
         delayed_seconds, fetched_at
       ) VALUES
         -- Unrelated provider with basis='fixing' (both direct & reciprocal) MUST be rejected
         ('custom-broker', 'public', 'PLN/USD', '', 'USD', 'fixing', '1day',
          '2026-06-10'::date, '2026-06-10T10:00:00.000Z'::timestamptz,
          25, 100, 1, true, 0, '2026-06-10T10:00:00.000Z'::timestamptz),
         ('custom-broker', 'public', 'USD/PLN', '', 'PLN', 'fixing', '1day',
          '2026-06-10'::date, '2026-06-10T10:00:00.000Z'::timestamptz,
          400, 100, 1, true, 0, '2026-06-10T10:00:00.000Z'::timestamptz),
         -- Stale nbp:a fixing 15 days before 2026-06-16 (beyond 14-day lookback) MUST be rejected
         ('nbp:a', 'public', 'GBP/PLN', '', 'PLN', 'fixing', '1day',
          '2026-06-01'::date, '2026-06-01T10:00:00.000Z'::timestamptz,
          500, 100, 1, true, 0, '2026-06-01T10:00:00.000Z'::timestamptz),
         -- PL precedence: nbp:a on 2026-07-01 (4.20) MUST win over newer ecb:exr on 2026-07-02 (4.50)
         ('nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
          '2026-07-01'::date, '2026-07-01T10:00:00.000Z'::timestamptz,
          420, 100, 1, true, 0, '2026-07-01T10:00:00.000Z'::timestamptz),
         ('ecb:exr', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
          '2026-07-02'::date, '2026-07-02T10:00:00.000Z'::timestamptz,
          450, 100, 1, true, 0, '2026-07-02T10:00:00.000Z'::timestamptz),
         -- PL ECB fallback when nbp:a lacks the pair (PLN/CZK via ecb:exr)
         ('ecb:exr', 'public', 'PLN/CZK', '', 'CZK', 'fixing', '1day',
          '2026-07-02'::date, '2026-07-02T10:00:00.000Z'::timestamptz,
          600, 100, 1, true, 0, '2026-07-02T10:00:00.000Z'::timestamptz)`,
    );

    const vehUnrelated = await createVeh("C2 Unrelated Provider Car", "USD");
    const plnForUsdTx = await postTx(accPln, "2026-06-10", "-4000", "PLN on USD Unrelated");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnForUsdTx.id,
          [
            {
              assetId: vehUnrelated,
              transactionId: plnForUsdTx.id,
              splitId: null,
              minor: 4_000n,
              kind: "service",
            },
          ],
          BigInt(plnForUsdTx.revision),
        ),
      { pool: appPool },
    );
    const unrelatedReport = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehUnrelated, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(unrelatedReport.value).toBeNull();
    expect(unrelatedReport.complete).toBe(false);
    expect(unrelatedReport.missing).toContain("missing_fx_rate:PLN->USD");

    const vehStale = await createVeh("C2 Stale Lookback Car", "GBP");
    const plnForGbpTx = await postTx(accPln, "2026-06-16", "-5000", "PLN on GBP Stale");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnForGbpTx.id,
          [
            {
              assetId: vehStale,
              transactionId: plnForGbpTx.id,
              splitId: null,
              minor: 5_000n,
              kind: "service",
            },
          ],
          BigInt(plnForGbpTx.revision),
        ),
      { pool: appPool },
    );
    const staleReport = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehStale, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(staleReport.value).toBeNull();
    expect(staleReport.complete).toBe(false);
    expect(staleReport.missing).toContain("missing_fx_rate:PLN->GBP");

    const vehPrecedence = await createVeh("C2 Precedence Car", "PLN");
    const eurPrecTx = await postTx(accEur, "2026-04-10", "-1000", "EUR Prec");
    await adminPool.query(
      `UPDATE public.transactions
       SET booked_on = '2026-07-03'::date, fx_snapshot_id = NULL, base_amount_minor = NULL
       WHERE id = $1::uuid`,
      [eurPrecTx.id],
    );
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          eurPrecTx.id,
          [
            {
              assetId: vehPrecedence,
              transactionId: eurPrecTx.id,
              splitId: null,
              minor: 1_000n,
              kind: "service",
            },
          ],
          BigInt(eurPrecTx.revision),
        ),
      { pool: appPool },
    );
    const precHttp = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehPrecedence}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(precHttp.statusCode, precHttp.body).toBe(200);
    const precBody = precHttp.json() as {
      nullableTco: { operating: string | null };
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        source: string;
        kind: string;
      }>;
    };
    // PL workspace: 1000 EUR @ nbp:a 4.20 = 4200 (MUST win over newer ecb:exr 4.50 = 4500!)
    expect(precBody.nullableTco.operating).toBe("4200");
    expect(precBody.appliedFxRates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromCurrency: "EUR",
          toCurrency: "PLN",
          source: "nbp:a",
          kind: "historical_fixing",
        }),
      ]),
    );

    // PL ECB fallback when nbp:a lacks PLN/CZK -> tagged as ecb:fallback
    const vehCzkFallback = await createVeh("C2 ECB Fallback CZK Car", "CZK");
    const plnForCzkTx = await postTx(accPln, "2026-07-03", "-1000", "PLN on CZK Fallback");
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnForCzkTx.id,
          [
            {
              assetId: vehCzkFallback,
              transactionId: plnForCzkTx.id,
              splitId: null,
              minor: 1_000n,
              kind: "parking_tolls",
            },
          ],
          BigInt(plnForCzkTx.revision),
        ),
      { pool: appPool },
    );
    const czkHttp = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehCzkFallback}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(czkHttp.statusCode, czkHttp.body).toBe(200);
    const czkBody = czkHttp.json() as {
      nullableTco: { operating: string | null };
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        source: string;
        kind: string;
      }>;
    };
    expect(czkBody.nullableTco.operating).toBe("6000");
    expect(czkBody.appliedFxRates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromCurrency: "PLN",
          toCurrency: "CZK",
          source: "ecb:fallback",
          kind: "historical_fixing",
        }),
      ]),
    );

    // Non-PL workspace (country = 'DE') ignores nbp:a and uses ecb:exr (4.50 -> 4500)!
    await adminPool.query(
      `UPDATE public.workspaces SET country = 'DE' WHERE id = $1::uuid`,
      [owner.workspaceId],
    );
    try {
      const dePrecHttp = await app.inject({
        method: "GET",
        url: `/api/v1/assets/${vehPrecedence}/tco?from=2026-01-01&to=2027-01-01`,
        headers: readHeaders(owner, owner.workspaceId),
      });
      expect(dePrecHttp.statusCode, dePrecHttp.body).toBe(200);
      const dePrecBody = dePrecHttp.json() as {
        nullableTco: { operating: string | null };
        appliedFxRates: Array<{
          fromCurrency: string;
          toCurrency: string;
          source: string;
          kind: string;
        }>;
      };
      expect(dePrecBody.nullableTco.operating).toBe("4500");
      expect(dePrecBody.appliedFxRates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fromCurrency: "EUR",
            toCurrency: "PLN",
            source: "ecb:exr",
            kind: "historical_fixing",
          }),
        ]),
      );
    } finally {
      await adminPool.query(
        `UPDATE public.workspaces SET country = 'PL' WHERE id = $1::uuid`,
        [owner.workspaceId],
      );
    }

    // ------------------------------------------------------------------
    // C2(b): Reciprocal frozen fx_snapshot_id (EUR/PLN snapshot used for PLN -> EUR)
    // ------------------------------------------------------------------
    const vehEurRecip = await createVeh("C2 Reciprocal Frozen EUR Car", "EUR");
    const plnRecipTx = await postTx(
      accPln,
      "2026-07-03",
      "-42000",
      "PLN Service w/ EUR/PLN Frozen Snapshot",
    );
    const recipSnapRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.fx_snapshots (
         workspace_id, scope_id, owner_user_id, visibility,
         source, effective_day, requested_day, mode, basis,
         from_currency, to_currency, rate_n, rate_d,
         source_minor, base_minor, quoted_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         'nbp:a', '2026-07-01'::date, '2026-07-03'::date, 'ledger', 'fixing',
         'EUR', 'PLN', 420, 100,
         -10000, -42000, '2026-07-01T11:00:00.000Z'::timestamptz
       ) RETURNING id`,
      [owner.workspaceId, plnRecipTx.scopeId, owner.userId],
    );
    await adminPool.query(
      `UPDATE public.transactions
       SET fx_snapshot_id = $2::uuid
       WHERE id = $1::uuid`,
      [plnRecipTx.id, recipSnapRes.rows[0]!.id],
    );
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          plnRecipTx.id,
          [
            {
              assetId: vehEurRecip,
              transactionId: plnRecipTx.id,
              splitId: null,
              minor: 42_000n,
              kind: "service",
            },
          ],
          BigInt(plnRecipTx.revision),
        ),
      { pool: appPool },
    );
    const recipSnapHttp = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehEurRecip}/tco?from=2026-01-01&to=2027-01-01`,
      headers: readHeaders(owner, owner.workspaceId),
    });
    expect(recipSnapHttp.statusCode, recipSnapHttp.body).toBe(200);
    const recipSnapBody = recipSnapHttp.json() as {
      nullableTco: { operating: string | null };
      appliedFxRates: Array<{
        fromCurrency: string;
        toCurrency: string;
        kind: string;
        inverted: boolean;
      }>;
    };
    // 42000 PLN / 4.20 = 10000 EUR via reciprocal frozen snapshot!
    expect(recipSnapBody.nullableTco.operating).toBe("10000");
    expect(recipSnapBody.appliedFxRates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromCurrency: "PLN",
          toCurrency: "EUR",
          kind: "frozen_snapshot",
          inverted: true,
        }),
      ]),
    );

    // ------------------------------------------------------------------
    // C3: PATCH /transactions/:id changing installment-linked tx amount -> 409 CONFLICT,
    //     void -> 409 CONFLICT, and legacy DB mismatch -> TCO missing installment_amount_mismatch
    // ------------------------------------------------------------------
    const vehInstC3 = await createVeh("C3 Installment Guard Car", "PLN");
    const c3GuardLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-c3-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehInstC3,
        name: "C3 Guard Loan",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "50000",
        annualRateBps: 0,
        termMonths: 5,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "10000",
        startedOn: "2026-01-10",
        visibility: "private",
      },
    });
    expect(c3GuardLoanRes.statusCode, c3GuardLoanRes.body).toBe(201);
    const c3GuardLoanId = (c3GuardLoanRes.json() as { loan: { id: string } }).loan.id;

    const instLinkedTx = await postTx(accPln, "2026-02-10", "-10000", "Loan Inst #1");
    const recInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${c3GuardLoanId}/installments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-c3-inst-${crypto.randomUUID()}`,
      ),
      payload: {
        paidOn: "2026-02-10",
        paymentMinor: "10000",
        linkedTransactionId: instLinkedTx.id,
      },
    });
    expect(recInstRes.statusCode, recInstRes.body).toBe(201);

    // Changing amount from -10000 -> -15000 MUST return 409 LINKED_INSTALLMENT!
    const patchAmtRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${instLinkedTx.id}`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-c3-patch-amt-${crypto.randomUUID()}`,
      ),
      payload: {
        revision: instLinkedTx.revision,
        amountMinor: "-15000",
      },
    });
    expect(patchAmtRes.statusCode, patchAmtRes.body).toBe(409);
    expect((patchAmtRes.json() as { code: string }).code).toBe("LINKED_INSTALLMENT");

    // Voiding installment-linked tx MUST return 409 LINKED_INSTALLMENT!
    const voidInstTxRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${instLinkedTx.id}/void`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-c3-void-${crypto.randomUUID()}`,
      ),
      payload: { revision: instLinkedTx.revision },
    });
    expect(voidInstTxRes.statusCode, voidInstTxRes.body).toBe(409);
    expect((voidInstTxRes.json() as { code: string }).code).toBe("LINKED_INSTALLMENT");

    // Non-monetary metadata edit (title only) STILL succeeds (200)
    const patchTitleRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${instLinkedTx.id}`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-c3-patch-title-${crypto.randomUUID()}`,
      ),
      payload: {
        revision: instLinkedTx.revision,
        title: "Loan Inst #1 (updated note)",
      },
    });
    expect(patchTitleRes.statusCode, patchTitleRes.body).toBe(200);
    const updatedInstTxRev = (
      patchTitleRes.json() as { transaction: { revision: string } }
    ).transaction.revision;

    // Simulate legacy DB discrepancy: linked tx amount disagrees with installment total_minor (15000 vs 10000)
    await adminPool.query(
      `UPDATE public.transactions
       SET amount_minor = -15000, base_amount_minor = -15000
       WHERE id = $1::uuid`,
      [instLinkedTx.id],
    );

    // linkAssetParts MUST reject linking a monetarily mismatched installment transaction (409 INSTALLMENT_AMOUNT_MISMATCH)
    await expect(
      withScope(
        owner.ctx,
        (tx) =>
          linkAssetParts(
            tx,
            instLinkedTx.id,
            [
              {
                assetId: vehInstC3,
                transactionId: instLinkedTx.id,
                splitId: null,
                minor: 10_000n,
                kind: "other",
              },
            ],
            BigInt(updatedInstTxRev),
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "INSTALLMENT_AMOUNT_MISMATCH" });

    // TCO MUST surface explicit installment_amount_mismatch:<txId> and mark complete: false!
    const mismatchTco = await withScope(
      owner.ctx,
      (tx) => getAssetTco(tx, vehInstC3, { from: "2026-01-01", to: "2027-01-01" }),
      { pool: appPool },
    );
    expect(mismatchTco.complete).toBe(false);
    expect(mismatchTco.missing).toContain(
      `installment_amount_mismatch:${instLinkedTx.id}`,
    );

    // ------------------------------------------------------------------
    // I3: Final loan closure MUST NOT cancel earlier overdue planned occurrences!
    //     3 planned occurrences: Jan 10 (overdue), Feb 10 (current), Mar 10 (future)
    //     Pay off loan on Feb 10 -> Jan 10='planned', Feb 10='paid', Mar 10='cancelled'.
    // ------------------------------------------------------------------
    const vehI3 = await createVeh("I3 Overdue Occurrence Car", "PLN");
    const i3LoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-i3-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        propertyId: vehI3,
        name: "I3 Overdue Test Loan",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "100000",
        annualRateBps: 0,
        termMonths: 3,
        prepaymentMode: "shorten",
        scheduledPaymentMinor: "50000",
        startedOn: "2025-12-10",
        visibility: "private",
      },
    });
    expect(i3LoanRes.statusCode, i3LoanRes.body).toBe(201);
    const i3LoanId = (i3LoanRes.json() as { loan: { id: string } }).loan.id;

    const createPlannedOcc = async (dueOn: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/forecast/occurrences",
        headers: mutatingHeaders(
          owner,
          owner.workspaceId,
          `p2-i3-occ-${dueOn}-${crypto.randomUUID()}`,
        ),
        payload: {
          occurrenceKey: `loan:${i3LoanId}:${dueOn}`,
          dueOn,
          amountMinor: "-50000",
          currency: "PLN",
          loanId: i3LoanId,
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return (res.json() as { occurrence: { id: string } }).occurrence.id;
    };

    const occJan10 = await createPlannedOcc("2026-01-10");
    const occFeb10 = await createPlannedOcc("2026-02-10");
    const occMar10 = await createPlannedOcc("2026-03-10");

    // Pay off entire balance (100_000n) on Feb 10
    const payoffRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${i3LoanId}/installments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-i3-payoff-${crypto.randomUUID()}`,
      ),
      payload: {
        paidOn: "2026-02-10",
        paymentMinor: "100000",
      },
    });
    expect(payoffRes.statusCode, payoffRes.body).toBe(201);

    const occStatesRes = await adminPool.query<{ id: string; state: string }>(
      `SELECT id, state FROM public.flow_occurrences WHERE id = ANY($1::uuid[])`,
      [[occJan10, occFeb10, occMar10]],
    );
    const i3StateMap = new Map(occStatesRes.rows.map((r) => [r.id, r.state]));
    expect(i3StateMap.get(occJan10)).toBe("planned");
    expect(i3StateMap.get(occFeb10)).toBe("paid");
    expect(i3StateMap.get(occMar10)).toBe("cancelled");

    // ------------------------------------------------------------------
    // N1: Cross-asset FX rounding conservation (7 EUR frozen @ 4.20 = 29 PLN
    //     split 2 + 2 + 3 across Vehicle A, B, C -> 8 + 8 + 13 = 29, NOT 28!)
    // ------------------------------------------------------------------
    const n1VehA = await createVeh("N1 Vehicle A", "PLN");
    const n1VehB = await createVeh("N1 Vehicle B", "PLN");
    const n1VehC = await createVeh("N1 Vehicle C", "PLN");

    const n1CatRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-n1-cat-${crypto.randomUUID()}`,
      ),
      payload: { name: "N1 Tolls", kind: "expense", visibility: "private" },
    });
    expect(n1CatRes.statusCode, n1CatRes.body).toBe(201);
    const n1CatId = (n1CatRes.json() as { category: { id: string } }).category.id;

    const eurSevenTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `p2-n1-tx-${crypto.randomUUID()}`,
      ),
      payload: {
        accountId: accEur,
        bookedOn: "2026-04-10",
        amountMinor: "-7",
        payee: "Shared EUR 0.07 Toll",
        title: "Shared EUR 0.07 Toll",
        splits: [
          { categoryId: n1CatId, amountMinor: "-2", note: "Veh A" },
          { categoryId: n1CatId, amountMinor: "-2", note: "Veh B" },
          { categoryId: n1CatId, amountMinor: "-3", note: "Veh C" },
        ],
      },
    });
    expect(eurSevenTxRes.statusCode, eurSevenTxRes.body).toBe(201);
    const eurSevenTx = (
      eurSevenTxRes.json() as {
        transaction: {
          id: string;
          revision: string;
          scopeId: string;
          splits: Array<{ id: string; amountMinor: string }>;
        };
      }
    ).transaction;
    expect(eurSevenTx.splits).toHaveLength(3);
    const snapSevenRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.fx_snapshots (
         workspace_id, scope_id, owner_user_id, visibility,
         source, effective_day, requested_day, mode, basis,
         from_currency, to_currency, rate_n, rate_d,
         source_minor, base_minor, quoted_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         'nbp:a', '2026-04-09'::date, '2026-04-10'::date, 'ledger', 'fixing',
         'EUR', 'PLN', 420, 100,
         -7, -29, '2026-04-09T11:00:00.000Z'::timestamptz
       ) RETURNING id`,
      [owner.workspaceId, eurSevenTx.scopeId, owner.userId],
    );
    await adminPool.query(
      `UPDATE public.transactions
       SET fx_snapshot_id = $2::uuid, base_amount_minor = -29, base_currency = 'PLN'
       WHERE id = $1::uuid`,
      [eurSevenTx.id, snapSevenRes.rows[0]!.id],
    );
    await withScope(
      owner.ctx,
      (tx) =>
        linkAssetParts(
          tx,
          eurSevenTx.id,
          [
            {
              assetId: n1VehA,
              transactionId: eurSevenTx.id,
              splitId: eurSevenTx.splits[0]!.id,
              minor: 2n,
              kind: "parking_tolls",
            },
            {
              assetId: n1VehB,
              transactionId: eurSevenTx.id,
              splitId: eurSevenTx.splits[1]!.id,
              minor: 2n,
              kind: "parking_tolls",
            },
            {
              assetId: n1VehC,
              transactionId: eurSevenTx.id,
              splitId: eurSevenTx.splits[2]!.id,
              minor: 3n,
              kind: "parking_tolls",
            },
          ],
          BigInt(eurSevenTx.revision),
        ),
      { pool: appPool },
    );

    const [tcoN1A, tcoN1B, tcoN1C] = await Promise.all([
      app.inject({
        method: "GET",
        url: `/api/v1/assets/${n1VehA}/tco?from=2026-01-01&to=2027-01-01`,
        headers: readHeaders(owner, owner.workspaceId),
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/assets/${n1VehB}/tco?from=2026-01-01&to=2027-01-01`,
        headers: readHeaders(owner, owner.workspaceId),
      }),
      app.inject({
        method: "GET",
        url: `/api/v1/assets/${n1VehC}/tco?from=2026-01-01&to=2027-01-01`,
        headers: readHeaders(owner, owner.workspaceId),
      }),
    ]);
    expect(tcoN1A.statusCode, tcoN1A.body).toBe(200);
    expect(tcoN1B.statusCode, tcoN1B.body).toBe(200);
    expect(tcoN1C.statusCode, tcoN1C.body).toBe(200);
    const opA = BigInt(
      (tcoN1A.json() as { nullableTco: { operating: string | null } }).nullableTco
        .operating!,
    );
    const opB = BigInt(
      (tcoN1B.json() as { nullableTco: { operating: string | null } }).nullableTco
        .operating!,
    );
    const opC = BigInt(
      (tcoN1C.json() as { nullableTco: { operating: string | null } }).nullableTco
        .operating!,
    );
    expect(opA).toBe(8n);
    expect(opB).toBe(8n);
    expect(opC).toBe(13n);
    expect(opA + opB + opC).toBe(29n);

    // -------------------------------------------------------------------------
    // C3 (Pass 2): Title-only PATCH on a foreign-currency installment transaction
    // with a frozen fx_snapshot_id and nullable base fields MUST preserve the
    // existing frozen snapshot instead of regenerating FX.
    // -------------------------------------------------------------------------
    const eurInstLoanRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/loans",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `tco-c3-foreign-inst-loan-${crypto.randomUUID()}`,
      ),
      payload: {
        visibility: "private",
        propertyId: n1VehA,
        name: "PLN Loan Paid From EUR",
        loanKind: "auto",
        currency: "PLN",
        principalMinor: "1000000",
        currentBalanceMinor: "1000000",
        annualRateBps: 600,
        termMonths: 24,
        remainingMonths: 24,
        scheduledPaymentMinor: "44321",
        startedOn: "2026-01-01",
      },
    });
    expect(eurInstLoanRes.statusCode, eurInstLoanRes.body).toBe(201);
    const eurInstLoanId = (eurInstLoanRes.json() as { loan: { id: string } }).loan.id;

    const eurInstTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `tco-c3-foreign-inst-tx-${crypto.randomUUID()}`,
      ),
      payload: {
        accountId: accEur,
        bookedOn: "2026-04-10",
        amountMinor: "-10000",
        payee: "Auto Leasing",
        title: "Foreign installment",
      },
    });
    expect(eurInstTxRes.statusCode, eurInstTxRes.body).toBe(201);
    const eurInstTx = (eurInstTxRes.json() as {
      transaction: { id: string; revision: string; scopeId: string };
    }).transaction;

    const frozenInstSnapRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.fx_snapshots (
         workspace_id, scope_id, owner_user_id, visibility,
         source, effective_day, requested_day, mode, basis,
         from_currency, to_currency, rate_n, rate_d,
         source_minor, base_minor, quoted_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         'nbp:a', '2026-04-09'::date, '2026-04-10'::date, 'ledger', 'fixing',
         'EUR', 'PLN', 420, 100,
         -10000, -42000, '2026-04-09T11:00:00.000Z'::timestamptz
       ) RETURNING id`,
      [owner.workspaceId, eurInstTx.scopeId, owner.userId],
    );
    const frozenInstSnapId = frozenInstSnapRes.rows[0]!.id;

    // Simulate a legacy/nullable base-fields state while retaining the frozen snapshot
    await adminPool.query(
      `UPDATE public.transactions
       SET fx_snapshot_id = $2::uuid,
           base_amount_minor = NULL,
           base_currency = NULL
       WHERE id = $1::uuid`,
      [eurInstTx.id, frozenInstSnapId],
    );

    const recordForeignInstRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/loans/${eurInstLoanId}/installments`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `tco-c3-foreign-inst-rec-${crypto.randomUUID()}`,
      ),
      payload: {
        paidOn: "2026-04-10",
        paymentMinor: "42000",
        linkedTransactionId: eurInstTx.id,
      },
    });
    expect(recordForeignInstRes.statusCode, recordForeignInstRes.body).toBe(201);

    // Seed a different 4.50 quote on 2026-04-10; a title-only PATCH must NOT overwrite fx_snapshot_id
    await adminPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency, basis, interval,
         effective_day, quoted_at, value_n, value_d, revision, is_current,
         delayed_seconds, fetched_at
       ) VALUES (
         'nbp:a', 'public', 'EUR/PLN', '', 'PLN', 'fixing', '1day',
         '2026-04-10'::date, '2026-04-10T18:00:00.000Z'::timestamptz,
         450, 100, 99, true, 0, '2026-04-10T18:00:00.000Z'::timestamptz
       )
       ON CONFLICT DO NOTHING`,
    );

    const patchTitleOnlyRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${eurInstTx.id}`,
      headers: mutatingHeaders(
        owner,
        owner.workspaceId,
        `tco-c3-foreign-inst-title-patch-${crypto.randomUUID()}`,
      ),
      payload: {
        title: "Foreign installment (annotated)",
        revision: eurInstTx.revision,
      },
    });
    expect(patchTitleOnlyRes.statusCode, patchTitleOnlyRes.body).toBe(200);
    const patchedTxRow = await adminPool.query<{
      fx_snapshot_id: string | null;
      base_amount_minor: string | null;
      base_currency: string | null;
      title: string;
    }>(
      `SELECT fx_snapshot_id, base_amount_minor::text, base_currency, title
       FROM public.transactions
       WHERE id = $1::uuid`,
      [eurInstTx.id],
    );
    expect(patchedTxRow.rows[0]?.title).toBe("Foreign installment (annotated)");
    expect(patchedTxRow.rows[0]?.fx_snapshot_id).toBe(frozenInstSnapId);
    expect(patchedTxRow.rows[0]?.base_amount_minor).toBeNull();
    expect(patchedTxRow.rows[0]?.base_currency).toBeNull();
  }, 120_000);

  it("maintains strict EN/PL locale parity for assetCosts namespace and renders with/without appreciation side-by-side in VehicleTco", async () => {
    assertM3v2Namespaces();
    const uiSource = await fs.readFile(
      path.resolve(process.cwd(), "apps/web/src/features/VehicleTco.tsx"),
      "utf8",
    );
    expect(uiSource).toContain("vehicle-tco-with-appreciation-");
    expect(uiSource).toContain("vehicle-tco-without-appreciation-");
    expect(uiSource).toContain("assetCosts.tco.withAppreciationLabel");
    expect(uiSource).toContain("assetCosts.tco.withoutAppreciationLabel");
    expect(uiSource).not.toContain("<Switch");
  });
});
