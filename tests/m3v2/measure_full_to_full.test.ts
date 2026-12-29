import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkAssetParts } from "../../apps/api/src/assetCosts.js";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import {
  createDiskStorageBackend,
  type DocumentStorageBackend,
} from "../../apps/api/src/documents/store.js";
import {
  listVehicleEnergyUnitPrices,
  summarizeVehicleEnergyUnitPrices,
} from "../../apps/api/src/energy.js";
import { EXPORTABLE_TABLES, exportAll } from "../../apps/api/src/export.js";
import {
  planRestore,
  RESTORE_SECTIONS,
  restoreArchive,
} from "../../apps/api/src/restore.js";
import { blockers } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring } from "../../apps/api/src/vault.js";
import {
  analyzeVehicleEnergy,
  type Ctx,
  type EnergyFill,
  energyRate,
  unitPrice,
  weightedUnitPrice,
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

async function collectZipBytes(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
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
      password: "TresoriumEnergy!2026",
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
    assetId: "00000000-0000-4000-8000-000000000001",
    quantity: { atoms: 30n, scale: 0 },
    full: true,
    reset: false,
    cost: { minor: 18000n, currency: "PLN" },
    transactionId: crypto.randomUUID(),
    ...overrides,
  };
}

describe("M3v2-28 pure vehicle energy math (full-to-full, EV purchased energy, hybrids, unit price)", () => {
  it("computes full-to-full fuel rate summing intermediate partials: full@1000km, partial 10l, full 30l@1500km -> 8 l/100km", () => {
    const rows: EnergyFill[] = [
      makeFill({
        day: "2026-01-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 45n, scale: 0 }, // opening boundary only; not summed
        full: true,
        cost: { minor: 27000n, currency: "PLN" },
      }),
      makeFill({
        day: "2026-01-10",
        km: 1200n,
        carrier: "fuel",
        quantity: { atoms: 1000n, scale: 2 }, // 10.00 l
        full: false,
        cost: { minor: 6100n, currency: "PLN" },
      }),
      makeFill({
        day: "2026-01-20",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 30000n, scale: 3 }, // 30.000 l
        full: true,
        cost: { minor: 18000n, currency: "PLN" },
      }),
    ];

    const litresPer100 = energyRate(rows, "fuel");
    expect(litresPer100).toEqual({ n: 8n, d: 1n });
  });

  it("computes EV energy purchased per 100 km: 75 kWh over 500 km -> 15 kWh/100km", () => {
    const rows: EnergyFill[] = [
      makeFill({
        day: "2026-02-01",
        km: 2000n,
        carrier: "electric",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
        cost: { minor: 4000n, currency: "PLN" },
      }),
      makeFill({
        day: "2026-02-08",
        km: 2200n,
        carrier: "electric",
        quantity: { atoms: 2500n, scale: 2 }, // 25.00 kWh
        full: false,
        cost: { minor: 3750n, currency: "PLN" },
      }),
      makeFill({
        day: "2026-02-15",
        km: 2500n,
        carrier: "electric",
        quantity: { atoms: 50000n, scale: 3 }, // 50.000 kWh
        full: true,
        cost: { minor: 7500n, currency: "PLN" },
      }),
    ];

    const kwhPer100 = energyRate(rows, "electric");
    expect(kwhPer100).toEqual({ n: 15n, d: 1n });
  });

  it("computes exact unitPrice in minor units per whole unit: 30 l for 18000n -> { n: 600n, d: 1n }", () => {
    const fill = makeFill({
      day: "2026-01-20",
      km: 1500n,
      carrier: "fuel",
      quantity: { atoms: 30n, scale: 0 },
      cost: { minor: 18000n, currency: "PLN" },
    });
    expect(unitPrice(fill)).toEqual({ n: 600n, d: 1n });

    // Identical physical quantity with scale 3 (30.000 l) must yield exact same reduced Ratio
    const scaledFill = makeFill({
      day: "2026-01-20",
      km: 1500n,
      carrier: "fuel",
      quantity: { atoms: 30000n, scale: 3 },
      cost: { minor: 18000n, currency: "PLN" },
    });
    expect(unitPrice(scaledFill)).toEqual({ n: 600n, d: 1n });

    // Non-integer reduced fraction (e.g. 40.50 l for 24705n -> 610n/1n, and 3 l for 1000n -> 1000n/3n)
    const oddFill = makeFill({
      day: "2026-01-21",
      km: 1600n,
      carrier: "fuel",
      quantity: { atoms: 3n, scale: 0 },
      cost: { minor: 1000n, currency: "PLN" },
    });
    expect(unitPrice(oddFill)).toEqual({ n: 1000n, d: 3n });
  });

  it("returns null and flags rejected fragments on odometer decrease or missing closing full", () => {
    const rollbackRows: EnergyFill[] = [
      makeFill({
        day: "2026-03-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-03-05",
        km: 1200n,
        carrier: "fuel",
        quantity: { atoms: 10n, scale: 0 },
        full: false,
      }),
      makeFill({
        day: "2026-03-10",
        km: 1100n, // odometer decreased!
        carrier: "fuel",
        quantity: { atoms: 30n, scale: 0 },
        full: true,
      }),
    ];
    expect(energyRate(rollbackRows, "fuel")).toBeNull();
    const rollbackAnalysis = analyzeVehicleEnergy(rollbackRows, "fuel");
    expect(rollbackAnalysis.ratePer100Km).toBeNull();
    expect(rollbackAnalysis.incompleteData).toBe(true);
    expect(
      rollbackAnalysis.rejectedFragments.some(
        (f) => f.reason === "odometer_decrease",
      ),
    ).toBe(true);

    const openCycleRows: EnergyFill[] = [
      makeFill({
        day: "2026-03-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-03-05",
        km: 1250n,
        carrier: "fuel",
        quantity: { atoms: 20n, scale: 0 },
        full: false,
      }),
    ];
    expect(energyRate(openCycleRows, "fuel")).toBeNull();
    const openAnalysis = analyzeVehicleEnergy(openCycleRows, "fuel");
    expect(openAnalysis.ratePer100Km).toBeNull();
    expect(openAnalysis.incompleteData).toBe(true);
    expect(
      openAnalysis.rejectedFragments.some(
        (f) => f.reason === "missing_closing_full",
      ),
    ).toBe(true);
  });

  it("never bridges cycles across same-carrier OR cross-carrier meter_reset, rejects zero distance, and keeps hybrid carriers strictly separate", () => {
    // 1. Non-reset interleaved hybrid entries keep fuel and electric strictly separate
    const nonResetHybridRows: EnergyFill[] = [
      makeFill({
        day: "2026-04-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 35n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-04-02",
        km: 1000n,
        carrier: "electric",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-04-05",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-04-12",
        km: 1500n,
        carrier: "electric",
        quantity: { atoms: 75n, scale: 0 },
        full: true,
      }),
    ];
    const sepFuel = analyzeVehicleEnergy(nonResetHybridRows, "fuel");
    expect(sepFuel.ratePer100Km).toEqual({ n: 8n, d: 1n });
    expect(sepFuel.cycles).toHaveLength(1);
    const sepElectric = analyzeVehicleEnergy(nonResetHybridRows, "electric");
    expect(sepElectric.ratePer100Km).toEqual({ n: 15n, d: 1n });
    expect(sepElectric.cycles).toHaveLength(1);
    expect(sepElectric.metricKind).toBe("energy_purchased_per_100km");

    // 2. Same-carrier meter_reset breaks open fuel partial and starts a fresh odometer epoch
    const sameCarrierResetRows: EnergyFill[] = [
      makeFill({
        day: "2026-04-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 35n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-04-05",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      // Unclosed partial before meter reset
      makeFill({
        day: "2026-04-08",
        km: 1600n,
        carrier: "fuel",
        quantity: { atoms: 12n, scale: 0 },
        full: false,
      }),
      // Meter replaced at 0 km (starts fresh boundary; must NOT subtract 1500 from 0 or include 12 l)
      makeFill({
        day: "2026-04-10",
        km: 0n,
        carrier: "fuel",
        quantity: { atoms: 38n, scale: 0 },
        full: true,
        reset: true,
      }),
      // Fuel cycle 2 on new meter: 0 -> 300 km (300 km), 24 l -> 8 l/100km
      makeFill({
        day: "2026-04-15",
        km: 300n,
        carrier: "fuel",
        quantity: { atoms: 24n, scale: 0 },
        full: true,
      }),
    ];

    const fuelAnalysis = analyzeVehicleEnergy(sameCarrierResetRows, "fuel");
    expect(fuelAnalysis.ratePer100Km).toEqual({ n: 8n, d: 1n });
    expect(fuelAnalysis.cycles).toHaveLength(2);
    expect(fuelAnalysis.totalDistanceKm).toBe(800n);
    expect(
      fuelAnalysis.rejectedFragments.some((f) => f.reason === "meter_reset"),
    ).toBe(true);

    // 3. I6: Cross-carrier meter_reset (electric reset between two fuel fills) MUST break the fuel cycle!
    const crossCarrierResetRows: EnergyFill[] = [
      makeFill({
        day: "2026-04-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 35n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-04-05",
        km: 0n,
        carrier: "electric",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
        reset: true,
      }),
      makeFill({
        day: "2026-04-08",
        km: 500n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
    ];
    const crossFuel = analyzeVehicleEnergy(crossCarrierResetRows, "fuel");
    expect(crossFuel.ratePer100Km).toBeNull();
    expect(crossFuel.cycles).toHaveLength(0);
    expect(crossFuel.incompleteData).toBe(true);
    expect(
      crossFuel.rejectedFragments.some((f) => f.reason === "meter_reset"),
    ).toBe(true);

    // 4. I7: Rejected un-reset odometer rollback (1000 -> 900 -> 1500) MUST NOT promote 900 to anchor!
    const rollbackThenRise: EnergyFill[] = [
      makeFill({
        day: "2026-05-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-05-05",
        km: 900n,
        carrier: "fuel",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-05-10",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 30n, scale: 0 },
        full: true,
      }),
    ];
    const rollbackAnalysis = analyzeVehicleEnergy(rollbackThenRise, "fuel");
    expect(rollbackAnalysis.ratePer100Km).toBeNull();
    expect(rollbackAnalysis.cycles).toHaveLength(0);
    expect(rollbackAnalysis.incompleteData).toBe(true);
    expect(rollbackAnalysis.rejectedFragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "odometer_decrease",
          startDay: "2026-05-01",
          endDay: "2026-05-05",
          startKm: 1000n,
          endKm: 900n,
        }),
      ]),
    );

    // 5. I7: Odometer decrease diagnostic reports prevEntry -> cur (1200 -> 1100), not anchor -> cur (1000 -> 1100)
    const partialDecrease: EnergyFill[] = [
      makeFill({
        day: "2026-05-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-05-03",
        km: 1200n,
        carrier: "fuel",
        quantity: { atoms: 10n, scale: 0 },
        full: false,
      }),
      makeFill({
        day: "2026-05-05",
        km: 1100n,
        carrier: "fuel",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
      }),
    ];
    const partialDecAnalysis = analyzeVehicleEnergy(partialDecrease, "fuel");
    expect(partialDecAnalysis.ratePer100Km).toBeNull();
    expect(partialDecAnalysis.rejectedFragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "odometer_decrease",
          startDay: "2026-05-03",
          endDay: "2026-05-05",
          startKm: 1200n,
          endKm: 1100n,
        }),
      ]),
    );

    // 6. I7: Terminal meter_reset after a completed cycle MUST still be flagged as incompleteData + meter_reset
    const terminalResetRows: EnergyFill[] = [
      makeFill({
        day: "2026-06-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-06-05",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-06-10",
        km: 0n,
        carrier: "fuel",
        quantity: { atoms: 35n, scale: 0 },
        full: true,
        reset: true,
      }),
    ];
    const termResetAnalysis = analyzeVehicleEnergy(terminalResetRows, "fuel");
    expect(termResetAnalysis.cycles).toHaveLength(1);
    expect(termResetAnalysis.ratePer100Km).toEqual({ n: 8n, d: 1n });
    expect(termResetAnalysis.incompleteData).toBe(true);
    expect(
      termResetAnalysis.rejectedFragments.some((f) => f.reason === "meter_reset"),
    ).toBe(true);

    // 7. I7 Edge Case A: Completed fuel cycle + terminal electric meter_reset MUST mark fuel incompleteData + meter_reset!
    const crossTerminalResetRows: EnergyFill[] = [
      makeFill({
        day: "2026-06-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-06-05",
        km: 1500n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-06-10",
        km: 0n,
        carrier: "electric",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
        reset: true,
      }),
    ];
    const crossTermFuel = analyzeVehicleEnergy(crossTerminalResetRows, "fuel");
    expect(crossTermFuel.cycles).toHaveLength(1);
    expect(crossTermFuel.ratePer100Km).toEqual({ n: 8n, d: 1n });
    expect(crossTermFuel.incompleteData).toBe(true);
    expect(
      crossTermFuel.rejectedFragments.some((f) => f.reason === "meter_reset"),
    ).toBe(true);

    // 8. I7 Edge Case B: Rollback recovery 1000 -> 900 -> 950 emits ONLY ONE odometer_decrease (1000 -> 900),
    //    never a bogus second odometer_decrease (1000 -> 950), while keeping 950 excluded (odometer_unrecovered)!
    const rollbackPartialRecoveryRows: EnergyFill[] = [
      makeFill({
        day: "2026-07-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-07-05",
        km: 900n,
        carrier: "fuel",
        quantity: { atoms: 20n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-07-08",
        km: 950n,
        carrier: "fuel",
        quantity: { atoms: 25n, scale: 0 },
        full: true,
      }),
    ];
    const recoveryAnalysis = analyzeVehicleEnergy(rollbackPartialRecoveryRows, "fuel");
    expect(recoveryAnalysis.cycles).toHaveLength(0);
    expect(recoveryAnalysis.ratePer100Km).toBeNull();
    expect(recoveryAnalysis.incompleteData).toBe(true);
    const decreaseFrags = recoveryAnalysis.rejectedFragments.filter(
      (f) => f.reason === "odometer_decrease",
    );
    expect(decreaseFrags).toHaveLength(1);
    expect(decreaseFrags[0]).toMatchObject({
      reason: "odometer_decrease",
      startDay: "2026-07-01",
      endDay: "2026-07-05",
      startKm: 1000n,
      endKm: 900n,
    });
    const unrecoveredFrags = recoveryAnalysis.rejectedFragments.filter(
      (f) => f.reason === "odometer_unrecovered",
    );
    expect(unrecoveredFrags).toHaveLength(1);
    expect(unrecoveredFrags[0]).toMatchObject({
      reason: "odometer_unrecovered",
      startDay: "2026-07-08",
      endDay: "2026-07-08",
      startKm: 1000n,
      endKm: 950n,
    });

    // Zero distance full-to-full must be rejected
    const zeroDistRows: EnergyFill[] = [
      makeFill({
        day: "2026-05-01",
        km: 5000n,
        carrier: "fuel",
        quantity: { atoms: 40n, scale: 0 },
        full: true,
      }),
      makeFill({
        day: "2026-05-02",
        km: 5000n,
        carrier: "fuel",
        quantity: { atoms: 5n, scale: 0 },
        full: true,
      }),
    ];
    expect(energyRate(zeroDistRows, "fuel")).toBeNull();
    expect(
      analyzeVehicleEnergy(zeroDistRows, "fuel").rejectedFragments.some(
        (f) => f.reason === "non_positive_distance",
      ),
    ).toBe(true);
  });

  it("computes quantity-weighted unit price per carrier and currency without mixing currencies", () => {
    const rows: EnergyFill[] = [
      makeFill({
        day: "2026-01-01",
        km: 1000n,
        carrier: "fuel",
        quantity: { atoms: 20n, scale: 0 },
        cost: { minor: 12000n, currency: "PLN" }, // 600 gr/l
      }),
      makeFill({
        day: "2026-01-10",
        km: 1400n,
        carrier: "fuel",
        quantity: { atoms: 30n, scale: 0 },
        cost: { minor: 21000n, currency: "PLN" }, // 700 gr/l
      }),
      makeFill({
        day: "2026-01-15",
        km: 1800n,
        carrier: "fuel",
        quantity: { atoms: 50n, scale: 0 },
        cost: { minor: 9000n, currency: "EUR" }, // different currency, excluded from PLN
      }),
    ];
    // (12000 + 21000) / (20 + 30) = 33000 / 50 = 660n / 1n
    expect(weightedUnitPrice(rows, "fuel", "PLN")).toEqual({ n: 660n, d: 1n });
    expect(weightedUnitPrice(rows, "fuel", "EUR")).toEqual({ n: 180n, d: 1n });
    expect(weightedUnitPrice(rows, "electric", "PLN")).toBeNull();
  });
});

describe("M3v2-28 vehicle energy API, DB constraints, rollback blockers, export/restore, and locales", () => {
  let db: TestDatabase;
  let freshUrl: string;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let authPool: TestPgPool;
  let auditPool: TestPgPool;
  let tmpStorageDir: string;
  let storage: DocumentStorageBackend;
  let keyring: KekKeyring;
  let app: Awaited<ReturnType<typeof buildServer>>;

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
      path.join(os.tmpdir(), "tresorium-m3v2-28-energy-"),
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

    app = await buildServer({
      logger: false,
      staticDir: false,
      authOptions,
      scopePool: appPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpStorageDir, "buf"),
      rateLimit: false,
      jobs: false,
    });
    await app.ready();
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
    if (tmpStorageDir) {
      await fs.rm(tmpStorageDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("enforces module gating, vehicle-only check, ownership window, asset_cost_parts link, full-to-full API, revision correction, rollback blocker, unit prices for Task 34, and export/restore round-trip", async () => {
    const owner = await signupAndLogin(
      app,
      adminPool,
      "energy-owner@tresorium.test",
      "Energy Owner",
    );

    const headers = (idem?: string) => ({
      origin: ORIGIN,
      cookie: owner.jar.header(),
      "x-csrf-token": owner.csrfToken,
      ...(idem ? { "idempotency-key": idem } : {}),
      "content-type": "application/json",
    });

    // Enable investments_net_worth first, leaving asset_costs disabled to test 403 MODULE_DISABLED
    const mod1Res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: headers("mod-inv-only"),
      payload: {
        enabledModules: ["investments_net_worth"],
      },
    });
    expect(mod1Res.statusCode).toBe(200);

    // Create checking account + vehicle + real_estate property
    const accRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: headers("acc-1"),
      payload: {
        name: "Main Checking",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "1000000",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(accRes.statusCode).toBe(201);
    const accountId = (accRes.json() as { account: { id: string } }).account.id;

    const vehRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: headers("veh-1"),
      payload: {
        visibility: "shared",
        assetKind: "vehicle",
        name: "Plug-in Hybrid",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "12000000",
      },
    });
    expect(vehRes.statusCode).toBe(201);
    const vehicleId = (vehRes.json() as { property: { id: string } }).property.id;

    const houseRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: headers("house-1"),
      payload: {
        visibility: "shared",
        assetKind: "real_estate",
        name: "Apartment",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "50000000",
      },
    });
    expect(houseRes.statusCode).toBe(201);
    const houseId = (houseRes.json() as { property: { id: string } }).property.id;

    // 1. Module gating: GET /api/v1/assets/:id/energy returns 403 MODULE_DISABLED when asset_costs is off
    const disabledGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(disabledGet.statusCode).toBe(403);
    expect((disabledGet.json() as { code: string }).code).toBe("MODULE_DISABLED");

    // Enable asset_costs
    const mod2Res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: headers("mod-enable-asset-costs"),
      payload: {
        enabledModules: ["investments_net_worth", "asset_costs"],
      },
    });
    expect(mod2Res.statusCode).toBe(200);

    // 2. Real estate property rejected (vehicle-only)
    const houseEnergyGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${houseId}/energy`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(houseEnergyGet.statusCode).toBe(422);
    expect((houseEnergyGet.json() as { code: string }).code).toBe("VEHICLE_ONLY");

    // Helper to create a posted expense transaction
    const createExpenseTx = async (
      day: string,
      minor: string,
      payee: string,
      idem: string,
    ): Promise<{ id: string; revision: string }> => {
      const txRes = await app.inject({
        method: "POST",
        url: "/api/v1/transactions",
        headers: headers(idem),
        payload: {
          accountId,
          bookedOn: day,
          amountMinor: `-${minor}`,
          payee,
          title: payee,
        },
      });
      expect(txRes.statusCode).toBe(201);
      const body = txRes.json() as {
        transaction: { id: string; revision: string };
      };
      return { id: body.transaction.id, revision: body.transaction.revision };
    };

    const txFuel1 = await createExpenseTx("2026-01-01", "27000", "Orlen #1", "tx-f1");
    const txFuel2 = await createExpenseTx("2026-01-10", "6100", "Orlen #2", "tx-f2");
    const txFuel3 = await createExpenseTx("2026-01-20", "18000", "Orlen #3", "tx-f3");
    const txEv1 = await createExpenseTx("2026-01-02", "4000", "GreenWay #1", "tx-e1");
    const txEv2 = await createExpenseTx("2026-01-22", "11250", "GreenWay #2", "tx-e2");

    // 3. Reject energy entry BEFORE linking asset_cost_parts -> 409
    const unlinkedRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("energy-unlinked"),
      payload: {
        day: "2026-01-01",
        odometerKm: "1000",
        carrier: "fuel",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27000",
        currency: "PLN",
      },
    });
    expect(unlinkedRes.statusCode).toBe(409);

    // Link all 5 transactions to vehicle via asset_cost_parts
    const linkPart = async (
      tx: { id: string; revision: string },
      minor: string,
      kind: "fuel" | "charging",
      idem: string,
    ) => {
      const res = await app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${tx.id}/asset-parts`,
        headers: headers(idem),
        payload: {
          revision: tx.revision,
          parts: [{ assetId: vehicleId, splitId: null, minor, kind }],
        },
      });
      expect(res.statusCode).toBe(200);
      return (res.json() as { transactionRevision: string }).transactionRevision;
    };

    const txFuel1Rev2 = await linkPart(txFuel1, "27000", "fuel", "link-f1");
    await linkPart(txFuel2, "6100", "fuel", "link-f2");
    await linkPart(txFuel3, "18000", "fuel", "link-f3");
    await linkPart(txEv1, "4000", "charging", "link-e1");
    await linkPart(txEv2, "11250", "charging", "link-e2");

    // 4. Reject ownership window violation (day before acquiredOn = 2026-01-01) -> 422
    const beforeAcqRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("energy-before-acq"),
      payload: {
        day: "2025-12-31",
        odometerKm: "900",
        carrier: "fuel",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27000",
        currency: "PLN",
      },
    });
    expect(beforeAcqRes.statusCode).toBe(422);

    // 5. Reject carrier/kind mismatch (electric against fuel asset_cost_part) -> 409
    const wrongCarrierRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("energy-wrong-carrier"),
      payload: {
        day: "2026-01-01",
        odometerKm: "1000",
        carrier: "electric",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27000",
        currency: "PLN",
      },
    });
    expect(wrongCarrierRes.statusCode).toBe(409);

    // 6. Reject costMinor > allocated minor -> 409
    const overCostRes = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("energy-over-cost"),
      payload: {
        day: "2026-01-01",
        odometerKm: "1000",
        carrier: "fuel",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27001",
        currency: "PLN",
      },
    });
    expect(overCostRes.statusCode).toBe(409);

    // 7. Create the 3 fuel fills (1000 km full, 1200 km partial 10 l, 1500 km full 30 l @ 18000n)
    const f1 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-f1"),
      payload: {
        day: "2026-01-01",
        odometerKm: "1000",
        carrier: "fuel",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27000",
        currency: "PLN",
      },
    });
    expect(f1.statusCode).toBe(201);

    // Duplicate (transactionId, splitId=null, carrier='fuel') rejected with 409
    const f1Dup = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-f1-dup"),
      payload: {
        day: "2026-01-01",
        odometerKm: "1000",
        carrier: "fuel",
        quantityAtoms: "45",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuel1.id,
        splitId: null,
        costMinor: "27000",
        currency: "PLN",
      },
    });
    expect(f1Dup.statusCode).toBe(409);

    const f2 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-f2"),
      payload: {
        day: "2026-01-10",
        odometerKm: "1200",
        carrier: "fuel",
        quantityAtoms: "1000",
        quantityScale: 2, // 10.00 l
        fullFill: false,
        meterReset: false,
        transactionId: txFuel2.id,
        splitId: null,
        costMinor: "6100",
        currency: "PLN",
      },
    });
    expect(f2.statusCode).toBe(201);

    const f3 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-f3"),
      payload: {
        day: "2026-01-20",
        odometerKm: "1550", // intentionally 1550 first so we can test PATCH revision correction to 1500!
        carrier: "fuel",
        quantityAtoms: "30000",
        quantityScale: 3, // 30.000 l
        fullFill: true,
        meterReset: false,
        transactionId: txFuel3.id,
        splitId: null,
        costMinor: "18000",
        currency: "PLN",
      },
    });
    expect(f3.statusCode).toBe(201);
    const f3Entry = (
      f3.json() as { entry: { id: string; revision: string; unitPrice: { n: string; d: string } } }
    ).entry;
    expect(f3Entry.unitPrice).toEqual({ n: "600", d: "1" });

    // Stale revision correction fails with 409 REVISION_CONFLICT
    const stalePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${vehicleId}/energy/${f3Entry.id}`,
      headers: headers("patch-f3-stale"),
      payload: {
        revision: "99",
        odometerKm: "1500",
      },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect((stalePatch.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    // Valid revision correction succeeds and increments revision
    const okPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${vehicleId}/energy/${f3Entry.id}`,
      headers: headers("patch-f3-ok"),
      payload: {
        revision: f3Entry.revision,
        odometerKm: "1500",
      },
    });
    expect(okPatch.statusCode).toBe(200);
    expect(
      (okPatch.json() as { entry: { odometerKm: string; revision: string } }).entry,
    ).toMatchObject({
      odometerKm: "1500",
      revision: "2",
    });

    // 8. Create the 2 EV charging fills on the same hybrid vehicle (75 kWh over 500 km -> 15 kWh/100km)
    const e1 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-e1"),
      payload: {
        day: "2026-01-02",
        odometerKm: "1000",
        carrier: "electric",
        quantityAtoms: "20",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txEv1.id,
        splitId: null,
        costMinor: "4000",
        currency: "PLN",
      },
    });
    expect(e1.statusCode).toBe(201);

    const e2 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-e2"),
      payload: {
        day: "2026-01-22",
        odometerKm: "1500",
        carrier: "electric",
        quantityAtoms: "7500",
        quantityScale: 2, // 75.00 kWh
        fullFill: true,
        meterReset: false,
        transactionId: txEv2.id,
        splitId: null,
        costMinor: "11250",
        currency: "PLN",
      },
    });
    expect(e2.statusCode).toBe(201);

    // 9. GET /api/v1/assets/:id/energy returns separate fuel & EV metrics with exact reduced ratios
    const getRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(getRes.statusCode).toBe(200);
    const energyBody = getRes.json() as {
      assetId: string;
      entries: Array<{ id: string; carrier: string; unitPrice: { n: string; d: string } }>;
      carriers: {
        fuel: {
          metricKind: string;
          ratePer100Km: { n: string; d: string } | null;
          validCycleCount: number;
          incompleteData: boolean;
          rejectedFragments: unknown[];
        };
        electric: {
          metricKind: string;
          ratePer100Km: { n: string; d: string } | null;
          validCycleCount: number;
          incompleteData: boolean;
          rejectedFragments: unknown[];
        };
      };
    };
    expect(energyBody.assetId).toBe(vehicleId);
    expect(energyBody.entries).toHaveLength(5);
    expect(energyBody.carriers.fuel.metricKind).toBe("fuel_consumption_per_100km");
    expect(energyBody.carriers.fuel.ratePer100Km).toEqual({ n: "8", d: "1" });
    expect(energyBody.carriers.fuel.validCycleCount).toBe(1);
    expect(energyBody.carriers.fuel.incompleteData).toBe(false);

    expect(energyBody.carriers.electric.metricKind).toBe(
      "energy_purchased_per_100km",
    );
    expect(energyBody.carriers.electric.ratePer100Km).toEqual({ n: "15", d: "1" });
    expect(energyBody.carriers.electric.validCycleCount).toBe(1);
    expect(energyBody.carriers.electric.incompleteData).toBe(false);

    // 10. Guard: unlinking asset_cost_parts referenced by vehicle_energy fails with 409 LINKED_VEHICLE_ENERGY
    const unlinkBlocked = await app.inject({
      method: "PUT",
      url: `/api/v1/transactions/${txFuel1.id}/asset-parts`,
      headers: headers("unlink-f1-blocked"),
      payload: {
        revision: txFuel1Rev2,
        parts: [],
      },
    });
    expect(unlinkBlocked.statusCode).toBe(409);
    expect((unlinkBlocked.json() as { code: string }).code).toBe(
      "LINKED_VEHICLE_ENERGY",
    );

    // Also direct linkAssetParts rejects shrinking below cost_minor
    await expect(
      withScope(
        owner.ctx,
        (tx) =>
          linkAssetParts(
            tx,
            txFuel1.id,
            [
              {
                assetId: vehicleId,
                transactionId: txFuel1.id,
                splitId: null,
                minor: 26999n,
                kind: "fuel",
              },
            ],
            BigInt(txFuel1Rev2),
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ code: "LINKED_VEHICLE_ENERGY" });

    // 11. Unit price helpers for Task 34 (personal_inflation)
    const unitPriceSummary = await withScope(
      owner.ctx,
      async (tx) => {
        const obs = await listVehicleEnergyUnitPrices(tx, {
          assetId: vehicleId,
          carrier: "fuel",
          period: { from: "2026-01-01", to: "2026-02-01" },
        });
        const summary = await summarizeVehicleEnergyUnitPrices(tx, {
          assetId: vehicleId,
          carrier: "fuel",
          currency: "PLN",
          period: { from: "2026-01-01", to: "2026-02-01" },
        });
        return { obs, summary };
      },
      { pool: appPool },
    );
    expect(unitPriceSummary.obs).toHaveLength(3);
    // Total fuel cost: 27000 + 6100 + 18000 = 51100; total litres: 45 + 10 + 30 = 85
    // 51100 / 85 = 10220 / 17
    expect(unitPriceSummary.summary.weightedUnitPrice).toEqual({
      n: 10220n,
      d: 17n,
    });
    expect(unitPriceSummary.summary.count).toBe(3);

    // 12. Rollback blockers protect vehicle_energy transactions EVEN WHEN asset_costs is disabled
    const modDisableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: headers("mod-disable-asset-costs"),
      payload: {
        enabledModules: ["investments_net_worth"],
      },
    });
    expect(modDisableRes.statusCode).toBe(200);

    const blockerMap = await withScope(
      owner.ctx,
      (tx) => blockers(tx, [txFuel1.id, txEv2.id]),
      { pool: appPool },
    );
    expect(blockerMap.get(txFuel1.id)).toContain("LINKED_VEHICLE_ENERGY");
    expect(blockerMap.get(txEv2.id)).toContain("LINKED_VEHICLE_ENERGY");

    // Re-enable asset_costs before export/restore test
    const modReenableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: headers("mod-reenable-asset-costs"),
      payload: {
        enabledModules: ["investments_net_worth", "asset_costs"],
      },
    });
    expect(modReenableRes.statusCode).toBe(200);

    // 13. Export & Restore round-trip + registry order verification
    const exportNames = EXPORTABLE_TABLES.map((t) => t.tableName);
    expect(exportNames).toContain("vehicle_energy");
    const restoreNames = RESTORE_SECTIONS.map((s) => s.tableName);
    expect(restoreNames).toContain("vehicle_energy");
    expect(restoreNames.indexOf("vehicle_energy")).toBeGreaterThan(
      restoreNames.indexOf("asset_cost_parts"),
    );

    const exportedStream = exportAll(owner.ctx, {
      view: "all",
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring,
      documentStorage: storage,
      documentBufferDir: path.join(tmpStorageDir, "buf"),
    });
    const archiveBytes = await collectZipBytes(exportedStream);

    const targetOwner = await signupAndLogin(
      app,
      adminPool,
      "energy-restore-target@tresorium.test",
      "Energy Restore Target",
    );
    const plan = await planRestore(targetOwner.ctx, archiveBytes, {
      pool: appPool,
      bootstrapDb: bootstrapPool,
      keyring,
      documentStorage: storage,
      includeShared: true,
    });
    expect(plan.counts["vehicle_energy"]).toBe(5);

    await withScope(
      targetOwner.ctx,
      (tx) =>
        restoreArchive(tx, targetOwner.ctx, archiveBytes, plan.digest, {
          pool: appPool,
          bootstrapDb: bootstrapPool,
          keyring,
          documentStorage: storage,
          includeShared: true,
        }),
      { pool: appPool },
    );

    const restoredCountRes = await withScope(
      targetOwner.ctx,
      (tx) =>
        tx.client.query<{ cnt: string }>(
          "SELECT COUNT(*)::text AS cnt FROM public.vehicle_energy",
        ),
      { pool: appPool },
    );
    expect(restoredCountRes.rows[0]?.cnt).toBe("5");

    // 14. I6 HTTP check: cross-carrier electric meter_reset breaks fuel cycle even when ?carrier=fuel filters response
    const txEvReset = await createExpenseTx("2026-02-05", "3000", "GreenWay Reset", "tx-ev-reset");
    await linkPart(txEvReset, "3000", "charging", "link-ev-reset");
    const txFuelAfterReset = await createExpenseTx("2026-02-10", "24000", "Orlen Post-Reset", "tx-fuel-post-reset");
    await linkPart(txFuelAfterReset, "24000", "fuel", "link-fuel-post-reset");

    const evResetPost = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-ev-reset"),
      payload: {
        day: "2026-02-05",
        odometerKm: "0",
        carrier: "electric",
        quantityAtoms: "15",
        quantityScale: 0,
        fullFill: true,
        meterReset: true,
        transactionId: txEvReset.id,
        splitId: null,
        costMinor: "3000",
        currency: "PLN",
      },
    });
    expect(evResetPost.statusCode).toBe(201);
    const evResetEntry = (evResetPost.json() as { entry: { id: string; revision: string } }).entry;

    const fuelAfterResetPost = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: headers("post-fuel-after-reset"),
      payload: {
        day: "2026-02-10",
        odometerKm: "400",
        carrier: "fuel",
        quantityAtoms: "40",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuelAfterReset.id,
        splitId: null,
        costMinor: "24000",
        currency: "PLN",
      },
    });
    expect(fuelAfterResetPost.statusCode).toBe(201);
    const fuelAfterResetEntry = (fuelAfterResetPost.json() as { entry: { id: string; revision: string } }).entry;

    const fuelFilteredRes = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/energy?carrier=fuel`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(fuelFilteredRes.statusCode).toBe(200);
    const fuelFilteredBody = fuelFilteredRes.json() as {
      entries: Array<{ carrier: string }>;
      carriers: {
        fuel: {
          validCycleCount: number;
          incompleteData: boolean;
          rejectedFragments: Array<{ reason: string }>;
        };
      };
    };
    expect(fuelFilteredBody.entries.every((e) => e.carrier === "fuel")).toBe(true);
    // Original cycle (1000->1500) stands; post-reset fill at 400 km does NOT bridge across electric reset!
    expect(fuelFilteredBody.carriers.fuel.validCycleCount).toBe(1);
    expect(fuelFilteredBody.carriers.fuel.incompleteData).toBe(true);
    expect(
      fuelFilteredBody.carriers.fuel.rejectedFragments.some(
        (f) => f.reason === "meter_reset",
      ),
    ).toBe(true);

    // 15. I10: DELETE /assets/:id/energy/:entryId REQUIRES matching optimistic revision (422 missing, 409 stale, 204 exact)
    const delHeaders = (idem: string) => ({
      origin: ORIGIN,
      cookie: owner.jar.header(),
      "x-csrf-token": owner.csrfToken,
      "idempotency-key": idem,
    });
    const delMissingRev = await app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${vehicleId}/energy/${fuelAfterResetEntry.id}`,
      headers: delHeaders("del-energy-no-rev"),
    });
    expect(delMissingRev.statusCode).toBe(422);

    const delStaleRev = await app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${vehicleId}/energy/${fuelAfterResetEntry.id}?revision=999`,
      headers: delHeaders("del-energy-stale-rev"),
    });
    expect(delStaleRev.statusCode).toBe(409);
    expect((delStaleRev.json() as { code: string }).code).toBe("REVISION_CONFLICT");

    const delOkRev = await app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${vehicleId}/energy/${fuelAfterResetEntry.id}?revision=${fuelAfterResetEntry.revision}`,
      headers: delHeaders("del-energy-ok-rev"),
    });
    expect(delOkRev.statusCode).toBe(204);

    // 16. C1: PAT authorization MUST be rejected (403 SESSION_REQUIRED) on ALL /assets/:id/energy routes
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
        name: "WaveC Energy PAT Probe",
        scopes: ["read:accounts", "read:finance", "write:transactions"],
        expiresInDays: 30,
      },
    });
    expect(patRes.statusCode).toBe(201);
    const patToken = (patRes.json() as { token: string }).token;
    const patHeaders = (idem?: string) => ({
      authorization: `Bearer ${patToken}`,
      "x-workspace-id": owner.workspaceId,
      ...(idem ? { "idempotency-key": idem } : {}),
      "content-type": "application/json",
    });

    const patEnergyGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: {
        authorization: `Bearer ${patToken}`,
        "x-workspace-id": owner.workspaceId,
      },
    });
    expect(patEnergyGet.statusCode).toBe(403);
    expect((patEnergyGet.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    const patEnergyPost = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${vehicleId}/energy`,
      headers: patHeaders("pat-energy-post"),
      payload: {
        day: "2026-02-12",
        odometerKm: "500",
        carrier: "fuel",
        quantityAtoms: "40",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txFuelAfterReset.id,
        splitId: null,
        costMinor: "24000",
        currency: "PLN",
      },
    });
    expect(patEnergyPost.statusCode).toBe(403);
    expect((patEnergyPost.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    const patEnergyPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/assets/${vehicleId}/energy/${evResetEntry.id}`,
      headers: patHeaders("pat-energy-patch"),
      payload: { revision: evResetEntry.revision, odometerKm: "5" },
    });
    expect(patEnergyPatch.statusCode).toBe(403);
    expect((patEnergyPatch.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    const patEnergyDel = await app.inject({
      method: "DELETE",
      url: `/api/v1/assets/${vehicleId}/energy/${evResetEntry.id}?revision=${evResetEntry.revision}`,
      headers: {
        authorization: `Bearer ${patToken}`,
        "x-workspace-id": owner.workspaceId,
        "idempotency-key": "pat-energy-del",
      },
    });
    expect(patEnergyDel.statusCode).toBe(403);
    expect((patEnergyDel.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    // 17. N2: 78-digit numeric(78,0) closing quantity (10^77 atoms at scale 0, 1 km apart)
    //     MUST succeed across POST /assets/:id/energy, GET /assets/:id/energy, AND GET /assets/:id/tco
    //     with exact 10^79 / 1 ratePer100Km (80 digits, never failing PositiveRatioDtoSchema)!
    const bigVehRes = await app.inject({
      method: "POST",
      url: "/api/v1/assets/properties",
      headers: headers("n2-big-veh"),
      payload: {
        assetKind: "vehicle",
        name: "N2 78-Digit Precision Car",
        currency: "PLN",
        acquiredOn: "2026-01-01",
        acquisitionCostMinor: "1000000",
        visibility: "shared",
      },
    });
    expect(bigVehRes.statusCode, bigVehRes.body).toBe(201);
    const bigVehId = (bigVehRes.json() as { property: { id: string } }).property.id;

    const txBig1 = await createExpenseTx("2026-04-01", "10000", "Big Fuel #1", "tx-big-1");
    const txBig2 = await createExpenseTx("2026-04-02", "10000", "Big Fuel #2", "tx-big-2");
    for (const [txItem, key] of [
      [txBig1, "link-big-1"],
      [txBig2, "link-big-2"],
    ] as const) {
      const linkRes = await app.inject({
        method: "PUT",
        url: `/api/v1/transactions/${txItem.id}/asset-parts`,
        headers: headers(key),
        payload: {
          revision: txItem.revision,
          parts: [
            {
              assetId: bigVehId,
              splitId: null,
              minor: "10000",
              kind: "fuel",
            },
          ],
        },
      });
      expect(linkRes.statusCode, linkRes.body).toBe(200);
    }

    const atoms10Pow77 = `1${"0".repeat(77)}`;
    const expectedRate10Pow79 = `1${"0".repeat(79)}`;

    const bigPost1 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${bigVehId}/energy`,
      headers: headers("post-big-1"),
      payload: {
        day: "2026-04-01",
        odometerKm: "1000",
        carrier: "fuel",
        quantityAtoms: "10",
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txBig1.id,
        splitId: null,
        costMinor: "10000",
        currency: "PLN",
      },
    });
    expect(bigPost1.statusCode, bigPost1.body).toBe(201);

    const bigPost2 = await app.inject({
      method: "POST",
      url: `/api/v1/assets/${bigVehId}/energy`,
      headers: headers("post-big-2"),
      payload: {
        day: "2026-04-02",
        odometerKm: "1001",
        carrier: "fuel",
        quantityAtoms: atoms10Pow77,
        quantityScale: 0,
        fullFill: true,
        meterReset: false,
        transactionId: txBig2.id,
        splitId: null,
        costMinor: "10000",
        currency: "PLN",
      },
    });
    expect(bigPost2.statusCode, bigPost2.body).toBe(201);

    const bigEnergyGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${bigVehId}/energy`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(bigEnergyGet.statusCode, bigEnergyGet.body).toBe(200);
    const bigEnergyBody = bigEnergyGet.json() as {
      carriers: {
        fuel: {
          ratePer100Km: { n: string; d: string } | null;
          cycles: Array<{ ratePer100Km: { n: string; d: string } }>;
        };
      };
    };
    expect(bigEnergyBody.carriers.fuel.ratePer100Km).toEqual({
      n: expectedRate10Pow79,
      d: "1",
    });
    expect(bigEnergyBody.carriers.fuel.cycles[0]!.ratePer100Km).toEqual({
      n: expectedRate10Pow79,
      d: "1",
    });

    const bigTcoGet = await app.inject({
      method: "GET",
      url: `/api/v1/assets/${bigVehId}/tco?from=2026-01-01&to=2027-01-01`,
      headers: { origin: ORIGIN, cookie: owner.jar.header() },
    });
    expect(bigTcoGet.statusCode, bigTcoGet.body).toBe(200);
    const bigTcoBody = bigTcoGet.json() as {
      energy: {
        fuel: { ratePer100Km: { n: string; d: string } | null };
      };
    };
    expect(bigTcoBody.energy.fuel.ratePer100Km).toEqual({
      n: expectedRate10Pow79,
      d: "1",
    });

    // 18. EN/PL locale parity check for M3v2 namespaces (including assetCosts)
    await assertM3v2Namespaces();
  }, 60_000);
});
