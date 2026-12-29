import type { FastifyInstance } from "fastify";
import {
  BondCreatePositionBodySchema,
  type BondCreatePositionBodyDto,
  BondCreatePositionResponseSchema,
  type BondCreatePositionResponseDto,
  type BondFamilyDto,
  type BondIssueSeriesDto,
  BondListPositionsQuerySchema,
  type BondListPositionsQueryDto,
  BondListPositionsResponseSchema,
  type BondListPositionsResponseDto,
  BondListSeriesResponseSchema,
  type BondListSeriesResponseDto,
  type BondPositionDto,
  BondPositionIdParamsSchema,
  type BondPositionIdParamsDto,
  BondRedeemPositionBodySchema,
  type BondRedeemPositionBodyDto,
  BondRedeemPositionResponseSchema,
  type BondRedeemPositionResponseDto,
  BondSimulateBodySchema,
  type BondSimulateBodyDto,
  BondSimulateResponseSchema,
  type BondSimulateResponseDto,
  type BondValuationDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  type BondEngine,
  type BondIssueTerms,
  type BondValue,
  ConflictError,
  type Ctx,
  type Day,
  DomainError,
  type Id,
  NotFoundError,
  type Observation,
  type Scope,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { getPack } from "@tresorium/country-packs";
import "@tresorium/country-packs/pl";
import {
  computeEarlyRedemptionSettlementDay,
  getPlBondIssueTerms,
  listPlBondSeries,
  PL_BOND_ISSUE_TERMS,
  plBondValuationEngine,
} from "@tresorium/country-packs/pl/bonds";
import { assertScope, type ScopeDb, type Tx } from "@tresorium/db";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import { type AuditDb, AUDIT_ACTIONS } from "./audit.js";
import { readMacroSeriesFromDb } from "./macro.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterBondRoutesOptions {
  readonly workerPool?: ScopeDb;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly now?: () => number;
}

interface BondPositionRowDb {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly portfolio_id: Id | null;
  readonly series: string;
  readonly units: number;
  readonly bought_on: string;
  readonly redeemed_on: string | null;
  readonly early_redeemed: boolean;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPositionRow(row: BondPositionRowDb): BondPositionDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    series: row.series,
    units: Number(row.units),
    boughtOn: assertIsoDay(row.bought_on),
    redeemedOn: row.redeemed_on ? assertIsoDay(row.redeemed_on) : null,
    earlyRedeemed: Boolean(row.early_redeemed),
    notes: row.notes,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: String(row.revision),
  };
}

function mapIssueSeriesDto(terms: BondIssueTerms): BondIssueSeriesDto {
  return {
    series: terms.series,
    family: terms.family as BondFamilyDto,
    nominalMinor: terms.nominalMinor.toString(),
    currency: terms.currency,
    termMonths: terms.termMonths,
    periodMonths: terms.periodMonths,
    firstPeriodRateBps: terms.firstPeriodRateBps,
    indexKind: terms.indexKind,
    marginBps: terms.marginBps,
    minRateBps: terms.minRateBps,
    payoutMode: terms.payoutMode,
    earlyRedemption: {
      allowed: terms.earlyRedemption.allowed,
      forfeitInterest: terms.earlyRedemption.forfeitInterest ?? false,
      feeMinorPerUnit: terms.earlyRedemption.feeMinorPerUnit.toString(),
      minHoldDays: terms.earlyRedemption.minHoldDays ?? 7,
      cutoffDaysBeforeMaturity:
        terms.earlyRedemption.cutoffDaysBeforeMaturity ?? 20,
      settlementBusinessDays:
        terms.earlyRedemption.settlementBusinessDays ?? 5,
      capFeeAtAccrued: terms.earlyRedemption.capFeeAtAccrued ?? true,
    },
    saleStartOn: terms.saleStartOn,
    saleEndOn: terms.saleEndOn,
    sourceUrl: terms.sourceUrl,
    letterRef: terms.letterRef,
    version: terms.version,
  };
}

function mapBondValuationDto(value: BondValue): BondValuationDto {
  return {
    series: value.series,
    family: value.family as BondFamilyDto,
    units: value.units,
    principalMinor: value.principal.toString(),
    accruedMinor: value.accrued.toString(),
    paidMinor: value.paid.toString(),
    capitalizedMinor: value.capitalized.toString(),
    feeMinor: value.fee.toString(),
    redemptionMinor: value.redemption.toString(),
    netValueMinor: value.netValue.toString(),
    currentRateBps: value.currentRateBps,
    maturityOn: value.maturityOn,
    settlementOn: value.settlementOn ?? null,
    periods: value.periods.map((p) => ({
      index: p.index,
      startOn: p.startOn,
      endOn: p.endOn,
      rateBps: p.rateBps,
      baseMinorPerUnit: p.baseMinorPerUnit.toString(),
      accruedMinorPerUnit: p.accruedMinorPerUnit.toString(),
      payoutMinorPerUnit: p.payoutMinorPerUnit.toString(),
      capitalizedMinorPerUnit: p.capitalizedMinorPerUnit.toString(),
      accruedDays: p.accruedDays,
      periodDays: p.periodDays,
      rateFixDay: p.rateFixDay,
      macroPeriod: p.macroPeriod,
      macroPublishedAt: p.macroPublishedAt,
      status: p.status,
    })),
    sources: {
      series: value.sources.series,
      letterRef: value.sources.letterRef,
      sourceUrl: value.sources.sourceUrl,
      version: value.sources.version,
      macroSources: [...value.sources.macroSources],
    },
  };
}

function resolveCountryBondContext(country: string): {
  readonly engine: BondEngine;
  readonly macroCountry: string;
} {
  const normalized = country.trim().toLowerCase();
  const pack = getPack(normalized);
  if (pack?.bondValuationEngines[0]) {
    return {
      engine: pack.bondValuationEngines[0],
      macroCountry: normalized.toUpperCase(),
    };
  }
  return {
    engine: plBondValuationEngine,
    macroCountry: "PL",
  };
}

function resolveSettlementBusinessDaysSafe(series: string): number {
  try {
    return getPlBondIssueTerms(series).earlyRedemption.settlementBusinessDays ?? 5;
  } catch {
    return 5;
  }
}

function runBondEngineOrThrowValidation(
  engine: BondEngine,
  input: Parameters<BondEngine["run"]>[0],
): BondValue {
  try {
    return engine.run(input);
  } catch (err) {
    if (
      err instanceof NotFoundError &&
      (err.code === "UNKNOWN_BOND_SERIES" || err.code === "MISSING_MACRO")
    ) {
      throw new ValidationError(err.message, {
        code: err.code,
        cause: err,
      });
    }
    throw err;
  }
}

async function readWorkspaceCountryAndToday(
  tx: Tx,
  nowFn: () => number,
): Promise<{ readonly country: string; readonly today: Day }> {
  const res = await tx.client.query<{ country: string; timezone: string }>(
    `SELECT country, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  return {
    country: (row?.country ?? "PL").toUpperCase(),
    today: getTodayInTimeZone(row?.timezone ?? "Europe/Warsaw", new Date(nowFn())),
  };
}

export interface SyncIssueTermsCatalogOptions {
  readonly useWorkerRole?: boolean;
}

export async function syncIssueTermsCatalog(
  workerPool: ScopeDb,
  options: SyncIssueTermsCatalogOptions = {},
): Promise<void> {
  const useWorkerRole = options.useWorkerRole !== false;
  const client = await workerPool.connect();
  try {
    await client.query("BEGIN");
    if (useWorkerRole) {
      await client.query("SET LOCAL ROLE tresorium_worker");
    }
    for (const issue of PL_BOND_ISSUE_TERMS) {
      const termsJson = JSON.stringify({
        ...issue,
        nominalMinor: issue.nominalMinor.toString(),
        earlyRedemption: {
          ...issue.earlyRedemption,
          feeMinorPerUnit: issue.earlyRedemption.feeMinorPerUnit.toString(),
        },
      });
      await client.query(
        `INSERT INTO public.issue_terms (
           series, country, family, terms, source_url, letter_ref, version
         )
         VALUES ($1::text, $2::text, $3::text, $4::jsonb, $5::text, $6::text, $7::text)
         ON CONFLICT (series) DO UPDATE
         SET country = EXCLUDED.country,
             family = EXCLUDED.family,
             terms = EXCLUDED.terms,
             source_url = EXCLUDED.source_url,
             letter_ref = EXCLUDED.letter_ref,
             version = EXCLUDED.version`,
        [
          issue.series,
          (issue.country ?? "pl").toLowerCase(),
          issue.family,
          termsJson,
          issue.sourceUrl,
          issue.letterRef,
          issue.version,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function listWorkspaceBondPositions(
  tx: Tx,
  query: BondListPositionsQueryDto = {},
  nowFn: () => number = () => Date.now(),
): Promise<BondListPositionsResponseDto> {
  const { country, today } = await readWorkspaceCountryAndToday(tx, nowFn);
  const asOf = query.asOf ? assertIsoDay(query.asOf) : today;
  const redeemOnParam = query.redeemOn ? assertIsoDay(query.redeemOn) : null;
  const view = parseViewParam(query.view ?? "all");
  const scopeIds = await visibleScopes(tx, view);

  const posRes = await tx.client.query<BondPositionRowDb>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            portfolio_id, series, units, bought_on::text AS bought_on,
            redeemed_on::text AS redeemed_on, early_redeemed, notes,
            archived_at, created_at, revision::text AS revision
     FROM public.bond_positions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = ANY($1::uuid[])
       AND ($2::boolean OR archived_at IS NULL)
     ORDER BY bought_on ASC, created_at ASC, id ASC`,
    [scopeIds, Boolean(query.includeArchived)],
  );

  const { engine, macroCountry } = resolveCountryBondContext(country);
  let macroObservations: readonly Observation[] = [];
  if (posRes.rows.length > 0) {
    const macroAsOf =
      redeemOnParam && redeemOnParam > asOf ? redeemOnParam : asOf;
    macroObservations = await readMacroSeriesFromDb(tx.client, {
      country: macroCountry,
      asOf: macroAsOf,
    });
  }
  const positions = posRes.rows.map((row) => {
    const position = mapPositionRow(row);
    const effectiveAsOf =
      position.redeemedOn && asOf > position.redeemedOn
        ? position.redeemedOn
        : asOf;
    const effectiveRedeemOn =
      redeemOnParam ??
      (position.redeemedOn &&
      position.earlyRedeemed &&
      effectiveAsOf >= position.redeemedOn
        ? position.redeemedOn
        : null);

    if ((effectiveRedeemOn ?? effectiveAsOf) < position.boughtOn) {
      return {
        position,
        valuation: null,
        valuationError: null,
      };
    }

    try {
      const valued = engine.run({
        series: position.series,
        units: position.units,
        boughtOn: position.boughtOn,
        asOf: effectiveAsOf,
        ...(effectiveRedeemOn ? { redeemOn: effectiveRedeemOn } : {}),
        macroObservations,
      });
      return {
        position,
        valuation: mapBondValuationDto(valued),
        valuationError: null,
      };
    } catch (err) {
      if (err instanceof DomainError) {
        return {
          position,
          valuation: null,
          valuationError: {
            code: err.code,
            message: err.message,
          },
        };
      }
      throw err;
    }
  });

  return {
    asOf,
    positions,
  };
}

export async function simulateWorkspaceBondValuation(
  tx: Tx,
  body: BondSimulateBodyDto,
  nowFn: () => number = () => Date.now(),
): Promise<BondSimulateResponseDto> {
  const { country, today } = await readWorkspaceCountryAndToday(tx, nowFn);
  const { engine, macroCountry } = resolveCountryBondContext(country);
  const boughtOn = assertIsoDay(body.boughtOn);
  const asOf = body.asOf ? assertIsoDay(body.asOf) : today;
  const redeemOn = body.redeemOn ? assertIsoDay(body.redeemOn) : null;
  const requestOn = body.requestOn ? assertIsoDay(body.requestOn) : null;
  const estimatedSettlement =
    redeemOn ??
    (requestOn
      ? computeEarlyRedemptionSettlementDay(
          requestOn,
          resolveSettlementBusinessDaysSafe(body.series),
        )
      : null);
  const macroAsOf =
    estimatedSettlement && estimatedSettlement > asOf
      ? estimatedSettlement
      : asOf;

  const macroObservations = await readMacroSeriesFromDb(tx.client, {
    country: macroCountry,
    asOf: macroAsOf,
  });

  const valuation = runBondEngineOrThrowValidation(engine, {
    series: body.series.trim().toUpperCase(),
    units: body.units,
    boughtOn,
    asOf,
    ...(redeemOn ? { redeemOn } : {}),
    ...(requestOn ? { requestOn } : {}),
    macroObservations,
  });

  return {
    valuation: mapBondValuationDto(valuation),
  };
}

export interface CreateBondPositionOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly now?: () => number;
}

export async function validateBondSeriesForWorkspace(
  tx: Tx,
  params: {
    readonly series: string;
    readonly units: number;
    readonly boughtOn: Day;
  },
  nowFn: () => number = () => Date.now(),
): Promise<{ readonly normalizedSeries: string; readonly valuation: BondValuationDto }> {
  const { country } = await readWorkspaceCountryAndToday(tx, nowFn);
  const { engine } = resolveCountryBondContext(country);
  const normalizedSeries = params.series.trim().toUpperCase();
  const boughtOn = assertIsoDay(params.boughtOn);
  const valuation = runBondEngineOrThrowValidation(engine, {
    series: normalizedSeries,
    units: params.units,
    boughtOn,
    asOf: boughtOn,
    macroObservations: [],
  });
  return {
    normalizedSeries,
    valuation: mapBondValuationDto(valuation),
  };
}

export async function createBondPosition(
  tx: Tx,
  ctx: Ctx,
  body: BondCreatePositionBodyDto,
  options: CreateBondPositionOptions = {},
): Promise<BondCreatePositionResponseDto> {
  await assertInvestmentsModuleEnabled(tx);
  await assertWriterRole(tx);
  if (body.notes) {
    assertNoCardSecretsInText(body.notes, "notes");
  }

  const nowFn = options.now ?? (() => Date.now());
  const { country } = await readWorkspaceCountryAndToday(tx, nowFn);
  const { engine } = resolveCountryBondContext(country);
  const normalizedSeries = body.series.trim().toUpperCase();
  const boughtOn = assertIsoDay(body.boughtOn);
  const valuation = runBondEngineOrThrowValidation(engine, {
    series: normalizedSeries,
    units: body.units,
    boughtOn,
    asOf: boughtOn,
    macroObservations: [],
  });

  const targetScope: Scope = await resolveTargetScope(
    tx,
    ctx,
    body.visibility ?? "shared",
  );

  if (body.portfolioId) {
    const pfRes = await tx.client.query<{ id: Id }>(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [targetScope.workspace_id, targetScope.scope_id, body.portfolioId],
    );
    if (pfRes.rows.length === 0) {
      throw new NotFoundError(
        "Target portfolio not found in resolved scope",
        { code: "PORTFOLIO_NOT_FOUND" },
      );
    }
  }

  const insertRes = await tx.client.query<BondPositionRowDb>(
    `INSERT INTO public.bond_positions (
       workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, series, units, bought_on, notes, revision
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::text, $7::integer, $8::date, $9::text, 1)
     RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
               portfolio_id, series, units, bought_on::text AS bought_on,
               redeemed_on::text AS redeemed_on, early_redeemed, notes,
               archived_at, created_at, revision::text AS revision`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      body.portfolioId ?? null,
      normalizedSeries,
      body.units,
      boughtOn,
      body.notes ?? null,
    ],
  );
  const row = insertRes.rows[0]!;

  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  schedulePortfolioAudit(
    tx,
    {
      ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      auditEnabled,
      auditIp: options.auditIp ?? null,
      auditUserAgent: options.auditUserAgent ?? null,
    },
    {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.BOND_POSITION_CREATE,
      result: "success",
      scope: targetScope,
    },
  );

  return {
    position: mapPositionRow(row),
    valuation: mapBondValuationDto(valuation),
  };
}

export function registerBondRoutes(
  app: FastifyInstance,
  options: RegisterBondRoutesOptions = {},
): void {
  const now = options.now ?? (() => Date.now());
  const auditEnabled = options.auditEnabled ?? true;
  let catalogSynced = false;
  let catalogSyncInFlight: Promise<void> | null = null;

  const ensureCatalogSeeded = async (): Promise<void> => {
    if (catalogSynced || !options.workerPool) return;
    if (!catalogSyncInFlight) {
      catalogSyncInFlight = syncIssueTermsCatalog(options.workerPool)
        .then(() => {
          catalogSynced = true;
        })
        .finally(() => {
          catalogSyncInFlight = null;
        });
    }
    await catalogSyncInFlight;
  };

  registerV1Route<unknown, unknown, unknown, BondListSeriesResponseDto>(app, {
    method: "GET",
    path: "/bonds/series",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "List verified Polish retail Treasury bond series terms across all 8 families (OTS, ROR, DOR, TOS, COI, EDO, ROS, ROD)",
    tags: ["investments"],
    responseSchema: BondListSeriesResponseSchema,
    prepare: async () => {
      await ensureCatalogSeeded();
    },
    handler: async ({ withScope }) => {
      return await withScope(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const series = listPlBondSeries().map(mapIssueSeriesDto);
        return {
          statusCode: 200,
          body: { series },
        };
      });
    },
  });

  registerV1Route<
    unknown,
    BondListPositionsQueryDto,
    unknown,
    BondListPositionsResponseDto
  >(app, {
    method: "GET",
    path: "/bonds/positions",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "List RLS-visible Treasury bond positions with live per-series accrued, paid, capitalized, fee, and redemption valuations",
    tags: ["investments"],
    querySchema: BondListPositionsQuerySchema,
    responseSchema: BondListPositionsResponseSchema,
    handler: async ({ query, withScope }) => {
      return await withScope(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const body = await listWorkspaceBondPositions(tx, query, now);
        return {
          statusCode: 200,
          body,
        };
      });
    },
  });

  registerV1Route<
    unknown,
    unknown,
    BondCreatePositionBodyDto,
    BondCreatePositionResponseDto
  >(app, {
    method: "POST",
    path: "/bonds/positions",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record a new Treasury bond position validating explicit issue terms (rejecting unknown series with 422 UNKNOWN_BOND_SERIES)",
    tags: ["investments"],
    bodySchema: BondCreatePositionBodySchema,
    responseSchema: BondCreatePositionResponseSchema,
    prepare: async () => {
      await ensureCatalogSeeded();
    },
    handler: async ({ request, ctx, body, tx }) => {
      const reqMeta = getRequestAuditMeta(request);
      const result = await createBondPosition(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        auditEnabled,
        auditIp: reqMeta.auditIp,
        auditUserAgent: reqMeta.auditUserAgent,
        now,
      });
      return {
        statusCode: 201,
        body: result,
      };
    },
  });

  registerV1Route<
    BondPositionIdParamsDto,
    unknown,
    BondRedeemPositionBodyDto,
    BondRedeemPositionResponseDto
  >(app, {
    method: "POST",
    path: "/bonds/positions/:id/redeem",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Redeem an active Treasury bond position (early or at maturity) honoring issue terms, hold windows, and capped early-redemption fees",
    tags: ["investments"],
    paramsSchema: BondPositionIdParamsSchema,
    bodySchema: BondRedeemPositionBodySchema,
    responseSchema: BondRedeemPositionResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      await assertInvestmentsModuleEnabled(tx!);
      await assertWriterRole(tx!);
      const scopeIds = await visibleScopes(tx!, "all");

      const existingRes = await tx!.client.query<BondPositionRowDb>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                portfolio_id, series, units, bought_on::text AS bought_on,
                redeemed_on::text AS redeemed_on, early_redeemed, notes,
                archived_at, created_at, revision::text AS revision
         FROM public.bond_positions
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND scope_id = ANY($1::uuid[])
           AND id = $2::uuid
         LIMIT 1
         FOR UPDATE`,
        [scopeIds, params.id],
      );
      const existing = existingRes.rows[0];
      if (!existing || existing.archived_at !== null) {
        throw new NotFoundError("Bond position not found", {
          code: "BOND_POSITION_NOT_FOUND",
        });
      }

      const targetScope: Scope = {
        workspace_id: existing.workspace_id,
        scope_id: existing.scope_id,
        owner_user_id: existing.owner_user_id,
        visibility: existing.visibility,
      };
      await assertScope(tx!, targetScope);

      if (existing.redeemed_on !== null) {
        throw new ConflictError("Bond position has already been redeemed", {
          code: "BOND_ALREADY_REDEEMED",
        });
      }

      const { country } = await readWorkspaceCountryAndToday(tx!, now);
      const { engine, macroCountry } = resolveCountryBondContext(country);
      const explicitRedeemOn = body.redeemOn ? assertIsoDay(body.redeemOn) : null;
      const requestOn = body.requestOn ? assertIsoDay(body.requestOn) : null;
      const macroAsOf =
        explicitRedeemOn ??
        computeEarlyRedemptionSettlementDay(
          requestOn!,
          resolveSettlementBusinessDaysSafe(existing.series),
        );
      const macroObservations = await readMacroSeriesFromDb(tx!.client, {
        country: macroCountry,
        asOf: macroAsOf,
      });

      const valuation = runBondEngineOrThrowValidation(engine, {
        series: existing.series,
        units: Number(existing.units),
        boughtOn: assertIsoDay(existing.bought_on),
        asOf: macroAsOf,
        ...(explicitRedeemOn ? { redeemOn: explicitRedeemOn } : {}),
        ...(requestOn ? { requestOn } : {}),
        macroObservations,
      });

      const effectiveRedeemOn =
        valuation.settlementOn ?? explicitRedeemOn ?? macroAsOf;
      const isEarly = effectiveRedeemOn < valuation.maturityOn;
      if (isEarly && body.earlyRedeemed === false) {
        throw new ValidationError(
          `Redemption on ${effectiveRedeemOn} precedes maturity (${valuation.maturityOn}) and requires earlyRedeemed=true`,
          { code: "INVALID_REDEMPTION_FLAG" },
        );
      }

      const updatedRes = await tx!.client.query<BondPositionRowDb>(
        `UPDATE public.bond_positions
         SET redeemed_on = $1::date,
             early_redeemed = $2::boolean,
             revision = revision + 1
         WHERE workspace_id = $3::uuid
           AND scope_id = $4::uuid
           AND id = $5::uuid
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   portfolio_id, series, units, bought_on::text AS bought_on,
                   redeemed_on::text AS redeemed_on, early_redeemed, notes,
                   archived_at, created_at, revision::text AS revision`,
        [
          effectiveRedeemOn,
          isEarly,
          existing.workspace_id,
          existing.scope_id,
          existing.id,
        ],
      );
      const updated = updatedRes.rows[0]!;

      const reqMeta = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          auditDb: options.auditDb,
          auditEnabled,
          auditIp: reqMeta.auditIp,
          auditUserAgent: reqMeta.auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.BOND_POSITION_REDEEM,
          result: "success",
          scope: targetScope,
        },
      );

      return {
        statusCode: 200,
        body: {
          position: mapPositionRow(updated),
          valuation: mapBondValuationDto(valuation),
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    BondSimulateBodyDto,
    BondSimulateResponseDto
  >(app, {
    method: "POST",
    path: "/bonds/simulate",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "Simulate accrued, paid, capitalized, early-redemption fee, and net payout for any supported Treasury bond series",
    tags: ["investments"],
    bodySchema: BondSimulateBodySchema,
    responseSchema: BondSimulateResponseSchema,
    handler: async ({ body, withScope }) => {
      return await withScope(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const result = await simulateWorkspaceBondValuation(tx, body, now);
        return {
          statusCode: 200,
          body: result,
        };
      });
    },
  });
}
