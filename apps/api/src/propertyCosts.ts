import {
  type GetPropertyCostsQueryDto,
  GetPropertyCostsQuerySchema,
  type PropertyCostsResponseDto,
  PropertyCostsResponseSchema,
  type PropertyIdParamsDto,
  PropertyIdParamsSchema,
  type PropertyOwnershipPeriodDto,
  type PropertyProfileDto,
  type PropertyUsagePeriodDto,
  type PropertyUsageResponseDto,
  PropertyUsageResponseSchema,
  type PutPropertyUsageBodyDto,
  PutPropertyUsageBodySchema,
  type VehicleTcoAppliedFxRateDto,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  allocateLargestRemainder,
  type AssetCostKind,
  assertIsoDay,
  assertPgBigInt,
  type CalculationReport,
  clipOwnershipPeriod,
  computePropertyCosts,
  ConflictError,
  convertMoney,
  type Day,
  type Id,
  type Instant,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type Period,
  PROPERTY_COSTS_CALC_VERSION,
  type PropertyAssetKind,
  type PropertyCostPartInput,
  type PropertyCosts,
  type PropertyLoanInstallmentInput,
  type PropertyLoanOutstandingInput,
  type PropertyOwnershipPeriodInput,
  type PropertyUsagePeriodInput,
  type Scope,
  type Usage,
  ValidationError,
  validatePropertyOwnershipPeriods,
  validatePropertyUsagePeriods,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  assertAssetCostsEnabled,
  assertWriterRole,
  isInstallmentTxMonetarilyConsistent,
  type ResolvedHistoricalFx,
  recordAppliedFxRate,
  resolveHistoricalFixingForDay,
  resolveSnapshotFxForPair,
  type SnapshotJoinFields,
} from "./assetCosts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { listAssetLinkedProjects } from "./projects.js";
import { registerV1Route } from "./routes.js";

const PROPERTY_USAGE_UPDATE_AUDIT_ACTION = "asset.property_usage.update";

export interface RegisterPropertyCostRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly now?: () => Instant;
}

interface PropertyCostAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

interface RealEstatePropertyRow {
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
  readonly revision: string;
}

interface PropertyProfileDbRow {
  readonly id: string;
  readonly area_milli_m2: string | null;
  readonly purchase_fees_minor: string;
  readonly equity_minor: string | null;
  readonly revision: string;
}

interface PropertyUsageDbRow {
  readonly id: string;
  readonly from_day: string;
  readonly to_day: string | null;
  readonly kind: Usage;
  readonly revision: string;
}

interface PropertyOwnershipDbRow {
  readonly id: string;
  readonly from_day: string;
  readonly to_day: string | null;
  readonly share_n: string;
  readonly share_d: string;
  readonly revision: string;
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

function schedulePropertyCostAudit(
  tx: Tx,
  options: PropertyCostAuditOptions,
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

async function loadPropertyProfileAndPeriods(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  assetId: Id,
): Promise<{
  readonly profile: PropertyProfileDto;
  readonly usagePeriods: readonly PropertyUsagePeriodDto[];
  readonly ownershipPeriods: readonly PropertyOwnershipPeriodDto[];
}> {
  const profRes = await tx.client.query<PropertyProfileDbRow>(
    `SELECT
       id,
       area_milli_m2::text AS area_milli_m2,
       purchase_fees_minor::text AS purchase_fees_minor,
       equity_minor::text AS equity_minor,
       revision::text AS revision
     FROM public.property_profiles
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, assetId],
  );
  const profRow = profRes.rows[0] ?? null;
  const profile: PropertyProfileDto = profRow
    ? {
        id: profRow.id,
        areaMilliM2: profRow.area_milli_m2,
        purchaseFeesMinor: BigInt(profRow.purchase_fees_minor).toString(10),
        equityMinor: profRow.equity_minor,
        revision: BigInt(profRow.revision).toString(10),
      }
    : {
        id: null,
        areaMilliM2: null,
        purchaseFeesMinor: "0",
        equityMinor: null,
        revision: null,
      };

  const usageRes = await tx.client.query<PropertyUsageDbRow>(
    `SELECT
       id,
       to_char(from_day, 'YYYY-MM-DD') AS from_day,
       to_char(to_day, 'YYYY-MM-DD') AS to_day,
       kind,
       revision::text AS revision
     FROM public.property_usage
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     ORDER BY from_day ASC, id ASC`,
    [scope.workspaceId, scope.scopeId, assetId],
  );
  const usagePeriods: PropertyUsagePeriodDto[] = usageRes.rows.map((r) => ({
    id: r.id,
    fromDay: assertIsoDay(r.from_day),
    toDay: r.to_day ? assertIsoDay(r.to_day) : null,
    kind: r.kind,
    revision: BigInt(r.revision).toString(10),
  }));

  const ownRes = await tx.client.query<PropertyOwnershipDbRow>(
    `SELECT
       id,
       to_char(from_day, 'YYYY-MM-DD') AS from_day,
       to_char(to_day, 'YYYY-MM-DD') AS to_day,
       share_n::text AS share_n,
       share_d::text AS share_d,
       revision::text AS revision
     FROM public.property_ownership
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     ORDER BY from_day ASC, id ASC`,
    [scope.workspaceId, scope.scopeId, assetId],
  );
  const ownershipPeriods: PropertyOwnershipPeriodDto[] = ownRes.rows.map((r) => ({
    id: r.id,
    fromDay: assertIsoDay(r.from_day),
    toDay: r.to_day ? assertIsoDay(r.to_day) : null,
    shareN: BigInt(r.share_n).toString(10),
    shareD: BigInt(r.share_d).toString(10),
    revision: BigInt(r.revision).toString(10),
  }));

  return { profile, usagePeriods, ownershipPeriods };
}

/**
 * Atomically updates real-estate property profile (`area_milli_m2`,
 * `purchase_fees_minor`, `equity_minor`), non-overlapping `property_usage`
 * periods, and non-overlapping `property_ownership` periods under a parent
 * `properties FOR UPDATE` lock with optimistic `revision` check.
 *
 * Enforces:
 * - Real-estate only (`422 REAL_ESTATE_ONLY`)
 * - Rejects writes to disposed properties (`409 PROPERTY_DISPOSED`)
 * - Rejects overlapping periods (`409 PERIOD_OVERLAP`)
 * - Rejects stale parent revision (`409 REVISION_CONFLICT`)
 * - Rejects invalid ownership shares outside `(0, 1]` (`422 INVALID_OWNERSHIP_SHARE`)
 * - Cross-scope / missing property (`404 NOT_FOUND`)
 */
export async function putPropertyUsage(
  tx: Tx,
  assetId: Id,
  input: PutPropertyUsageBodyDto,
): Promise<{
  readonly response: PropertyUsageResponseDto;
  readonly scope: Scope;
}> {
  if (!isUuid(assetId)) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await assertWriterRole(tx);
  await assertAssetCostsEnabled(tx);

  // 1. Acquire parent FOR UPDATE lock on properties first
  const propRes = await tx.client.query<RealEstatePropertyRow>(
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
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on,
       revision::text AS revision
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     FOR UPDATE`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (prop.asset_kind !== "real_estate") {
    throw new ValidationError(
      "Property profile, usage, and ownership periods are only available for real_estate assets",
      {
        code: "REAL_ESTATE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }

  if (prop.disposed_on !== null) {
    throw new ConflictError(
      "Cannot modify profile, usage, or ownership periods of a disposed property",
      {
        code: "PROPERTY_DISPOSED",
        details: { assetId: prop.id, disposedOn: prop.disposed_on },
      },
    );
  }

  const expectedRev = assertPgBigInt(BigInt(input.revision), "revision");
  if (BigInt(prop.revision) !== expectedRev) {
    throw new ConflictError("Property revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: expectedRev.toString(10),
        currentRevision: prop.revision,
      },
    });
  }

  const acquiredOn = assertIsoDay(prop.acquired_on);

  // 2. Validate & diff-reconcile property_usage periods if provided (preserving existing row IDs)
  if (input.usagePeriods !== undefined) {
    const validatedUsage = validatePropertyUsagePeriods(
      input.usagePeriods.map((p) => ({
        ...(p.id !== undefined ? { id: p.id } : {}),
        fromDay: assertIsoDay(p.fromDay),
        toDay: p.toDay !== null ? assertIsoDay(p.toDay) : null,
        kind: p.kind,
      })),
      { acquiredOn, disposedOn: null },
    );

    const existingUsageRes = await tx.client.query<PropertyUsageDbRow>(
      `SELECT
         id,
         to_char(from_day, 'YYYY-MM-DD') AS from_day,
         to_char(to_day, 'YYYY-MM-DD') AS to_day,
         kind,
         revision::text AS revision
       FROM public.property_usage
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND asset_id = $3::uuid
       ORDER BY from_day ASC, id ASC
       FOR UPDATE`,
      [prop.workspace_id, prop.scope_id, prop.id],
    );
    const existingById = new Map<string, PropertyUsageDbRow>(
      existingUsageRes.rows.map((r) => [r.id.toLowerCase(), r]),
    );

    const matchedExistingIds = new Set<string>();
    const toUpdate: Array<{
      readonly id: Id;
      readonly fromDay: Day;
      readonly toDay: Day | null;
      readonly kind: Usage;
    }> = [];
    const toInsert: PropertyUsagePeriodInput[] = [];

    // First pass: match incoming rows carrying an explicit id
    const unmatchedIncoming: PropertyUsagePeriodInput[] = [];
    for (const p of validatedUsage) {
      if (p.id !== undefined) {
        const key = p.id.toLowerCase();
        const existing = existingById.get(key);
        if (!existing) {
          throw new NotFoundError("Property usage period not found on target property", {
            code: "NOT_FOUND",
          });
        }
        matchedExistingIds.add(key);
        const curFrom = assertIsoDay(existing.from_day);
        const curTo = existing.to_day ? assertIsoDay(existing.to_day) : null;
        if (curFrom !== p.fromDay || curTo !== p.toDay || existing.kind !== p.kind) {
          toUpdate.push({
            id: existing.id,
            fromDay: p.fromDay,
            toDay: p.toDay,
            kind: p.kind,
          });
        }
      } else {
        unmatchedIncoming.push(p);
      }
    }

    // Second pass: for incoming rows without id, match identical existing rows to avoid UUID churn
    for (const p of unmatchedIncoming) {
      let matched: PropertyUsageDbRow | undefined;
      for (const existing of existingUsageRes.rows) {
        const key = existing.id.toLowerCase();
        if (matchedExistingIds.has(key)) continue;
        const curFrom = assertIsoDay(existing.from_day);
        const curTo = existing.to_day ? assertIsoDay(existing.to_day) : null;
        if (curFrom === p.fromDay && curTo === p.toDay && existing.kind === p.kind) {
          matched = existing;
          break;
        }
      }
      if (matched) {
        matchedExistingIds.add(matched.id.toLowerCase());
      } else {
        toInsert.push(p);
      }
    }

    const toDeleteIds = existingUsageRes.rows
      .filter((r) => !matchedExistingIds.has(r.id.toLowerCase()))
      .map((r) => r.id);

    if (toDeleteIds.length > 0) {
      await tx.client.query(
        `DELETE FROM public.property_usage
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND asset_id = $3::uuid
           AND id = ANY($4::uuid[])`,
        [prop.workspace_id, prop.scope_id, prop.id, toDeleteIds],
      );
    }

    for (const upd of toUpdate) {
      await tx.client.query(
        `UPDATE public.property_usage
         SET from_day = $4::date,
             to_day = $5::date,
             kind = $6::text,
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [prop.workspace_id, prop.scope_id, upd.id, upd.fromDay, upd.toDay, upd.kind],
      );
    }

    for (const p of toInsert) {
      await tx.client.query(
        `INSERT INTO public.property_usage (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, kind
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $7::date, $8::text
         )`,
        [
          prop.workspace_id,
          prop.scope_id,
          prop.owner_user_id,
          prop.visibility,
          prop.id,
          p.fromDay,
          p.toDay,
          p.kind,
        ],
      );
    }
  }

  // 3. Validate & diff-reconcile property_ownership periods if provided (preserving existing row IDs)
  if (input.ownershipPeriods !== undefined) {
    const validatedOwnership = validatePropertyOwnershipPeriods(
      input.ownershipPeriods.map((p) => ({
        ...(p.id !== undefined ? { id: p.id } : {}),
        fromDay: assertIsoDay(p.fromDay),
        toDay: p.toDay !== null ? assertIsoDay(p.toDay) : null,
        shareN: BigInt(p.shareN),
        shareD: BigInt(p.shareD),
      })),
      { acquiredOn, disposedOn: null },
    );

    const existingOwnRes = await tx.client.query<PropertyOwnershipDbRow>(
      `SELECT
         id,
         to_char(from_day, 'YYYY-MM-DD') AS from_day,
         to_char(to_day, 'YYYY-MM-DD') AS to_day,
         share_n::text AS share_n,
         share_d::text AS share_d,
         revision::text AS revision
       FROM public.property_ownership
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND asset_id = $3::uuid
       ORDER BY from_day ASC, id ASC
       FOR UPDATE`,
      [prop.workspace_id, prop.scope_id, prop.id],
    );
    const existingOwnById = new Map<string, PropertyOwnershipDbRow>(
      existingOwnRes.rows.map((r) => [r.id.toLowerCase(), r]),
    );

    const matchedOwnIds = new Set<string>();
    const ownToUpdate: Array<{
      readonly id: Id;
      readonly fromDay: Day;
      readonly toDay: Day | null;
      readonly shareN: bigint;
      readonly shareD: bigint;
    }> = [];
    const ownToInsert: PropertyOwnershipPeriodInput[] = [];

    const unmatchedOwnIncoming: PropertyOwnershipPeriodInput[] = [];
    for (const p of validatedOwnership) {
      if (p.id !== undefined) {
        const key = p.id.toLowerCase();
        const existing = existingOwnById.get(key);
        if (!existing) {
          throw new NotFoundError(
            "Property ownership period not found on target property",
            { code: "NOT_FOUND" },
          );
        }
        matchedOwnIds.add(key);
        const curFrom = assertIsoDay(existing.from_day);
        const curTo = existing.to_day ? assertIsoDay(existing.to_day) : null;
        const curShareN = BigInt(existing.share_n);
        const curShareD = BigInt(existing.share_d);
        if (
          curFrom !== p.fromDay ||
          curTo !== p.toDay ||
          curShareN !== p.shareN ||
          curShareD !== p.shareD
        ) {
          ownToUpdate.push({
            id: existing.id,
            fromDay: p.fromDay,
            toDay: p.toDay,
            shareN: p.shareN,
            shareD: p.shareD,
          });
        }
      } else {
        unmatchedOwnIncoming.push(p);
      }
    }

    for (const p of unmatchedOwnIncoming) {
      let matched: PropertyOwnershipDbRow | undefined;
      for (const existing of existingOwnRes.rows) {
        const key = existing.id.toLowerCase();
        if (matchedOwnIds.has(key)) continue;
        const curFrom = assertIsoDay(existing.from_day);
        const curTo = existing.to_day ? assertIsoDay(existing.to_day) : null;
        if (
          curFrom === p.fromDay &&
          curTo === p.toDay &&
          BigInt(existing.share_n) === p.shareN &&
          BigInt(existing.share_d) === p.shareD
        ) {
          matched = existing;
          break;
        }
      }
      if (matched) {
        matchedOwnIds.add(matched.id.toLowerCase());
      } else {
        ownToInsert.push(p);
      }
    }

    const ownToDeleteIds = existingOwnRes.rows
      .filter((r) => !matchedOwnIds.has(r.id.toLowerCase()))
      .map((r) => r.id);

    if (ownToDeleteIds.length > 0) {
      await tx.client.query(
        `DELETE FROM public.property_ownership
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND asset_id = $3::uuid
           AND id = ANY($4::uuid[])`,
        [prop.workspace_id, prop.scope_id, prop.id, ownToDeleteIds],
      );
    }

    for (const upd of ownToUpdate) {
      await tx.client.query(
        `UPDATE public.property_ownership
         SET from_day = $4::date,
             to_day = $5::date,
             share_n = $6::numeric(78, 0),
             share_d = $7::numeric(78, 0),
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          prop.workspace_id,
          prop.scope_id,
          upd.id,
          upd.fromDay,
          upd.toDay,
          upd.shareN.toString(10),
          upd.shareD.toString(10),
        ],
      );
    }

    for (const p of ownToInsert) {
      await tx.client.query(
        `INSERT INTO public.property_ownership (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, from_day, to_day, share_n, share_d
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $7::date, $8::numeric(78, 0), $9::numeric(78, 0)
         )`,
        [
          prop.workspace_id,
          prop.scope_id,
          prop.owner_user_id,
          prop.visibility,
          prop.id,
          p.fromDay,
          p.toDay,
          p.shareN.toString(10),
          p.shareD.toString(10),
        ],
      );
    }
  }

  // 4. Upsert property_profiles if provided
  if (input.profile !== undefined) {
    const existingProfRes = await tx.client.query<PropertyProfileDbRow>(
      `SELECT
         id,
         area_milli_m2::text AS area_milli_m2,
         purchase_fees_minor::text AS purchase_fees_minor,
         equity_minor::text AS equity_minor,
         revision::text AS revision
       FROM public.property_profiles
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND asset_id = $3::uuid
       FOR UPDATE`,
      [prop.workspace_id, prop.scope_id, prop.id],
    );
    const existingProf = existingProfRes.rows[0] ?? null;

    const nextAreaMilliM2 =
      input.profile.areaMilliM2 !== undefined
        ? input.profile.areaMilliM2 !== null
          ? assertPgBigInt(BigInt(input.profile.areaMilliM2), "areaMilliM2").toString(
              10,
            )
          : null
        : existingProf?.area_milli_m2 ?? null;

    const nextPurchaseFees =
      input.profile.purchaseFeesMinor !== undefined
        ? assertPgBigInt(
            BigInt(input.profile.purchaseFeesMinor),
            "purchaseFeesMinor",
          ).toString(10)
        : existingProf?.purchase_fees_minor ?? "0";

    const nextEquity =
      input.profile.equityMinor !== undefined
        ? input.profile.equityMinor !== null
          ? assertPgBigInt(BigInt(input.profile.equityMinor), "equityMinor").toString(
              10,
            )
          : null
        : existingProf?.equity_minor ?? null;

    if (existingProf) {
      await tx.client.query(
        `UPDATE public.property_profiles
         SET area_milli_m2 = $4::bigint,
             purchase_fees_minor = $5::bigint,
             equity_minor = $6::bigint,
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          prop.workspace_id,
          prop.scope_id,
          existingProf.id,
          nextAreaMilliM2,
          nextPurchaseFees,
          nextEquity,
        ],
      );
    } else {
      await tx.client.query(
        `INSERT INTO public.property_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           asset_id, area_milli_m2, purchase_fees_minor, equity_minor
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::bigint, $7::bigint, $8::bigint
         )`,
        [
          prop.workspace_id,
          prop.scope_id,
          prop.owner_user_id,
          prop.visibility,
          prop.id,
          nextAreaMilliM2,
          nextPurchaseFees,
          nextEquity,
        ],
      );
    }
  }

  // 5. Bump parent properties.revision for optimistic concurrency
  const revRes = await tx.client.query<{ revision: string }>(
    `UPDATE public.properties
     SET updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING revision::text AS revision`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );
  const nextRevision = BigInt(revRes.rows[0]!.revision).toString(10);

  const loaded = await loadPropertyProfileAndPeriods(
    tx,
    { workspaceId: prop.workspace_id, scopeId: prop.scope_id },
    prop.id,
  );

  return {
    response: {
      assetId: prop.id,
      propertyRevision: nextRevision,
      profile: loaded.profile,
      usagePeriods: [...loaded.usagePeriods],
      ownershipPeriods: [...loaded.ownershipPeriods],
    },
    scope: {
      workspace_id: prop.workspace_id,
      scope_id: prop.scope_id,
      owner_user_id: prop.owner_user_id,
      visibility: prop.visibility,
    },
  };
}

interface EvaluatedPropertyCosts {
  readonly report: CalculationReport<PropertyCosts>;
  readonly dto: PropertyCostsResponseDto;
}

async function evaluatePropertyCosts(
  tx: Tx,
  assetId: Id,
  query: GetPropertyCostsQueryDto,
  options: { readonly now?: () => Instant } = {},
): Promise<EvaluatedPropertyCosts> {
  if (!isUuid(assetId)) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const propRes = await tx.client.query<RealEstatePropertyRow>(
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
       to_char(disposed_on, 'YYYY-MM-DD') AS disposed_on,
       revision::text AS revision
     FROM public.properties
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [assetId],
  );
  const prop = propRes.rows[0];
  if (!prop) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (prop.asset_kind !== "real_estate") {
    throw new ValidationError(
      "Property cost analytics are only available for real_estate assets",
      {
        code: "REAL_ESTATE_ONLY",
        details: { assetId: prop.id, assetKind: prop.asset_kind },
      },
    );
  }

  const wsRes = await tx.client.query<{ timezone: string; country: string }>(
    `SELECT timezone, country FROM public.workspaces WHERE id = $1::uuid LIMIT 1`,
    [prop.workspace_id],
  );
  const workspaceCountry = (wsRes.rows[0]?.country ?? "PL").trim().toUpperCase();
  const asOf: Day = options.now
    ? assertIsoDay(options.now().slice(0, 10))
    : getTodayInTimeZone(wsRes.rows[0]?.timezone ?? "Europe/Warsaw");

  const propCurrency = normalizeCurrency(prop.currency);
  const acquiredOn = assertIsoDay(prop.acquired_on);
  const disposedOn = prop.disposed_on ? assertIsoDay(prop.disposed_on) : null;

  const reqFrom: Day = query.from ? assertIsoDay(query.from) : acquiredOn;
  let reqTo: Day;
  if (query.to) {
    reqTo = assertIsoDay(query.to);
  } else {
    const defaultTo =
      disposedOn !== null
        ? addCalendarDays(disposedOn, 1)
        : addCalendarDays(asOf, 1);
    reqTo = defaultTo > reqFrom ? defaultTo : addCalendarDays(reqFrom, 1);
  }
  if (reqFrom >= reqTo) {
    throw new ValidationError("Half-open period requires from strictly before to", {
      code: "INVALID_DATE_RANGE",
    });
  }
  const requestedPeriod: Period = { from: reqFrom, to: reqTo };
  const clippedPeriod = clipOwnershipPeriod(requestedPeriod, acquiredOn, disposedOn);

  const fxCache = new Map<string, ResolvedHistoricalFx | null>();
  const appliedFxRatesMap = new Map<string, VehicleTcoAppliedFxRateDto>();

  // 1. Load property profile, usage periods, and ownership periods
  const loadedMeta = await loadPropertyProfileAndPeriods(
    tx,
    { workspaceId: prop.workspace_id, scopeId: prop.scope_id },
    prop.id,
  );

  // 2. Load active linked loans for outstanding balance
  const loansRes = await tx.client.query<{
    id: string;
    currency: string;
    current_balance_minor: string;
    revision: string;
  }>(
    `SELECT
       id,
       currency,
       current_balance_minor::text AS current_balance_minor,
       revision::text AS revision
     FROM public.loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND property_id = $3::uuid
       AND archived_at IS NULL
       AND closed_at IS NULL
     ORDER BY created_at ASC, id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );

  const outstandingLoans: PropertyLoanOutstandingInput[] = [];
  for (const l of loansRes.rows) {
    const srcCcy = normalizeCurrency(l.currency);
    const rawBal = assertPgBigInt(
      BigInt(l.current_balance_minor),
      "loans.current_balance_minor",
    );
    if (srcCcy === propCurrency) {
      outstandingLoans.push({
        loanId: l.id,
        currentBalanceMinor: rawBal,
        sourceCurrency: srcCcy,
        fxMissing: false,
        revision: BigInt(l.revision).toString(10),
      });
    } else {
      const resolved = await resolveHistoricalFixingForDay(
        tx,
        srcCcy,
        propCurrency,
        asOf,
        workspaceCountry,
        fxCache,
      );
      if (!resolved) {
        outstandingLoans.push({
          loanId: l.id,
          currentBalanceMinor: null,
          sourceCurrency: srcCcy,
          fxMissing: true,
          revision: BigInt(l.revision).toString(10),
        });
      } else {
        recordAppliedFxRate(appliedFxRatesMap, resolved);
        const converted = convertMoney(
          { minor: rawBal, currency: srcCcy },
          resolved.quote,
        ).minor;
        outstandingLoans.push({
          loanId: l.id,
          currentBalanceMinor: converted,
          sourceCurrency: srcCcy,
          fxMissing: false,
          revision: BigInt(l.revision).toString(10),
        });
      }
    }
  }

  const parts: PropertyCostPartInput[] = [];
  const installments: PropertyLoanInstallmentInput[] = [];
  const allPropertyInstallmentLinkedTxIds = new Set<Id>();
  const conflictingInstallmentLinkedTxIds = new Set<Id>();
  const mismatchedInstallmentLinkedTxIds = new Set<Id>();

  if (clippedPeriod !== null) {
    // 3. Load ALL linked_transaction_ids across loans in scope for deduplication & integrity
    const linkedTxRes = await tx.client.query<
      {
        linked_transaction_id: string;
        inst_total_minor: string;
        property_id: string | null;
        loan_currency: string;
        tx_amount_minor: string | null;
        tx_currency: string | null;
        tx_status: string | null;
        tx_voided_at: Date | string | null;
        tx_base_amount_minor: string | null;
        tx_base_currency: string | null;
      } & SnapshotJoinFields
    >(
      `SELECT
         ins.linked_transaction_id,
         ins.total_minor::text AS inst_total_minor,
         ln.property_id,
         ln.currency AS loan_currency,
         t.amount_minor::text AS tx_amount_minor,
         t.currency AS tx_currency,
         t.status AS tx_status,
         t.voided_at AS tx_voided_at,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = ins.workspace_id
        AND t.scope_id = ins.scope_id
        AND t.id = ins.linked_transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE ins.workspace_id = $1::uuid
         AND ins.scope_id = $2::uuid
         AND ins.linked_transaction_id IS NOT NULL`,
      [prop.workspace_id, prop.scope_id],
    );

    for (const r of linkedTxRes.rows) {
      if (r.property_id === prop.id) {
        allPropertyInstallmentLinkedTxIds.add(r.linked_transaction_id);
        const consistent = isInstallmentTxMonetarilyConsistent({
          installmentTotalMinor: assertPgBigInt(
            BigInt(r.inst_total_minor),
            "installments.total_minor",
          ),
          loanCurrency: normalizeCurrency(r.loan_currency),
          txAmountMinor: r.tx_amount_minor,
          txCurrency: r.tx_currency,
          txStatus: r.tx_status,
          txVoidedAt: r.tx_voided_at,
          txBaseAmountMinor: r.tx_base_amount_minor,
          txBaseCurrency: r.tx_base_currency,
          snapshot: r,
        });
        if (!consistent) {
          mismatchedInstallmentLinkedTxIds.add(r.linked_transaction_id);
        }
      } else {
        conflictingInstallmentLinkedTxIds.add(r.linked_transaction_id);
      }
    }

    // 4. Load actual loan installments in clipped period with frozen FX
    const instRes = await tx.client.query<
      {
        id: string;
        loan_id: string;
        paid_on: string;
        principal_minor: string;
        interest_minor: string;
        extra_minor: string;
        total_minor: string;
        linked_transaction_id: string | null;
        loan_currency: string;
        revision: string;
        tx_amount_minor: string | null;
        tx_currency: string | null;
        tx_base_amount_minor: string | null;
        tx_base_currency: string | null;
      } & SnapshotJoinFields
    >(
      `SELECT
         ins.id,
         ins.loan_id,
         to_char(ins.paid_on, 'YYYY-MM-DD') AS paid_on,
         ins.principal_minor::text AS principal_minor,
         ins.interest_minor::text AS interest_minor,
         ins.extra_minor::text AS extra_minor,
         ins.total_minor::text AS total_minor,
         ins.linked_transaction_id,
         ln.currency AS loan_currency,
         ins.revision::text AS revision,
         t.amount_minor::text AS tx_amount_minor,
         t.currency AS tx_currency,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = ins.workspace_id
        AND t.scope_id = ins.scope_id
        AND t.id = ins.linked_transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE ins.workspace_id = $1::uuid
         AND ins.scope_id = $2::uuid
         AND ln.property_id = $3::uuid
         AND ins.paid_on >= $4::date
         AND ins.paid_on < $5::date
       ORDER BY ins.paid_on ASC, ins.created_at ASC, ins.id ASC`,
      [
        prop.workspace_id,
        prop.scope_id,
        prop.id,
        clippedPeriod.from,
        clippedPeriod.to,
      ],
    );

    for (const row of instRes.rows) {
      const paidOn = assertIsoDay(row.paid_on);
      const srcCcy = normalizeCurrency(row.loan_currency);
      const rawPrincipal = assertPgBigInt(
        BigInt(row.principal_minor),
        "installments.principal_minor",
      );
      const rawInterest = assertPgBigInt(
        BigInt(row.interest_minor),
        "installments.interest_minor",
      );
      const rawExtra = assertPgBigInt(
        BigInt(row.extra_minor),
        "installments.extra_minor",
      );
      const rawTotal = assertPgBigInt(
        BigInt(row.total_minor),
        "installments.total_minor",
      );

      if (srcCcy === propCurrency) {
        installments.push({
          id: row.id,
          loanId: row.loan_id,
          paidOn,
          principalMinor: rawPrincipal,
          interestMinor: rawInterest,
          extraMinor: rawExtra,
          totalMinor: rawTotal,
          sourceCurrency: srcCcy,
          linkedTransactionId: row.linked_transaction_id,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else {
        const snapFx = resolveSnapshotFxForPair(row, srcCcy, propCurrency);
        const resolvedFx =
          snapFx ??
          (await resolveHistoricalFixingForDay(
            tx,
            srcCcy,
            propCurrency,
            paidOn,
            workspaceCountry,
            fxCache,
          ));

        if (!resolvedFx) {
          installments.push({
            id: row.id,
            loanId: row.loan_id,
            paidOn,
            principalMinor: null,
            interestMinor: null,
            extraMinor: null,
            totalMinor: null,
            sourceCurrency: srcCcy,
            linkedTransactionId: row.linked_transaction_id,
            fxMissing: true,
            revision: BigInt(row.revision).toString(10),
          });
        } else {
          recordAppliedFxRate(appliedFxRatesMap, resolvedFx);
          let convertedTotal = convertMoney(
            { minor: rawTotal, currency: srcCcy },
            resolvedFx.quote,
          ).minor;
          if (
            resolvedFx.kind === "frozen_snapshot" &&
            !resolvedFx.inverted &&
            row.tx_currency !== null &&
            normalizeCurrency(row.tx_currency) === srcCcy &&
            row.tx_base_currency !== null &&
            normalizeCurrency(row.tx_base_currency) === propCurrency &&
            row.tx_amount_minor !== null &&
            row.tx_base_amount_minor !== null
          ) {
            const rawTxAmt = BigInt(row.tx_amount_minor);
            const absTx = rawTxAmt < 0n ? -rawTxAmt : rawTxAmt;
            const rawTxBase = BigInt(row.tx_base_amount_minor);
            const absBase = rawTxBase < 0n ? -rawTxBase : rawTxBase;
            if (absTx === rawTotal && absBase > 0n) {
              convertedTotal = absBase;
            }
          }

          const [convPrincipal, convInterest, convExtra] =
            rawTotal === 0n
              ? [0n, 0n, 0n]
              : allocateLargestRemainder(convertedTotal, [
                  rawPrincipal,
                  rawInterest,
                  rawExtra,
                ]);

          installments.push({
            id: row.id,
            loanId: row.loan_id,
            paidOn,
            principalMinor: convPrincipal!,
            interestMinor: convInterest!,
            extraMinor: convExtra!,
            totalMinor: convertedTotal,
            sourceCurrency: srcCcy,
            linkedTransactionId: row.linked_transaction_id,
            fxMissing: false,
            revision: BigInt(row.revision).toString(10),
          });
        }
      }
    }

    // 5. Load ledger-sourced asset_cost_parts in clipped period with frozen FX
    type RawPropPartRow = {
      id: string;
      transaction_id: string;
      split_id: string | null;
      minor: string;
      kind: AssetCostKind;
      booked_on: string;
      currency: string;
      revision: string;
      tx_amount_minor: string;
      tx_base_amount_minor: string | null;
      tx_base_currency: string | null;
    } & SnapshotJoinFields;

    const partsRes = await tx.client.query<RawPropPartRow>(
      `SELECT
         acp.id,
         acp.transaction_id,
         acp.split_id,
         acp.minor::text AS minor,
         acp.kind,
         to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
         t.currency,
         acp.revision::text AS revision,
         t.amount_minor::text AS tx_amount_minor,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         fs.from_currency AS snap_from_currency,
         fs.to_currency AS snap_to_currency,
         fs.rate_n::text AS snap_rate_n,
         fs.rate_d::text AS snap_rate_d,
         to_char(fs.effective_day, 'YYYY-MM-DD') AS snap_effective_day,
         fs.source AS snap_source,
         fs.basis AS snap_basis
       FROM public.asset_cost_parts AS acp
       JOIN public.transactions AS t
         ON t.workspace_id = acp.workspace_id
        AND t.scope_id = acp.scope_id
        AND t.id = acp.transaction_id
       LEFT JOIN public.fx_snapshots AS fs
         ON fs.workspace_id = t.workspace_id
        AND fs.scope_id = t.scope_id
        AND fs.id = t.fx_snapshot_id
       WHERE acp.workspace_id = $1::uuid
         AND acp.scope_id = $2::uuid
         AND acp.asset_id = $3::uuid
         AND t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.booked_on >= $4::date
         AND t.booked_on < $5::date
       ORDER BY t.booked_on ASC, acp.created_at ASC, acp.id ASC`,
      [
        prop.workspace_id,
        prop.scope_id,
        prop.id,
        clippedPeriod.from,
        clippedPeriod.to,
      ],
    );

    const foreignPartsByTx = new Map<Id, RawPropPartRow[]>();
    for (const row of partsRes.rows) {
      const srcCcy = normalizeCurrency(row.currency);
      if (
        srcCcy === propCurrency ||
        allPropertyInstallmentLinkedTxIds.has(row.transaction_id) ||
        conflictingInstallmentLinkedTxIds.has(row.transaction_id)
      ) {
        continue;
      }
      const list = foreignPartsByTx.get(row.transaction_id);
      if (list) list.push(row);
      else foreignPartsByTx.set(row.transaction_id, [row]);
    }

    const foreignTxIds = [...foreignPartsByTx.keys()];
    const allPartsByForeignTx = new Map<
      Id,
      Array<{ readonly id: Id; readonly minor: bigint }>
    >();
    if (foreignTxIds.length > 0) {
      const allForeignPartsRes = await tx.client.query<{
        id: string;
        transaction_id: string;
        minor: string;
      }>(
        `SELECT id, transaction_id, minor::text AS minor
         FROM public.asset_cost_parts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = ANY($3::uuid[])
         ORDER BY transaction_id ASC, asset_id ASC, split_id ASC NULLS FIRST, id ASC`,
        [prop.workspace_id, prop.scope_id, foreignTxIds],
      );
      for (const r of allForeignPartsRes.rows) {
        const entry = {
          id: r.id,
          minor: assertPgBigInt(BigInt(r.minor), "asset_cost_parts.minor"),
        };
        const list = allPartsByForeignTx.get(r.transaction_id);
        if (list) list.push(entry);
        else allPartsByForeignTx.set(r.transaction_id, [entry]);
      }
    }

    const convertedPartMinorById = new Map<Id, bigint | null>();
    for (const [txId, txPartRows] of foreignPartsByTx.entries()) {
      const first = txPartRows[0]!;
      const day = assertIsoDay(first.booked_on);
      const srcCcy = normalizeCurrency(first.currency);
      const snapFx = resolveSnapshotFxForPair(first, srcCcy, propCurrency);
      const resolvedFx =
        snapFx ??
        (await resolveHistoricalFixingForDay(
          tx,
          srcCcy,
          propCurrency,
          day,
          workspaceCountry,
          fxCache,
        ));
      if (!resolvedFx) {
        for (const r of txPartRows) {
          convertedPartMinorById.set(r.id, null);
        }
        continue;
      }

      recordAppliedFxRate(appliedFxRatesMap, resolvedFx);
      const rawTxAmt = assertPgBigInt(
        BigInt(first.tx_amount_minor),
        "transactions.amount_minor",
      );
      const absTx = rawTxAmt < 0n ? -rawTxAmt : rawTxAmt;
      const allTxParts =
        allPartsByForeignTx.get(txId) ??
        txPartRows.map((r) => ({
          id: r.id,
          minor: assertPgBigInt(BigInt(r.minor), "asset_cost_parts.minor"),
        }));
      const allPartMinors = allTxParts.map((p) => p.minor);
      let allPartSum = 0n;
      for (const m of allPartMinors) allPartSum += m;

      const useFrozenBaseAmount =
        resolvedFx.kind === "frozen_snapshot" &&
        !resolvedFx.inverted &&
        first.tx_base_currency !== null &&
        normalizeCurrency(first.tx_base_currency) === propCurrency &&
        first.tx_base_amount_minor !== null;

      let txConvertedBase: bigint;
      if (useFrozenBaseAmount) {
        const rawBase = assertPgBigInt(
          BigInt(first.tx_base_amount_minor!),
          "transactions.base_amount_minor",
        );
        const absBase = rawBase < 0n ? -rawBase : rawBase;
        txConvertedBase =
          absBase > 0n
            ? absBase
            : convertMoney({ minor: absTx, currency: srcCcy }, resolvedFx.quote)
                .minor;
      } else {
        txConvertedBase = convertMoney(
          { minor: absTx, currency: srcCcy },
          resolvedFx.quote,
        ).minor;
      }

      const unallocated = absTx > allPartSum ? absTx - allPartSum : 0n;
      const weights =
        unallocated > 0n ? [...allPartMinors, unallocated] : allPartMinors;
      const allocated = allocateLargestRemainder(txConvertedBase, weights);
      for (let idx = 0; idx < allTxParts.length; idx += 1) {
        convertedPartMinorById.set(allTxParts[idx]!.id, allocated[idx]!);
      }
    }

    for (const row of partsRes.rows) {
      const day = assertIsoDay(row.booked_on);
      const srcCcy = normalizeCurrency(row.currency);
      const rawMinor = assertPgBigInt(
        BigInt(row.minor),
        "asset_cost_parts.minor",
      );
      if (srcCcy === propCurrency) {
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: rawMinor,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else if (
        allPropertyInstallmentLinkedTxIds.has(row.transaction_id) ||
        conflictingInstallmentLinkedTxIds.has(row.transaction_id)
      ) {
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: null,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: false,
          revision: BigInt(row.revision).toString(10),
        });
      } else {
        const convertedMinor = convertedPartMinorById.get(row.id) ?? null;
        parts.push({
          id: row.id,
          transactionId: row.transaction_id,
          splitId: row.split_id,
          day,
          minor: convertedMinor,
          sourceMinor: rawMinor,
          sourceCurrency: srcCcy,
          kind: row.kind,
          fxMissing: convertedMinor === null,
          revision: BigInt(row.revision).toString(10),
        });
      }
    }
  }

  const usagePeriodInputs: PropertyUsagePeriodInput[] = loadedMeta.usagePeriods.map(
    (p) => ({
      id: p.id,
      fromDay: p.fromDay,
      toDay: p.toDay,
      kind: p.kind,
      revision: p.revision,
    }),
  );
  const ownershipPeriodInputs: PropertyOwnershipPeriodInput[] =
    loadedMeta.ownershipPeriods.map((p) => ({
      id: p.id,
      fromDay: p.fromDay,
      toDay: p.toDay,
      shareN: BigInt(p.shareN),
      shareD: BigInt(p.shareD),
      revision: p.revision,
    }));

  const analysis = computePropertyCosts({
    period: requestedPeriod,
    asOf,
    currency: propCurrency,
    acquiredOn,
    disposedOn,
    areaMilliM2:
      loadedMeta.profile.areaMilliM2 !== null
        ? BigInt(loadedMeta.profile.areaMilliM2)
        : null,
    profileId: loadedMeta.profile.id,
    profileRevision: loadedMeta.profile.revision,
    usagePeriods: usagePeriodInputs,
    ownershipPeriods: ownershipPeriodInputs,
    parts,
    installments,
    outstandingLoans,
    allPropertyInstallmentLinkedTxIds,
    conflictingInstallmentLinkedTxIds,
    mismatchedInstallmentLinkedTxIds,
  });

  // 6. Load evidence links ONLY (projects with ProjectStatus, documents/invoices, warranties)
  //    These are strictly non-cost links (never added into PropertyCosts).
  const linkedProjects = await listAssetLinkedProjects(
    tx,
    { workspaceId: prop.workspace_id, scopeId: prop.scope_id },
    prop.id,
    asOf,
  );

  const docsRes = await tx.client.query<{
    id: string;
    doc_type: "receipt" | "invoice" | "bill";
    vendor_name: string | null;
    original_filename: string | null;
    captured_on: string | null;
    currency: string | null;
    total_minor: string | null;
    warranty_until: string | null;
    statutory_warranty_until: string | null;
  }>(
    `SELECT
       id, doc_type, vendor_name, original_filename,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency, total_minor::text AS total_minor,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     ORDER BY captured_on DESC NULLS LAST, created_at DESC, id DESC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );

  const warrantiesRes = await tx.client.query<{
    id: string;
    document_id: string;
    warranty_kind: "warranty" | "statutory";
    due_on: string;
    window_days: number;
    status: "active" | "acknowledged" | "cancelled";
  }>(
    `SELECT
       a.id, a.document_id, a.warranty_kind,
       to_char(a.due_on, 'YYYY-MM-DD') AS due_on,
       a.window_days, a.status
     FROM public.document_warranty_alerts AS a
     JOIN public.documents AS d
       ON d.workspace_id = a.workspace_id
      AND d.scope_id = a.scope_id
      AND d.id = a.document_id
      AND d.status = 'ready'
      AND d.deleted_at IS NULL
     WHERE a.workspace_id = $1::uuid
       AND a.scope_id = $2::uuid
       AND COALESCE(a.asset_id, d.asset_id) = $3::uuid
       AND a.status <> 'cancelled'
     ORDER BY a.due_on ASC, a.window_days ASC, a.id ASC`,
    [prop.workspace_id, prop.scope_id, prop.id],
  );

  const reportPeriod = analysis.clippedPeriod ?? requestedPeriod;
  const report: CalculationReport<PropertyCosts> = {
    value: analysis.costs,
    period: reportPeriod,
    currency: propCurrency,
    complete: analysis.complete,
    missing: [...analysis.missing],
    sources: [...analysis.sources],
    asOf,
    version: PROPERTY_COSTS_CALC_VERSION,
    assumptions: [...analysis.assumptions],
  };

  const serializeNullableBigInt = (v: bigint | null): string | null =>
    v !== null ? v.toString(10) : null;

  const dto: PropertyCostsResponseDto = {
    assetId: prop.id,
    assetName: prop.name,
    currency: propCurrency,
    acquiredOn,
    disposedOn,
    propertyRevision: BigInt(prop.revision).toString(10),
    requestedPeriod,
    clippedPeriod: analysis.clippedPeriod,
    profile: loadedMeta.profile,
    usagePeriods: [...loadedMeta.usagePeriods],
    ownershipPeriods: [...loadedMeta.ownershipPeriods],
    usageGaps: [...analysis.usageGaps],
    ownershipGaps: [...analysis.ownershipGaps],
    usageSummary: {
      ownDays: analysis.usageSummary.ownDays,
      rentDays: analysis.usageSummary.rentDays,
      vacantDays: analysis.usageSummary.vacantDays,
      gapDays: analysis.usageSummary.gapDays,
      operatingByUsage: {
        own: serializeNullableBigInt(analysis.usageSummary.operatingByUsage.own),
        rent: serializeNullableBigInt(analysis.usageSummary.operatingByUsage.rent),
        vacant: serializeNullableBigInt(
          analysis.usageSummary.operatingByUsage.vacant,
        ),
        unassigned: serializeNullableBigInt(
          analysis.usageSummary.operatingByUsage.unassigned,
        ),
      },
      capexByUsage: {
        own: serializeNullableBigInt(analysis.usageSummary.capexByUsage.own),
        rent: serializeNullableBigInt(analysis.usageSummary.capexByUsage.rent),
        vacant: serializeNullableBigInt(analysis.usageSummary.capexByUsage.vacant),
        unassigned: serializeNullableBigInt(
          analysis.usageSummary.capexByUsage.unassigned,
        ),
      },
    },
    report: {
      value: analysis.costs
        ? {
            operating: analysis.costs.operating.toString(10),
            capex: analysis.costs.capex.toString(10),
            perM2: analysis.costs.perM2
              ? {
                  n: analysis.costs.perM2.n.toString(10),
                  d: analysis.costs.perM2.d.toString(10),
                }
              : null,
            debtService: analysis.costs.debtService.toString(10),
            outstanding: analysis.costs.outstanding.toString(10),
          }
        : null,
      period: report.period,
      currency: propCurrency,
      complete: report.complete,
      missing: [...report.missing],
      sources: [...report.sources],
      asOf: report.asOf,
      version: report.version,
      assumptions: [...report.assumptions],
    },
    nullableCosts: {
      operating: serializeNullableBigInt(analysis.nullableCosts.operating),
      capex: serializeNullableBigInt(analysis.nullableCosts.capex),
      perM2: analysis.nullableCosts.perM2
        ? {
            n: analysis.nullableCosts.perM2.n.toString(10),
            d: analysis.nullableCosts.perM2.d.toString(10),
          }
        : null,
      debtService: serializeNullableBigInt(analysis.nullableCosts.debtService),
      outstanding: serializeNullableBigInt(analysis.nullableCosts.outstanding),
    },
    financingSummary: {
      installmentsTotalMinor: serializeNullableBigInt(
        analysis.installmentsTotalMinor,
      ),
      loanPrincipalMinor: serializeNullableBigInt(analysis.loanPrincipalMinor),
      loanInterestMinor: serializeNullableBigInt(analysis.loanInterestMinor),
      loanExtraMinor: serializeNullableBigInt(analysis.loanExtraMinor),
      financingFeesMinor: serializeNullableBigInt(analysis.financingFeesMinor),
      outstandingMinor: serializeNullableBigInt(analysis.nullableCosts.outstanding),
      activeLoansCount: loansRes.rows.length,
      deduplicatedInstallmentTransactions:
        analysis.deduplicatedInstallmentTransactions,
    },
    byCategory: analysis.byCategory.map((c) => ({
      category: c.category,
      group: c.group,
      totalMinor: serializeNullableBigInt(c.totalMinor),
      count: c.count,
      fxMissing: c.fxMissing,
    })),
    monthly: analysis.monthly.map((m) => ({
      month: m.month,
      operatingMinor: serializeNullableBigInt(m.operatingMinor),
      capexMinor: serializeNullableBigInt(m.capexMinor),
      debtServiceMinor: serializeNullableBigInt(m.debtServiceMinor),
      totalCashMinor: serializeNullableBigInt(m.totalCashMinor),
      fxMissing: m.fxMissing,
    })),
    annual: analysis.annual.map((y) => ({
      year: y.year,
      operatingMinor: serializeNullableBigInt(y.operatingMinor),
      capexMinor: serializeNullableBigInt(y.capexMinor),
      debtServiceMinor: serializeNullableBigInt(y.debtServiceMinor),
      totalCashMinor: serializeNullableBigInt(y.totalCashMinor),
      fxMissing: y.fxMissing,
    })),
    links: {
      projects: linkedProjects.map((p) => ({
        id: p.id,
        name: p.name,
        currency: p.currency,
        budgetMinor: p.budgetMinor.toString(10),
        status: p.status,
        excludeTypical: p.excludeTypical,
        spentMinor: p.projectStatus.spent.toString(10),
        remainingMinor: p.projectStatus.remaining.toString(10),
        estimateMinor: p.projectStatus.estimate.toString(10),
      })),
      documents: docsRes.rows.map((d) => ({
        id: d.id,
        docType: d.doc_type,
        vendorName: d.vendor_name,
        originalFilename: d.original_filename,
        capturedOn: d.captured_on ? assertIsoDay(d.captured_on) : null,
        currency: d.currency ? normalizeCurrency(d.currency) : null,
        totalMinor: d.total_minor,
        warrantyUntil: d.warranty_until ? assertIsoDay(d.warranty_until) : null,
        statutoryWarrantyUntil: d.statutory_warranty_until
          ? assertIsoDay(d.statutory_warranty_until)
          : null,
      })),
      warranties: warrantiesRes.rows.map((w) => ({
        id: w.id,
        documentId: w.document_id,
        warrantyKind: w.warranty_kind,
        dueOn: assertIsoDay(w.due_on),
        windowDays: w.window_days as 30 | 7,
        status: w.status,
      })),
    },
    appliedFxRates: [...appliedFxRatesMap.values()],
  };

  return { report, dto };
}

/**
 * Brief domain interface:
 * `getPropertyCosts(tx: Tx, assetId: Id, period: Period): Promise<CalculationReport<PropertyCosts>>`
 */
export async function getPropertyCosts(
  tx: Tx,
  assetId: Id,
  period: Period,
): Promise<CalculationReport<PropertyCosts>> {
  const evaluated = await evaluatePropertyCosts(tx, assetId, {
    from: assertIsoDay(period.from),
    to: assertIsoDay(period.to),
  });
  return evaluated.report;
}

export async function getPropertyCostsResponse(
  tx: Tx,
  assetId: Id,
  query: GetPropertyCostsQueryDto = {},
  options: { readonly now?: () => Instant } = {},
): Promise<PropertyCostsResponseDto> {
  const evaluated = await evaluatePropertyCosts(tx, assetId, query, options);
  return evaluated.dto;
}

export function registerPropertyCostRoutes(
  app: FastifyInstance,
  options: RegisterPropertyCostRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);

  registerV1Route<
    PropertyIdParamsDto,
    unknown,
    PutPropertyUsageBodyDto,
    PropertyUsageResponseDto
  >(app, {
    method: "PUT",
    path: "/assets/:id/usage",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: true,
    summary:
      "Update real-estate property profile (area, purchase fees, equity), non-overlapping usage periods (own/rent/vacant), and ownership share periods with parent property FOR UPDATE lock and optimistic revision check",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: PutPropertyUsageBodySchema,
    responseSchema: PropertyUsageResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { response, scope } = await putPropertyUsage(tx!, params.id, body);
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePropertyCostAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: PROPERTY_USAGE_UPDATE_AUDIT_ACTION,
          result: "success",
          scope,
        },
      );
      return { statusCode: 200, body: response };
    },
  });

  registerV1Route<
    PropertyIdParamsDto,
    GetPropertyCostsQueryDto,
    unknown,
    PropertyCostsResponseDto
  >(app, {
    method: "GET",
    path: "/assets/:id/costs",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "asset_costs",
    idempotent: false,
    summary:
      "Compute real-estate property operating costs, CAPEX (preserving renovations excluded from typical spend), exact operating cost per m², financing installments & outstanding debt, usage/ownership coverage gaps, and linked projects/documents/warranties",
    tags: ["assets", "investments"],
    paramsSchema: PropertyIdParamsSchema,
    querySchema: GetPropertyCostsQuerySchema,
    responseSchema: PropertyCostsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getPropertyCostsResponse(
          tx,
          params.id,
          query,
          options.now ? { now: options.now } : {},
        ),
      );
      return { statusCode: 200, body };
    },
  });
}
