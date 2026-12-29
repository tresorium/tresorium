import {
  type CreateVehicleEnergyBodyDto,
  CreateVehicleEnergyBodySchema,
  type DeleteVehicleEnergyQueryDto,
  DeleteVehicleEnergyQuerySchema,
  type GetVehicleEnergyQueryDto,
  GetVehicleEnergyQuerySchema,
  NoContentResponseSchema,
  type PropertyIdParamsDto,
  PropertyIdParamsSchema,
  type UpdateVehicleEnergyBodyDto,
  UpdateVehicleEnergyBodySchema,
  type VehicleEnergyCarrierSummaryDto,
  type VehicleEnergyEntryDto,
  type VehicleEnergyEntryIdParamsDto,
  VehicleEnergyEntryIdParamsSchema,
  type VehicleEnergyEntryResponseDto,
  VehicleEnergyEntryResponseSchema,
  type VehicleEnergyResponseDto,
  VehicleEnergyResponseSchema,
  type VehicleEnergyUnitPriceSummaryDto,
} from "@tresorium/contracts";
import {
  analyzeVehicleEnergy,
  assertIsoDay,
  assertPgBigInt,
  carrierToAssetCostKind,
  ConflictError,
  type Day,
  type EnergyCarrier,
  type EnergyFill,
  gcdBigInt,
  type Id,
  isEnergyCarrier,
  isUuid,
  MAX_ENERGY_QUANTITY_SCALE,
  NotFoundError,
  normalizeCurrency,
  type Period,
  type PropertyAssetKind,
  type Qty,
  type Ratio,
  roundRatio,
  type Scope,
  type SupportedCurrency,
  unitPrice,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  assertAssetCostsEnabled,
  assertWriterRole,
} from "./assetCosts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { registerV1Route } from "./routes.js";

const VEHICLE_ENERGY_CREATE_AUDIT_ACTION = "asset.energy.create";
const VEHICLE_ENERGY_UPDATE_AUDIT_ACTION = "asset.energy.update";
const VEHICLE_ENERGY_DELETE_AUDIT_ACTION = "asset.energy.delete";

export interface RegisterVehicleEnergyRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface VehicleEnergyAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

interface VehicleEnergyDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_id: string;
  readonly day: string;
  readonly odometer_km: string;
  readonly carrier: EnergyCarrier;
  readonly quantity_atoms: string;
  readonly quantity_scale: number;
  readonly full_fill: boolean;
  readonly meter_reset: boolean;
  readonly transaction_id: string;
  readonly split_id: string | null;
  readonly cost_minor: string;
  readonly currency: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface VehiclePropertyDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_kind: PropertyAssetKind;
  readonly name: string;
  readonly currency: string;
  readonly acquired_on: string;
  readonly disposed_on: string | null;
}

/**
 * Exact unit-price observation exported for Task 34 (`personal_inflation`) and
 * downstream analytics. Uses pure `bigint` / `Ratio` / `Qty` with zero floats.
 */
export interface VehicleEnergyUnitPriceObservation {
  readonly id: Id;
  readonly assetId: Id;
  readonly day: Day;
  readonly carrier: EnergyCarrier;
  readonly quantity: Qty;
  readonly costMinor: bigint;
  readonly currency: string;
  readonly unitPrice: Ratio;
  readonly transactionId: Id;
  readonly splitId: Id | null;
}

export interface VehicleEnergyUnitPriceSummary {
  readonly carrier: EnergyCarrier;
  readonly currency: string;
  readonly weightedUnitPrice: Ratio | null;
  readonly totalCostMinor: bigint;
  readonly totalQuantity: Qty | null;
  readonly count: number;
  readonly observations: readonly VehicleEnergyUnitPriceObservation[];
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function scheduleEnergyAudit(
  tx: Tx,
  options: VehicleEnergyAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options.auditIp),
          userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must not break committed mutations
    }
  });
}

const MAX_NUMERIC_78_EXCLUSIVE = 10n ** 78n;

function assertPositiveQuantityAtoms(value: bigint, context: string): bigint {
  if (value <= 0n || value >= MAX_NUMERIC_78_EXCLUSIVE) {
    throw new ValidationError(
      `${context} must be a positive integer within numeric(78, 0) bounds`,
      { code: "INVALID_QUANTITY" },
    );
  }
  return value;
}

function rowToEnergyFill(row: VehicleEnergyDbRow): EnergyFill {
  return {
    id: row.id,
    assetId: row.asset_id,
    day: assertIsoDay(String(row.day).slice(0, 10)),
    km: assertPgBigInt(BigInt(row.odometer_km), "vehicle_energy.odometer_km"),
    carrier: row.carrier,
    quantity: {
      atoms: assertPositiveQuantityAtoms(
        BigInt(row.quantity_atoms),
        "vehicle_energy.quantity_atoms",
      ),
      scale: Number(row.quantity_scale),
    },
    full: Boolean(row.full_fill),
    reset: Boolean(row.meter_reset),
    cost: {
      minor: assertPgBigInt(BigInt(row.cost_minor), "vehicle_energy.cost_minor"),
      currency: normalizeCurrency(row.currency),
    },
    transactionId: row.transaction_id,
    splitId: row.split_id,
    revision: BigInt(row.revision).toString(10),
  };
}

function mapEnergyRowToDto(row: VehicleEnergyDbRow): VehicleEnergyEntryDto {
  const fill = rowToEnergyFill(row);
  const price = unitPrice(fill);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    assetId: row.asset_id,
    day: fill.day,
    odometerKm: fill.km.toString(10),
    carrier: fill.carrier,
    quantity: {
      atoms: fill.quantity.atoms.toString(10),
      scale: fill.quantity.scale,
    },
    fullFill: fill.full,
    meterReset: fill.reset,
    transactionId: fill.transactionId,
    splitId: row.split_id,
    cost: {
      minor: fill.cost.minor.toString(10),
      currency: normalizeCurrency(fill.cost.currency),
    },
    unitPrice: {
      n: price.n.toString(10),
      d: price.d.toString(10),
    },
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function sumQuantitiesExact(quantities: readonly Qty[]): Qty {
  let maxScale = 0;
  for (const q of quantities) {
    if (q.scale > maxScale) maxScale = q.scale;
  }
  let atoms = 0n;
  for (const q of quantities) {
    atoms += q.atoms * 10n ** BigInt(maxScale - q.scale);
  }
  return { atoms, scale: maxScale };
}

function computeUnitPricesByCurrency(
  fills: readonly EnergyFill[],
  carrier: EnergyCarrier,
  preferredCurrency: string,
): VehicleEnergyUnitPriceSummaryDto[] {
  const byCurrency = new Map<
    string,
    { totalCostMinor: bigint; quantities: Qty[]; count: number }
  >();

  for (const fill of fills) {
    if (fill.carrier !== carrier) continue;
    const cur = normalizeCurrency(fill.cost.currency);
    const existing = byCurrency.get(cur);
    if (existing) {
      existing.totalCostMinor += fill.cost.minor;
      existing.quantities.push(fill.quantity);
      existing.count += 1;
    } else {
      byCurrency.set(cur, {
        totalCostMinor: fill.cost.minor,
        quantities: [fill.quantity],
        count: 1,
      });
    }
  }

  const normalizedPref = normalizeCurrency(preferredCurrency);
  return [...byCurrency.entries()]
    .map(([currency, agg]) => {
      const totalQty = sumQuantitiesExact(agg.quantities);
      const rawN = agg.totalCostMinor * 10n ** BigInt(totalQty.scale);
      const rawD = totalQty.atoms;
      const g = gcdBigInt(rawN, rawD);
      return {
        currency: normalizeCurrency(currency),
        weightedUnitPrice: {
          n: (rawN / g).toString(10),
          d: (rawD / g).toString(10),
        },
        totalCostMinor: agg.totalCostMinor.toString(10),
        totalQuantity: {
          atoms: totalQty.atoms.toString(10),
          scale: totalQty.scale,
        },
        count: agg.count,
      };
    })
    .sort((a, b) => {
      if (a.currency === normalizedPref && b.currency !== normalizedPref) return -1;
      if (b.currency === normalizedPref && a.currency !== normalizedPref) return 1;
      return a.currency.localeCompare(b.currency);
    });
}

function buildCarrierSummaryDto(
  fills: readonly EnergyFill[],
  carrier: EnergyCarrier,
  preferredCurrency: string,
): VehicleEnergyCarrierSummaryDto {
  const analysis = analyzeVehicleEnergy(fills, carrier);
  return {
    carrier: analysis.carrier,
    metricKind: analysis.metricKind,
    ratePer100Km: analysis.ratePer100Km
      ? {
          n: analysis.ratePer100Km.n.toString(10),
          d: analysis.ratePer100Km.d.toString(10),
        }
      : null,
    validCycleCount: analysis.validCycleCount,
    totalDistanceKm: analysis.totalDistanceKm.toString(10),
    totalQuantity: analysis.totalQuantity
      ? {
          atoms: analysis.totalQuantity.atoms.toString(10),
          scale: analysis.totalQuantity.scale,
        }
      : null,
    cycles: analysis.cycles.map((c) => ({
      startDay: c.startDay,
      endDay: c.endDay,
      startKm: c.startKm.toString(10),
      endKm: c.endKm.toString(10),
      distanceKm: c.distanceKm.toString(10),
      quantity: {
        atoms: c.quantity.atoms.toString(10),
        scale: c.quantity.scale,
      },
      ratePer100Km: {
        n: c.ratePer100Km.n.toString(10),
        d: c.ratePer100Km.d.toString(10),
      },
      entryIds: [...c.entryIds],
    })),
    rejectedFragments: analysis.rejectedFragments.map((f) => ({
      reason: f.reason,
      startDay: f.startDay,
      endDay: f.endDay,
      startKm: f.startKm.toString(10),
      endKm: f.endKm.toString(10),
      entryIds: [...f.entryIds],
    })),
    incompleteData: analysis.incompleteData,
    entryCount: analysis.entryCount,
    unitPricesByCurrency: computeUnitPricesByCurrency(
      fills,
      carrier,
      preferredCurrency,
    ),
  };
}

async function loadVehicleProperty(
  tx: Tx,
  assetId: Id,
  forShare: boolean,
): Promise<VehiclePropertyDbRow> {
  if (!isUuid(assetId)) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const propRes = await tx.client.query<VehiclePropertyDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_kind,
       name,
       currency,
       to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on,
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1
     ${forShare ? "FOR SHARE" : ""}`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Asset not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (prop.asset_kind !== "vehicle") {
    throw new ValidationError(
      "Vehicle energy log entries are only allowed for vehicle assets",
      {
        code: "VEHICLE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }
  return prop;
}

function assertDayInOwnershipWindow(
  day: Day,
  acquiredOn: Day,
  disposedOn: Day | null,
): void {
  if (day < acquiredOn || (disposedOn !== null && day > disposedOn)) {
    throw new ValidationError(
      `Energy entry day "${day}" falls outside vehicle ownership window [${acquiredOn}, ${disposedOn ?? "open"}]`,
      {
        code: "OUTSIDE_OWNERSHIP_WINDOW",
        details: { day, acquiredOn, disposedOn },
      },
    );
  }
}

async function verifyLinkedTransactionAndCostPart(
  tx: Tx,
  params: {
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly assetId: Id;
    readonly transactionId: Id;
    readonly splitId: Id | null;
    readonly carrier: EnergyCarrier;
    readonly costMinor: bigint;
    readonly currency: string;
  },
): Promise<void> {
  const txRes = await tx.client.query<{
    id: string;
    currency: string;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
  }>(
    `SELECT id, currency, status, voided_at, posting_kind
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR SHARE`,
    [params.workspaceId, params.scopeId, params.transactionId],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Linked transaction not found in asset scope", {
      code: "NOT_FOUND",
    });
  }
  if (txRow.posting_kind !== "ordinary") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be linked in vehicle energy log",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }
  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ConflictError(
      "Cannot link vehicle energy entry to a voided transaction",
      { code: "TRANSACTION_VOIDED" },
    );
  }

  const normalizedTxCurrency = normalizeCurrency(txRow.currency);
  const normalizedEntryCurrency = normalizeCurrency(params.currency);
  if (normalizedEntryCurrency !== normalizedTxCurrency) {
    throw new ValidationError(
      `Energy entry currency "${normalizedEntryCurrency}" must match linked transaction currency "${normalizedTxCurrency}"`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          entryCurrency: normalizedEntryCurrency,
          transactionCurrency: normalizedTxCurrency,
        },
      },
    );
  }

  if (params.splitId !== null) {
    const splitRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.splits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND id = $4::uuid
       FOR SHARE`,
      [params.workspaceId, params.scopeId, params.transactionId, params.splitId],
    );
    if (splitRes.rows.length === 0) {
      throw new NotFoundError("Split not found on linked transaction", {
        code: "NOT_FOUND",
      });
    }
  }

  const expectedKind = carrierToAssetCostKind(params.carrier);
  const partRes = await tx.client.query<{
    part_count: string;
    allocated_minor: string;
  }>(
    `SELECT
       COUNT(*)::text AS part_count,
       COALESCE(SUM(minor), 0)::text AS allocated_minor
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND transaction_id = $4::uuid
       AND split_id IS NOT DISTINCT FROM $5::uuid
       AND kind = $6::text`,
    [
      params.workspaceId,
      params.scopeId,
      params.assetId,
      params.transactionId,
      params.splitId,
      expectedKind,
    ],
  );
  const partCount = Number(partRes.rows[0]?.part_count ?? "0");
  const allocatedMinor = BigInt(partRes.rows[0]?.allocated_minor ?? "0");

  if (partCount === 0) {
    throw new ConflictError(
      `Transaction must first be allocated to this vehicle with kind "${expectedKind}" in asset cost allocations`,
      {
        code: "ASSET_COST_PART_REQUIRED",
        details: {
          assetId: params.assetId,
          transactionId: params.transactionId,
          splitId: params.splitId,
          expectedKind,
        },
      },
    );
  }

  if (params.costMinor > allocatedMinor) {
    throw new ConflictError(
      `Energy cost (${params.costMinor.toString(10)}) exceeds allocated asset cost part (${allocatedMinor.toString(10)})`,
      {
        code: "ENERGY_COST_EXCEEDS_ALLOCATION",
        details: {
          costMinor: params.costMinor.toString(10),
          allocatedMinor: allocatedMinor.toString(10),
        },
      },
    );
  }
}

export async function getVehicleEnergy(
  tx: Tx,
  assetId: Id,
  query: GetVehicleEnergyQueryDto = {},
): Promise<VehicleEnergyResponseDto> {
  const from = query.from ? assertIsoDay(query.from) : null;
  const to = query.to ? assertIsoDay(query.to) : null;
  if (from && to && from >= to) {
    throw new ValidationError("Half-open period requires from strictly before to", {
      code: "INVALID_DATE_RANGE",
    });
  }
  const carrierFilter = query.carrier ?? null;
  if (carrierFilter !== null && !isEnergyCarrier(carrierFilter)) {
    throw new ValidationError("Invalid energy carrier", {
      code: "INVALID_CARRIER",
    });
  }

  const prop = await loadVehicleProperty(tx, assetId, false);
  const propCurrency = normalizeCurrency(prop.currency);

  // Always load ALL carriers in the window so vehicle-wide cross-carrier
  // meter_reset epochs are respected even when filtering `entries` by carrier.
  const rowsRes = await tx.client.query<VehicleEnergyDbRow>(
    `SELECT
       ve.id,
       ve.workspace_id,
       ve.scope_id,
       ve.owner_user_id,
       ve.visibility,
       ve.asset_id,
       to_char(ve.day, 'YYYY-MM-DD') AS day,
       ve.odometer_km::text AS odometer_km,
       ve.carrier,
       ve.quantity_atoms::text AS quantity_atoms,
       ve.quantity_scale,
       ve.full_fill,
       ve.meter_reset,
       ve.transaction_id,
       ve.split_id,
       ve.cost_minor::text AS cost_minor,
       ve.currency,
       ve.created_at,
       ve.updated_at,
       ve.revision::text AS revision
     FROM public.vehicle_energy AS ve
     JOIN public.transactions AS t
       ON t.workspace_id = ve.workspace_id
      AND t.scope_id = ve.scope_id
      AND t.id = ve.transaction_id
     WHERE ve.workspace_id = $1::uuid
       AND ve.scope_id = $2::uuid
       AND ve.asset_id = $3::uuid
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND ($4::date IS NULL OR ve.day >= $4::date)
       AND ($5::date IS NULL OR ve.day < $5::date)
     ORDER BY ve.day ASC, ve.created_at ASC, ve.id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id, from, to],
  );

  const allFills = rowsRes.rows.map(rowToEnergyFill);
  const filteredRows =
    carrierFilter !== null
      ? rowsRes.rows.filter((r) => r.carrier === carrierFilter)
      : rowsRes.rows;
  const entries = filteredRows.map(mapEnergyRowToDto);

  return {
    assetId: prop.id,
    assetName: prop.name,
    currency: propCurrency,
    acquiredOn: assertIsoDay(prop.acquired_on),
    disposedOn: prop.disposed_on ? assertIsoDay(prop.disposed_on) : null,
    period: { from, to },
    entries,
    carriers: {
      fuel: buildCarrierSummaryDto(allFills, "fuel", propCurrency),
      electric: buildCarrierSummaryDto(allFills, "electric", propCurrency),
    },
  };
}

export async function createVehicleEnergy(
  tx: Tx,
  assetId: Id,
  input: CreateVehicleEnergyBodyDto,
): Promise<{ readonly entry: VehicleEnergyEntryDto; readonly scope: Scope }> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  const day = assertIsoDay(input.day);
  const odometerKm = assertPgBigInt(BigInt(input.odometerKm), "odometerKm");
  if (odometerKm < 0n) {
    throw new ValidationError("odometerKm must be non-negative", {
      code: "INVALID_ODOMETER",
    });
  }
  const quantityAtoms = assertPositiveQuantityAtoms(
    BigInt(input.quantityAtoms),
    "quantityAtoms",
  );
  if (
    !Number.isInteger(input.quantityScale) ||
    input.quantityScale < 0 ||
    input.quantityScale > MAX_ENERGY_QUANTITY_SCALE
  ) {
    throw new ValidationError("Invalid quantityScale", {
      code: "INVALID_QUANTITY",
    });
  }
  const costMinor = assertPgBigInt(BigInt(input.costMinor), "costMinor");
  if (costMinor <= 0n) {
    throw new ValidationError("costMinor must be strictly positive", {
      code: "INVALID_COST",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const splitId = input.splitId ?? null;

  // Canonical lock order: verify transaction FOR SHARE -> property FOR SHARE
  // We read property first without lock to resolve scope, then lock tx -> property
  const propMeta = await loadVehicleProperty(tx, assetId, false);
  const acquiredOn = assertIsoDay(propMeta.acquired_on);
  const disposedOn = propMeta.disposed_on
    ? assertIsoDay(propMeta.disposed_on)
    : null;
  assertDayInOwnershipWindow(day, acquiredOn, disposedOn);

  await verifyLinkedTransactionAndCostPart(tx, {
    workspaceId: propMeta.workspace_id,
    scopeId: propMeta.scope_id,
    assetId: propMeta.id,
    transactionId: input.transactionId,
    splitId,
    carrier: input.carrier,
    costMinor,
    currency,
  });

  // Re-lock property FOR SHARE after transaction lock
  const prop = await loadVehicleProperty(tx, assetId, true);
  assertDayInOwnershipWindow(
    day,
    assertIsoDay(prop.acquired_on),
    prop.disposed_on ? assertIsoDay(prop.disposed_on) : null,
  );

  // Check source + carrier uniqueness explicitly for deterministic 409 error code
  const dupRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.vehicle_energy
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
       AND split_id IS NOT DISTINCT FROM $4::uuid
       AND carrier = $5::text
     LIMIT 1`,
    [prop.workspace_id, prop.scope_id, input.transactionId, splitId, input.carrier],
  );
  if (dupRes.rows.length > 0) {
    throw new ConflictError(
      "An energy log entry already exists for this transaction/split and carrier",
      {
        code: "DUPLICATE_VEHICLE_ENERGY_ENTRY",
        details: {
          transactionId: input.transactionId,
          splitId,
          carrier: input.carrier,
        },
      },
    );
  }

  const insRes = await tx.client.query<VehicleEnergyDbRow>(
    `INSERT INTO public.vehicle_energy (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       day,
       odometer_km,
       carrier,
       quantity_atoms,
       quantity_scale,
       full_fill,
       meter_reset,
       transaction_id,
       split_id,
       cost_minor,
       currency
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::date,
       $7::bigint,
       $8::text,
       $9::numeric(78, 0),
       $10::integer,
       $11::boolean,
       $12::boolean,
       $13::uuid,
       $14::uuid,
       $15::bigint,
       $16::text
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       to_char(day, 'YYYY-MM-DD') AS day,
       odometer_km::text AS odometer_km,
       carrier,
       quantity_atoms::text AS quantity_atoms,
       quantity_scale,
       full_fill,
       meter_reset,
       transaction_id,
       split_id,
       cost_minor::text AS cost_minor,
       currency,
       created_at,
       updated_at,
       revision::text AS revision`,
    [
      prop.workspace_id,
      prop.scope_id,
      prop.owner_user_id,
      prop.visibility,
      prop.id,
      day,
      odometerKm.toString(10),
      input.carrier,
      quantityAtoms.toString(10),
      input.quantityScale,
      input.fullFill,
      input.meterReset ?? false,
      input.transactionId,
      splitId,
      costMinor.toString(10),
      currency,
    ],
  );

  const row = insRes.rows[0]!;
  return {
    entry: mapEnergyRowToDto(row),
    scope: {
      workspace_id: row.workspace_id,
      scope_id: row.scope_id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    },
  };
}

export async function updateVehicleEnergy(
  tx: Tx,
  assetId: Id,
  entryId: Id,
  input: UpdateVehicleEnergyBodyDto,
): Promise<{ readonly entry: VehicleEnergyEntryDto; readonly scope: Scope }> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  if (!isUuid(assetId) || !isUuid(entryId)) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  // Read lightweight metadata first so we can acquire the canonical root lock on
  // `public.transactions` BEFORE locking `public.vehicle_energy` FOR UPDATE
  // (preventing AB/BA deadlocks with concurrent `linkAssetParts`).
  const metaRes = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
    transaction_id: string;
  }>(
    `SELECT workspace_id, scope_id, transaction_id
     FROM public.vehicle_energy
     WHERE id = $1::uuid
       AND asset_id = $2::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [entryId, assetId],
  );
  const meta = metaRes.rows[0];
  if (!meta) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  await tx.client.query(
    `SELECT 1
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR SHARE`,
    [meta.workspace_id, meta.scope_id, meta.transaction_id],
  );

  const existingRes = await tx.client.query<VehicleEnergyDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       to_char(day, 'YYYY-MM-DD') AS day,
       odometer_km::text AS odometer_km,
       carrier,
       quantity_atoms::text AS quantity_atoms,
       quantity_scale,
       full_fill,
       meter_reset,
       transaction_id,
       split_id,
       cost_minor::text AS cost_minor,
       currency,
       created_at,
       updated_at,
       revision::text AS revision
     FROM public.vehicle_energy
     WHERE id = $1::uuid
       AND asset_id = $2::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     FOR UPDATE`,
    [entryId, assetId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  const expectedRevision = assertPgBigInt(BigInt(input.revision), "revision");
  if (BigInt(existing.revision) !== expectedRevision) {
    throw new ConflictError(
      "Vehicle energy entry revision mismatch; reload and retry",
      {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: expectedRevision.toString(10),
          currentRevision: existing.revision,
        },
      },
    );
  }

  const nextDay =
    input.day !== undefined
      ? assertIsoDay(input.day)
      : assertIsoDay(existing.day);
  const nextOdometerKm =
    input.odometerKm !== undefined
      ? assertPgBigInt(BigInt(input.odometerKm), "odometerKm")
      : assertPgBigInt(BigInt(existing.odometer_km), "odometerKm");
  if (nextOdometerKm < 0n) {
    throw new ValidationError("odometerKm must be non-negative", {
      code: "INVALID_ODOMETER",
    });
  }
  const nextCarrier = input.carrier ?? existing.carrier;
  const nextQuantityAtoms =
    input.quantityAtoms !== undefined
      ? assertPositiveQuantityAtoms(BigInt(input.quantityAtoms), "quantityAtoms")
      : assertPositiveQuantityAtoms(
          BigInt(existing.quantity_atoms),
          "quantityAtoms",
        );
  const nextQuantityScale =
    input.quantityScale !== undefined
      ? input.quantityScale
      : Number(existing.quantity_scale);
  if (
    !Number.isInteger(nextQuantityScale) ||
    nextQuantityScale < 0 ||
    nextQuantityScale > MAX_ENERGY_QUANTITY_SCALE
  ) {
    throw new ValidationError("Invalid quantityScale", {
      code: "INVALID_QUANTITY",
    });
  }
  const nextFullFill =
    input.fullFill !== undefined ? input.fullFill : Boolean(existing.full_fill);
  const nextMeterReset =
    input.meterReset !== undefined
      ? input.meterReset
      : Boolean(existing.meter_reset);
  const nextSplitId =
    input.splitId !== undefined ? input.splitId : existing.split_id;
  const nextCostMinor =
    input.costMinor !== undefined
      ? assertPgBigInt(BigInt(input.costMinor), "costMinor")
      : assertPgBigInt(BigInt(existing.cost_minor), "costMinor");
  if (nextCostMinor <= 0n) {
    throw new ValidationError("costMinor must be strictly positive", {
      code: "INVALID_COST",
    });
  }
  const nextCurrency = normalizeCurrency(input.currency ?? existing.currency);

  await verifyLinkedTransactionAndCostPart(tx, {
    workspaceId: existing.workspace_id,
    scopeId: existing.scope_id,
    assetId: existing.asset_id,
    transactionId: existing.transaction_id,
    splitId: nextSplitId,
    carrier: nextCarrier,
    costMinor: nextCostMinor,
    currency: nextCurrency,
  });

  const prop = await loadVehicleProperty(tx, existing.asset_id, true);
  assertDayInOwnershipWindow(
    nextDay,
    assertIsoDay(prop.acquired_on),
    prop.disposed_on ? assertIsoDay(prop.disposed_on) : null,
  );

  // Check source + carrier uniqueness excluding self
  const dupRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.vehicle_energy
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
       AND split_id IS NOT DISTINCT FROM $4::uuid
       AND carrier = $5::text
       AND id <> $6::uuid
     LIMIT 1`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.transaction_id,
      nextSplitId,
      nextCarrier,
      existing.id,
    ],
  );
  if (dupRes.rows.length > 0) {
    throw new ConflictError(
      "An energy log entry already exists for this transaction/split and carrier",
      {
        code: "DUPLICATE_VEHICLE_ENERGY_ENTRY",
        details: {
          transactionId: existing.transaction_id,
          splitId: nextSplitId,
          carrier: nextCarrier,
        },
      },
    );
  }

  const updRes = await tx.client.query<VehicleEnergyDbRow>(
    `UPDATE public.vehicle_energy
     SET day = $4::date,
         odometer_km = $5::bigint,
         carrier = $6::text,
         quantity_atoms = $7::numeric(78, 0),
         quantity_scale = $8::integer,
         full_fill = $9::boolean,
         meter_reset = $10::boolean,
         split_id = $11::uuid,
         cost_minor = $12::bigint,
         currency = $13::text,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       asset_id,
       to_char(day, 'YYYY-MM-DD') AS day,
       odometer_km::text AS odometer_km,
       carrier,
       quantity_atoms::text AS quantity_atoms,
       quantity_scale,
       full_fill,
       meter_reset,
       transaction_id,
       split_id,
       cost_minor::text AS cost_minor,
       currency,
       created_at,
       updated_at,
       revision::text AS revision`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.id,
      nextDay,
      nextOdometerKm.toString(10),
      nextCarrier,
      nextQuantityAtoms.toString(10),
      nextQuantityScale,
      nextFullFill,
      nextMeterReset,
      nextSplitId,
      nextCostMinor.toString(10),
      nextCurrency,
    ],
  );

  const updated = updRes.rows[0]!;
  return {
    entry: mapEnergyRowToDto(updated),
    scope: {
      workspace_id: updated.workspace_id,
      scope_id: updated.scope_id,
      owner_user_id: updated.owner_user_id,
      visibility: updated.visibility,
    },
  };
}

export async function deleteVehicleEnergy(
  tx: Tx,
  assetId: Id,
  entryId: Id,
  expectedRevision: bigint,
): Promise<{ readonly scope: Scope }> {
  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  const checkedRevision = assertPgBigInt(expectedRevision, "revision");
  if (checkedRevision < 1n) {
    throw new ValidationError("Revision must be a positive integer", {
      code: "INVALID_REVISION",
    });
  }

  if (!isUuid(assetId) || !isUuid(entryId)) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  // Acquire canonical root lock on `public.transactions` BEFORE locking
  // `public.vehicle_energy` FOR UPDATE (matching `linkAssetParts` lock order).
  const metaRes = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
    transaction_id: string;
  }>(
    `SELECT workspace_id, scope_id, transaction_id
     FROM public.vehicle_energy
     WHERE id = $1::uuid
       AND asset_id = $2::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [entryId, assetId],
  );
  const meta = metaRes.rows[0];
  if (!meta) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  await tx.client.query(
    `SELECT 1
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR SHARE`,
    [meta.workspace_id, meta.scope_id, meta.transaction_id],
  );

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    revision: string;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, revision::text AS revision
     FROM public.vehicle_energy
     WHERE id = $1::uuid
       AND asset_id = $2::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     FOR UPDATE`,
    [entryId, assetId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Vehicle energy entry not found", {
      code: "NOT_FOUND",
    });
  }

  if (BigInt(existing.revision) !== checkedRevision) {
    throw new ConflictError(
      "Vehicle energy entry revision mismatch; reload and retry",
      {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: checkedRevision.toString(10),
          currentRevision: existing.revision,
        },
      },
    );
  }

  await tx.client.query(
    `DELETE FROM public.vehicle_energy
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [existing.workspace_id, existing.scope_id, existing.id],
  );

  return {
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  };
}

/**
 * Exposes exact per-entry unit prices from `public.vehicle_energy` for Task 34
 * (`personal_inflation`) and analytics across visible RLS scopes.
 * Always preserves historical observations regardless of disposal status.
 */
export async function listVehicleEnergyUnitPrices(
  tx: Tx,
  options: {
    readonly scopeIds?: readonly Id[];
    readonly assetId?: Id;
    readonly carrier?: EnergyCarrier;
    readonly currency?: string;
    readonly period?: Period;
  } = {},
): Promise<VehicleEnergyUnitPriceObservation[]> {
  if (options.scopeIds !== undefined && options.scopeIds.length === 0) {
    return [];
  }
  if (options.assetId !== undefined && !isUuid(options.assetId)) {
    throw new ValidationError("Invalid assetId: expected UUID", {
      code: "INVALID_ASSET_ID",
    });
  }
  if (options.carrier !== undefined && !isEnergyCarrier(options.carrier)) {
    throw new ValidationError("Invalid energy carrier", {
      code: "INVALID_CARRIER",
    });
  }
  const currency =
    options.currency !== undefined
      ? normalizeCurrency(options.currency)
      : null;
  let from: Day | null = null;
  let to: Day | null = null;
  if (options.period) {
    from = assertIsoDay(options.period.from);
    to = assertIsoDay(options.period.to);
    if (from >= to) {
      throw new ValidationError(
        "Half-open period requires from strictly before to",
        { code: "INVALID_DATE_RANGE" },
      );
    }
  }

  const rowsRes = await tx.client.query<VehicleEnergyDbRow>(
    `SELECT
       ve.id,
       ve.workspace_id,
       ve.scope_id,
       ve.owner_user_id,
       ve.visibility,
       ve.asset_id,
       to_char(ve.day, 'YYYY-MM-DD') AS day,
       ve.odometer_km::text AS odometer_km,
       ve.carrier,
       ve.quantity_atoms::text AS quantity_atoms,
       ve.quantity_scale,
       ve.full_fill,
       ve.meter_reset,
       ve.transaction_id,
       ve.split_id,
       ve.cost_minor::text AS cost_minor,
       ve.currency,
       ve.created_at,
       ve.updated_at,
       ve.revision::text AS revision
     FROM public.vehicle_energy AS ve
     JOIN public.transactions AS t
       ON t.workspace_id = ve.workspace_id
      AND t.scope_id = ve.scope_id
      AND t.id = ve.transaction_id
     WHERE ve.workspace_id = app_rls.ctx_workspace_id()
       AND ($6::uuid[] IS NULL OR ve.scope_id = ANY($6::uuid[]))
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND ($1::uuid IS NULL OR ve.asset_id = $1::uuid)
       AND ($2::text IS NULL OR ve.carrier = $2::text)
       AND ($3::text IS NULL OR ve.currency = $3::text)
       AND ($4::date IS NULL OR ve.day >= $4::date)
       AND ($5::date IS NULL OR ve.day < $5::date)
     ORDER BY ve.day ASC, ve.created_at ASC, ve.id ASC`,
    [
      options.assetId ?? null,
      options.carrier ?? null,
      currency,
      from,
      to,
      options.scopeIds ? [...options.scopeIds] : null,
    ],
  );

  return rowsRes.rows.map((row) => {
    const fill = rowToEnergyFill(row);
    return {
      id: row.id,
      assetId: fill.assetId,
      day: fill.day,
      carrier: fill.carrier,
      quantity: fill.quantity,
      costMinor: fill.cost.minor,
      currency: normalizeCurrency(fill.cost.currency),
      unitPrice: unitPrice(fill),
      transactionId: fill.transactionId,
      splitId: row.split_id,
    };
  });
}

export interface ScopedEnergyCarrierEntryRef {
  readonly id: Id;
  readonly day: Day;
  readonly revision: string;
  readonly transactionId: Id;
  readonly costMinor: bigint;
  readonly baseCostMinor: bigint | null;
  readonly txNativeAbsMinor: bigint;
  readonly quantity: Qty;
}

export interface ScopedEnergyCarrierBucket {
  readonly carrier: EnergyCarrier;
  readonly unit: "l" | "kWh";
  readonly currency: SupportedCurrency;
  readonly totalQuantity: Qty;
  readonly totalNativeCostMinor: bigint;
  readonly totalBaseCostMinor: bigint | null;
  readonly weightedNativeUnitPrice: Ratio;
  readonly weightedBaseUnitPrice: Ratio | null;
  readonly count: number;
  readonly entries: readonly ScopedEnergyCarrierEntryRef[];
}

/**
 * Loads quantity-weighted energy pricing grouped by `(carrier, currency)` over
 * `[period.from, period.to)` across `scopeIds` for Task 34 (`personal_inflation`).
 * Never uses unweighted arithmetic means of fill prices and preserves exact
 * frozen ledger base-currency FX conversion.
 */
export async function listScopedEnergyCarrierBuckets(
  tx: Tx,
  options: {
    readonly scopeIds: readonly Id[];
    readonly period: Period;
    readonly baseCurrency: SupportedCurrency;
  },
): Promise<ScopedEnergyCarrierBucket[]> {
  if (options.scopeIds.length === 0) {
    return [];
  }
  const from = assertIsoDay(options.period.from);
  const to = assertIsoDay(options.period.to);
  if (from >= to) {
    throw new ValidationError(
      "Half-open period requires from strictly before to",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const baseCurrency = normalizeCurrency(options.baseCurrency);

  const res = await tx.client.query<{
    id: string;
    day: string;
    carrier: EnergyCarrier;
    quantity_atoms: string;
    quantity_scale: number;
    cost_minor: string;
    currency: string;
    transaction_id: string;
    revision: string;
    tx_amount_minor: string;
    tx_base_amount_minor: string | null;
    tx_base_currency: string | null;
    split_amount_minor: string | null;
    split_base_amount_minor: string | null;
  }>(
    `SELECT
       ve.id,
       to_char(ve.day, 'YYYY-MM-DD') AS day,
       ve.carrier,
       ve.quantity_atoms::text AS quantity_atoms,
       ve.quantity_scale,
       ve.cost_minor::text AS cost_minor,
       ve.currency,
       ve.transaction_id,
       ve.revision::text AS revision,
       t.amount_minor::text AS tx_amount_minor,
       t.base_amount_minor::text AS tx_base_amount_minor,
       t.base_currency AS tx_base_currency,
       s.amount_minor::text AS split_amount_minor,
       s.base_amount_minor::text AS split_base_amount_minor
     FROM public.vehicle_energy AS ve
     JOIN public.transactions AS t
       ON t.workspace_id = ve.workspace_id
      AND t.scope_id = ve.scope_id
      AND t.id = ve.transaction_id
     LEFT JOIN public.splits AS s
       ON s.workspace_id = ve.workspace_id
      AND s.scope_id = ve.scope_id
      AND s.transaction_id = ve.transaction_id
      AND s.id = ve.split_id
     WHERE ve.workspace_id = app_rls.ctx_workspace_id()
       AND ve.scope_id = ANY($1::uuid[])
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary'
       AND ve.day >= $2::date
       AND ve.day < $3::date
     ORDER BY ve.carrier ASC, ve.currency ASC, ve.day ASC, ve.id ASC`,
    [[...options.scopeIds], from, to],
  );

  const grouped = new Map<
    string,
    {
      carrier: EnergyCarrier;
      currency: SupportedCurrency;
      quantities: Qty[];
      totalNativeCostMinor: bigint;
      totalBaseCostMinor: bigint;
      hasMissingFx: boolean;
      entries: ScopedEnergyCarrierEntryRef[];
    }
  >();

  for (const row of res.rows) {
    const currency = normalizeCurrency(row.currency);
    const costMinor = assertPgBigInt(
      BigInt(row.cost_minor),
      "vehicle_energy.cost_minor",
    );
    const qty: Qty = {
      atoms: assertPositiveQuantityAtoms(
        BigInt(row.quantity_atoms),
        "vehicle_energy.quantity_atoms",
      ),
      scale: Number(row.quantity_scale),
    };

    const hasValidTxBaseFx =
      row.tx_base_amount_minor !== null &&
      row.tx_base_currency !== null &&
      normalizeCurrency(row.tx_base_currency) === baseCurrency;

    let baseCostMinor: bigint | null;
    if (currency === baseCurrency) {
      baseCostMinor = costMinor;
    } else if (
      hasValidTxBaseFx &&
      row.split_base_amount_minor !== null &&
      row.split_amount_minor !== null
    ) {
      const splitNativeAbs = BigInt(row.split_amount_minor) < 0n
        ? -BigInt(row.split_amount_minor)
        : BigInt(row.split_amount_minor);
      const splitBaseAbs = BigInt(row.split_base_amount_minor) < 0n
        ? -BigInt(row.split_base_amount_minor)
        : BigInt(row.split_base_amount_minor);
      baseCostMinor =
        splitNativeAbs > 0n
          ? roundRatio(costMinor * splitBaseAbs, splitNativeAbs)
          : null;
    } else if (hasValidTxBaseFx && row.tx_base_amount_minor !== null) {
      const txNativeAbs = BigInt(row.tx_amount_minor) < 0n
        ? -BigInt(row.tx_amount_minor)
        : BigInt(row.tx_amount_minor);
      const txBaseAbs = BigInt(row.tx_base_amount_minor) < 0n
        ? -BigInt(row.tx_base_amount_minor)
        : BigInt(row.tx_base_amount_minor);
      baseCostMinor =
        txNativeAbs > 0n
          ? roundRatio(costMinor * txBaseAbs, txNativeAbs)
          : null;
    } else {
      baseCostMinor = null;
    }

    const txNativeAbsMinor =
      BigInt(row.tx_amount_minor) < 0n
        ? -BigInt(row.tx_amount_minor)
        : BigInt(row.tx_amount_minor);
    const bucketKey = `${row.carrier}:${currency}`;
    const existing = grouped.get(bucketKey);
    const ref: ScopedEnergyCarrierEntryRef = {
      id: row.id,
      day: assertIsoDay(row.day),
      revision: BigInt(row.revision).toString(10),
      transactionId: row.transaction_id,
      costMinor,
      baseCostMinor,
      txNativeAbsMinor,
      quantity: qty,
    };

    if (existing) {
      existing.quantities.push(qty);
      existing.totalNativeCostMinor = assertPgBigInt(
        existing.totalNativeCostMinor + costMinor,
        "energy bucket native cost sum",
      );
      if (baseCostMinor === null) {
        existing.hasMissingFx = true;
      } else if (!existing.hasMissingFx) {
        existing.totalBaseCostMinor = assertPgBigInt(
          existing.totalBaseCostMinor + baseCostMinor,
          "energy bucket base cost sum",
        );
      }
      existing.entries.push(ref);
    } else {
      grouped.set(bucketKey, {
        carrier: row.carrier,
        currency,
        quantities: [qty],
        totalNativeCostMinor: costMinor,
        totalBaseCostMinor: baseCostMinor ?? 0n,
        hasMissingFx: baseCostMinor === null,
        entries: [ref],
      });
    }
  }

  return [...grouped.values()]
    .map((agg): ScopedEnergyCarrierBucket => {
      const totalQuantity = sumQuantitiesExact(agg.quantities);
      const scalePow = 10n ** BigInt(totalQuantity.scale);
      const nativeN = agg.totalNativeCostMinor * scalePow;
      const nativeD = totalQuantity.atoms;
      const nativeG = gcdBigInt(nativeN, nativeD);

      let weightedBaseUnitPrice: Ratio | null = null;
      if (!agg.hasMissingFx && agg.totalBaseCostMinor > 0n) {
        const baseN = agg.totalBaseCostMinor * scalePow;
        const baseG = gcdBigInt(baseN, totalQuantity.atoms);
        weightedBaseUnitPrice = {
          n: baseN / baseG,
          d: totalQuantity.atoms / baseG,
        };
      }

      return {
        carrier: agg.carrier,
        unit: agg.carrier === "fuel" ? "l" : "kWh",
        currency: agg.currency,
        totalQuantity,
        totalNativeCostMinor: agg.totalNativeCostMinor,
        totalBaseCostMinor: agg.hasMissingFx ? null : agg.totalBaseCostMinor,
        weightedNativeUnitPrice: { n: nativeN / nativeG, d: nativeD / nativeG },
        weightedBaseUnitPrice,
        count: agg.entries.length,
        entries: agg.entries,
      };
    })
    .sort((a, b) => {
      if (a.carrier !== b.carrier) return a.carrier < b.carrier ? -1 : 1;
      return a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0;
    });
}

/**
 * Quantity-weighted energy unit price summary for a single `(carrier, currency)`
 * over a half-open period `[from, to)` for Task 34 (`personal_inflation`).
 */
export async function summarizeVehicleEnergyUnitPrices(
  tx: Tx,
  options: {
    readonly carrier: EnergyCarrier;
    readonly currency: string;
    readonly period: Period;
    readonly assetId?: Id;
  },
): Promise<VehicleEnergyUnitPriceSummary> {
  const normalizedCurrency = normalizeCurrency(options.currency);
  const observations = await listVehicleEnergyUnitPrices(tx, {
    ...(options.assetId !== undefined ? { assetId: options.assetId } : {}),
    carrier: options.carrier,
    currency: normalizedCurrency,
    period: options.period,
  });

  if (observations.length === 0) {
    return {
      carrier: options.carrier,
      currency: normalizedCurrency,
      weightedUnitPrice: null,
      totalCostMinor: 0n,
      totalQuantity: null,
      count: 0,
      observations: [],
    };
  }

  let totalCostMinor = 0n;
  const quantities: Qty[] = [];
  for (const obs of observations) {
    totalCostMinor += obs.costMinor;
    quantities.push(obs.quantity);
  }
  const totalQuantity = sumQuantitiesExact(quantities);
  const rawN = totalCostMinor * 10n ** BigInt(totalQuantity.scale);
  const rawD = totalQuantity.atoms;
  const g = gcdBigInt(rawN, rawD);

  return {
    carrier: options.carrier,
    currency: normalizedCurrency,
    weightedUnitPrice: { n: rawN / g, d: rawD / g },
    totalCostMinor,
    totalQuantity,
    count: observations.length,
    observations,
  };
}

export function registerVehicleEnergyRoutes(
  app: FastifyInstance,
  options: RegisterVehicleEnergyRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);

  registerV1Route<
    PropertyIdParamsDto,
    GetVehicleEnergyQueryDto,
    unknown,
    VehicleEnergyResponseDto
  >(app, {
    method: "GET",
    path: "/assets/:id/energy",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: false,
    summary:
      "Fetch vehicle refueling and EV purchased energy log entries with full-to-full consumption rates, rejected fragments, and per-currency unit prices",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetVehicleEnergyQuerySchema,
    responseSchema: VehicleEnergyResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getVehicleEnergy(tx, params.id, query),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    PropertyIdParamsDto,
    unknown,
    CreateVehicleEnergyBodyDto,
    VehicleEnergyEntryResponseDto
  >(app, {
    method: "POST",
    path: "/assets/:id/energy",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Record a ledger-linked refueling or EV charging entry for a vehicle (verified against asset_cost_parts and ownership window)",
    tags: ["assets", "transactions"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: CreateVehicleEnergyBodySchema,
    responseSchema: VehicleEnergyEntryResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { entry, scope } = await createVehicleEnergy(tx!, params.id, body);
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleEnergyAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: VEHICLE_ENERGY_CREATE_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 201, body: { entry } };
    },
  });

  registerV1Route<
    VehicleEnergyEntryIdParamsDto,
    unknown,
    UpdateVehicleEnergyBodyDto,
    VehicleEnergyEntryResponseDto
  >(app, {
    method: "PATCH",
    path: "/assets/:id/energy/:entryId",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Correct a vehicle energy log entry with optimistic revision concurrency checking",
    tags: ["assets", "transactions"],
    paramsSchema: VehicleEnergyEntryIdParamsSchema,
    bodySchema: UpdateVehicleEnergyBodySchema,
    responseSchema: VehicleEnergyEntryResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { entry, scope } = await updateVehicleEnergy(
        tx!,
        params.id,
        params.entryId,
        body,
      );
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleEnergyAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: VEHICLE_ENERGY_UPDATE_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 200, body: { entry } };
    },
  });

  registerV1Route<
    VehicleEnergyEntryIdParamsDto,
    DeleteVehicleEnergyQueryDto,
    unknown,
    null
  >(app, {
    method: "DELETE",
    path: "/assets/:id/energy/:entryId",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Delete a vehicle energy log entry with required optimistic revision concurrency check",
    tags: ["assets", "transactions"],
    paramsSchema: VehicleEnergyEntryIdParamsSchema,
    querySchema: DeleteVehicleEnergyQuerySchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, ctx, params, query, tx }) => {
      const { scope } = await deleteVehicleEnergy(
        tx!,
        params.id,
        params.entryId,
        BigInt(query.revision),
      );
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      scheduleEnergyAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: VEHICLE_ENERGY_DELETE_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 204 };
    },
  });
}
