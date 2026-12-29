import crypto from "node:crypto";
import {
  BrokerCommitBodySchema,
  BrokerConnectionIdParamsSchema,
  BrokerDiffResponseSchema,
} from "@tresorium/contracts";
import {
  assertReadOnly,
  type BrokerDiff,
  type BrokerEvent,
  type BrokerPage,
  type BrokerSyncProvider,
  ConflictError,
  type Ctx,
  type Day,
  detectMissingBasisFromObservations,
  type ExistingLedgerTrade,
  ForbiddenError,
  type Id,
  matchBrokerFillEvent,
  NotFoundError,
  type PositionObservation,
  type PriorExternalLink,
  record,
  recordDividend,
  type ScaledQuantity,
  supersedeTrade,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { openBrokerCredential } from "./brokerConnections.js";
import { registerV1Route } from "./routes.js";
import type { KekKeyring } from "./vault.js";

export interface ApplyBrokerPageOptions {
  readonly brokerAccountId?: Id;
  readonly observations?: readonly PositionObservation[];
  readonly recordCoverage?: boolean;
}

export interface RegisterBrokerEventRoutesOptions {
  readonly keyring?: KekKeyring;
  readonly providers?: ReadonlyMap<string, BrokerSyncProvider>;
}

interface ActiveTradeRow {
  id: string;
  instrument_id: string | null;
  kind: string;
  occurred_at: Date | string;
  qty_atoms: string | null;
  qty_scale: number | null;
  gross_minor: string | null;
  gross_currency: string | null;
  fee_minor: string | null;
  fee_currency: string | null;
  external_id: string | null;
  version: number;
  linked_transaction_id: string | null;
}

interface PriorBrokerEventRow {
  broker_account_id: string;
  external_id: string;
  version: number;
  trade_id: string | null;
  source_digest: string;
}

function digestEvent(event: BrokerEvent): string {
  const trade = event.trade
    ? {
        instrumentId:
          event.trade.instrument &&
          typeof event.trade.instrument === "object" &&
          "id" in event.trade.instrument
            ? event.trade.instrument.id
            : null,
        kind: event.trade.kind,
        occurredAt: event.trade.occurredAt,
        taxDay: event.trade.taxDay ?? null,
        quantity: event.trade.quantity
          ? {
              atoms: event.trade.quantity.atoms.toString(),
              scale: event.trade.quantity.scale,
            }
          : null,
        gross: event.trade.gross
          ? {
              minor: event.trade.gross.minor.toString(),
              currency: event.trade.gross.currency,
            }
          : null,
        fee: event.trade.fee
          ? {
              minor: event.trade.fee.minor.toString(),
              currency: event.trade.fee.currency,
            }
          : null,
      }
    : null;

  const cash = event.cash
    ? {
        minor: event.cash.minor.toString(),
        currency: event.cash.currency,
      }
    : null;

  const withheld = event.withheld
    ? {
        minor: event.withheld.minor.toString(),
        currency: event.withheld.currency,
      }
    : null;

  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        externalId: event.externalId,
        version: event.version,
        kind: event.kind,
        at: event.at,
        trade,
        cash,
        withheld,
        fee: event.fee
          ? {
              asset: event.fee.asset,
              atoms: event.fee.qty.atoms.toString(),
              scale: event.fee.qty.scale,
            }
          : null,
      }),
    )
    .digest("hex");
}

async function loadActiveTradesForPortfolio(
  tx: Tx,
  portfolioId: Id,
): Promise<ExistingLedgerTrade[]> {
  const res = await tx.client.query<ActiveTradeRow>(
    `SELECT id, instrument_id, kind, occurred_at,
            qty_atoms::text AS qty_atoms, qty_scale,
            gross_minor::text AS gross_minor, gross_currency,
            fee_minor::text AS fee_minor, fee_currency,
            external_id, version, linked_transaction_id
     FROM public.trades
     WHERE portfolio_id = $1::uuid
       AND status = 'active'
     ORDER BY occurred_at ASC, sequence ASC, id ASC`,
    [portfolioId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    instrumentId: r.instrument_id,
    kind: r.kind,
    occurredAt:
      r.occurred_at instanceof Date
        ? r.occurred_at.toISOString()
        : new Date(r.occurred_at).toISOString(),
    qtyAtoms: r.qty_atoms !== null ? BigInt(r.qty_atoms) : null,
    qtyScale: r.qty_scale,
    grossMinor: r.gross_minor !== null ? BigInt(r.gross_minor) : null,
    grossCurrency: r.gross_currency,
    feeMinor: r.fee_minor !== null ? BigInt(r.fee_minor) : null,
    feeCurrency: r.fee_currency,
    externalId: r.external_id,
    version: r.version,
    linkedTransactionId: r.linked_transaction_id,
  }));
}

interface PriorEventState {
  readonly claimedTradeIds: Set<Id>;
  readonly otherAccountTradeIds: Set<Id>;
  readonly priorByExternalId: Map<string, PriorExternalLink>;
  readonly seenExactDigest: Map<string, string>;
}

async function loadPriorBrokerEventState(
  tx: Tx,
  portfolioId: Id,
  brokerAccountId?: Id,
): Promise<PriorEventState> {
  const claimedTradeIds = new Set<Id>();
  const otherAccountTradeIds = new Set<Id>();
  const priorByExternalId = new Map<string, PriorExternalLink>();
  const seenExactDigest = new Map<string, string>();

  const res = await tx.client.query<PriorBrokerEventRow>(
    `SELECT be.broker_account_id, be.external_id, be.version, be.trade_id, be.source_digest
     FROM public.broker_events be
     INNER JOIN public.broker_accounts ba
       ON ba.id = be.broker_account_id
     WHERE ba.portfolio_id = $1::uuid
     ORDER BY be.version ASC, be.created_at ASC`,
    [portfolioId],
  );

  for (const row of res.rows) {
    if (row.trade_id) {
      claimedTradeIds.add(row.trade_id);
      if (brokerAccountId && row.broker_account_id !== brokerAccountId) {
        otherAccountTradeIds.add(row.trade_id);
      }
    }
    if (brokerAccountId && row.broker_account_id === brokerAccountId) {
      seenExactDigest.set(`${row.external_id}:${row.version}`, row.source_digest);
      if (row.trade_id) {
        const prev = priorByExternalId.get(row.external_id);
        if (!prev || row.version >= prev.version) {
          priorByExternalId.set(row.external_id, {
            tradeId: row.trade_id,
            version: row.version,
          });
        }
      }
    }
  }

  return {
    claimedTradeIds,
    otherAccountTradeIds,
    priorByExternalId,
    seenExactDigest,
  };
}

async function computeLedgerHoldingsMap(
  tx: Tx,
  portfolioId: Id,
): Promise<Map<Id, ScaledQuantity>> {
  const res = await tx.client.query<{
    instrument_id: string;
    kind: string;
    qty_atoms: string;
    qty_scale: number;
  }>(
    `SELECT instrument_id, kind, qty_atoms::text AS qty_atoms, qty_scale
     FROM public.trades
     WHERE portfolio_id = $1::uuid
       AND status = 'active'
       AND instrument_id IS NOT NULL
       AND qty_atoms IS NOT NULL
       AND qty_scale IS NOT NULL`,
    [portfolioId],
  );
  const holdings = new Map<Id, ScaledQuantity>();
  for (const r of res.rows) {
    const sign =
      r.kind === "buy" || r.kind === "transfer_in" || r.kind === "split"
        ? 1n
        : r.kind === "sell" || r.kind === "transfer_out"
          ? -1n
          : 0n;
    if (sign === 0n) continue;
    const atoms = BigInt(r.qty_atoms) * sign;
    const prev = holdings.get(r.instrument_id);
    if (!prev) {
      holdings.set(r.instrument_id, { atoms, scale: r.qty_scale });
    } else {
      const maxScale = Math.max(prev.scale, r.qty_scale);
      const prevNorm = prev.atoms * 10n ** BigInt(maxScale - prev.scale);
      const curNorm = atoms * 10n ** BigInt(maxScale - r.qty_scale);
      holdings.set(r.instrument_id, { atoms: prevNorm + curNorm, scale: maxScale });
    }
  }
  return holdings;
}

async function resolveInstrumentForBrokerEvent(
  tx: Tx,
  ev: BrokerEvent,
): Promise<BrokerEvent> {
  const trade = ev.trade;
  if (!trade || !trade.instrument || typeof trade.instrument !== "object") {
    return ev;
  }
  const inst = trade.instrument as {
    id?: string;
    symbol?: string;
    currency?: string;
  };
  if (
    typeof inst.id === "string" &&
    inst.id.length > 0 &&
    inst.id !== "00000000-0000-4000-8000-000000000000"
  ) {
    return ev;
  }
  const sym = inst.symbol?.trim().toUpperCase();
  const ccy = inst.currency?.trim().toUpperCase();
  if (!sym) return ev;

  const res = await tx.client.query<{ id: string; symbol: string; currency: string }>(
    `SELECT id, symbol, currency
     FROM public.instruments
     WHERE upper(symbol) = $1
       AND ($2::text IS NULL OR upper(currency) = $2)
     ORDER BY created_at ASC
     LIMIT 1`,
    [sym, ccy ?? null],
  );
  const found = res.rows[0];
  if (!found) return ev;

  return {
    ...ev,
    trade: {
      ...trade,
      instrument: {
        id: found.id,
        symbol: found.symbol,
        currency: found.currency,
      },
    },
  };
}

export async function compareBrokerPage(
  tx: Tx,
  portfolioId: Id,
  page: BrokerPage,
  options: ApplyBrokerPageOptions = {},
): Promise<BrokerDiff> {
  const existing = await loadActiveTradesForPortfolio(tx, portfolioId);
  const prior = await loadPriorBrokerEventState(
    tx,
    portfolioId,
    options.brokerAccountId,
  );

  let added = 0;
  let linked = 0;
  let revised = 0;
  const unresolved: string[] = [];

  for (const rawEv of page.rows) {
    const ev = await resolveInstrumentForBrokerEvent(tx, rawEv);
    const evDigest = digestEvent(ev);
    const seenDigest = prior.seenExactDigest.get(`${ev.externalId}:${ev.version}`);
    if (seenDigest !== undefined) {
      if (seenDigest !== evDigest) {
        unresolved.push(`${ev.externalId}:DIGEST_MISMATCH`);
      }
      continue;
    }

    if (ev.kind === "fill") {
      const match = matchBrokerFillEvent(ev, existing, prior.claimedTradeIds, {
        ...(prior.priorByExternalId.has(ev.externalId)
          ? { priorExternalLink: prior.priorByExternalId.get(ev.externalId)! }
          : {}),
        otherAccountTradeIds: prior.otherAccountTradeIds,
      });
      if (match.action === "add") {
        added++;
      } else if (match.action === "link") {
        linked++;
        prior.claimedTradeIds.add(match.tradeId);
      } else if (match.action === "revise") {
        revised++;
      } else if (match.action === "unresolved") {
        unresolved.push(`${ev.externalId}:${match.reason}`);
      }
    } else if (ev.kind === "dividend" && ev.cash) {
      added++;
    } else if (ev.kind === "unsupported") {
      unresolved.push(`${ev.externalId}:UNSUPPORTED`);
    }
  }

  let basisMissing: Id[] = [];
  if (options.observations && options.observations.length > 0) {
    const ledgerHoldings = await computeLedgerHoldingsMap(tx, portfolioId);
    basisMissing = detectMissingBasisFromObservations(
      options.observations,
      ledgerHoldings,
    );
  }

  return {
    added,
    linked,
    revised,
    unresolved,
    basisMissing,
  };
}

export async function applyBrokerPage(
  tx: Tx,
  portfolioId: Id,
  page: BrokerPage,
  options: ApplyBrokerPageOptions = {},
): Promise<BrokerDiff> {
  // 1. Lock portfolio row FOR UPDATE (preserves strict portfolios -> trades lock order)
  const portRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id
     FROM public.portfolios
     WHERE id = $1::uuid
     FOR UPDATE`,
    [portfolioId],
  );
  const port = portRes.rows[0];
  if (!port) {
    throw new NotFoundError("Portfolio not found");
  }

  const existing = await loadActiveTradesForPortfolio(tx, portfolioId);
  const prior = await loadPriorBrokerEventState(
    tx,
    portfolioId,
    options.brokerAccountId,
  );

  let added = 0;
  let linked = 0;
  let revised = 0;
  const unresolved: string[] = [];

  const recordBrokerEventRow = async (
    ev: BrokerEvent,
    tradeId: Id | null,
    dividendId: Id | null,
    state: string,
    evDigest: string,
  ): Promise<void> => {
    if (!options.brokerAccountId) return;
    await tx.client.query(
      `INSERT INTO public.broker_events (
         workspace_id, scope_id, owner_user_id, visibility,
         broker_account_id, external_id, version, kind, occurred_at,
         trade_id, dividend_id, fee_asset, fee_atoms, fee_scale, source_digest, state
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::uuid, $5, $6, $7, $8::timestamptz,
         $9::uuid, $10::uuid, $11, $12::numeric, $13::smallint, $14, $15
       )
       ON CONFLICT (workspace_id, broker_account_id, external_id, version) DO NOTHING`,
      [
        port.workspace_id,
        port.scope_id,
        port.owner_user_id,
        options.brokerAccountId,
        ev.externalId,
        ev.version,
        ev.kind,
        ev.at,
        tradeId,
        dividendId,
        ev.fee ? ev.fee.asset : null,
        ev.fee ? ev.fee.qty.atoms.toString() : null,
        ev.fee ? ev.fee.qty.scale : null,
        evDigest,
        state,
      ],
    );
    prior.seenExactDigest.set(`${ev.externalId}:${ev.version}`, evDigest);
    if (tradeId) {
      prior.claimedTradeIds.add(tradeId);
      prior.priorByExternalId.set(ev.externalId, {
        tradeId,
        version: ev.version,
      });
    }
  };

  for (const rawEv of page.rows) {
    const ev = await resolveInstrumentForBrokerEvent(tx, rawEv);
    const evDigest = digestEvent(ev);
    const seenDigest = prior.seenExactDigest.get(`${ev.externalId}:${ev.version}`);
    if (seenDigest !== undefined) {
      if (seenDigest !== evDigest) {
        unresolved.push(`${ev.externalId}:DIGEST_MISMATCH`);
      }
      continue;
    }

    if (ev.kind === "fill" && ev.trade) {
      const resolvedInstId =
        ev.trade.instrument &&
        typeof ev.trade.instrument === "object" &&
        "id" in ev.trade.instrument &&
        typeof ev.trade.instrument.id === "string" &&
        ev.trade.instrument.id !== "00000000-0000-4000-8000-000000000000"
          ? ev.trade.instrument.id
          : null;
      if (!resolvedInstId) {
        unresolved.push(`${ev.externalId}:UNRESOLVED_INSTRUMENT`);
        await recordBrokerEventRow(ev, null, null, "unresolved", evDigest);
        continue;
      }
      const match = matchBrokerFillEvent(ev, existing, prior.claimedTradeIds, {
        ...(prior.priorByExternalId.has(ev.externalId)
          ? { priorExternalLink: prior.priorByExternalId.get(ev.externalId)! }
          : {}),
        otherAccountTradeIds: prior.otherAccountTradeIds,
      });
      if (match.action === "noop") {
        await recordBrokerEventRow(ev, match.tradeId, null, "linked", evDigest);
      } else if (match.action === "link") {
        linked++;
        await recordBrokerEventRow(ev, match.tradeId, null, "linked", evDigest);
      } else if (match.action === "add") {
        const newTradeId = await record(tx, {
          ...ev.trade,
          portfolioId,
          externalId: ev.externalId,
        });
        added++;
        const instId =
          ev.trade.instrument &&
          typeof ev.trade.instrument === "object" &&
          "id" in ev.trade.instrument &&
          typeof ev.trade.instrument.id === "string"
            ? ev.trade.instrument.id
            : null;
        existing.push({
          id: newTradeId,
          instrumentId: instId,
          kind: ev.trade.kind,
          occurredAt: ev.trade.occurredAt,
          qtyAtoms: ev.trade.quantity?.atoms ?? null,
          qtyScale: ev.trade.quantity?.scale ?? null,
          grossMinor: ev.trade.gross?.minor ?? null,
          grossCurrency: ev.trade.gross?.currency ?? null,
          feeMinor: ev.trade.fee?.minor ?? null,
          feeCurrency: ev.trade.fee?.currency ?? null,
          externalId: ev.externalId,
          version: 1,
          linkedTransactionId: null,
        });
        await recordBrokerEventRow(ev, newTradeId, null, "applied", evDigest);
      } else if (match.action === "revise") {
        // Supersede via M3 supersedeTrade — NEVER bypasses enforce_trade_immutability!
        const supersededId = await supersedeTrade(tx, match.tradeId, {
          ...(ev.trade.occurredAt ? { occurredAt: ev.trade.occurredAt } : {}),
          ...(ev.trade.taxDay ? { taxDay: ev.trade.taxDay } : {}),
          ...(ev.trade.quantity ? { quantity: ev.trade.quantity } : {}),
          ...(ev.trade.gross ? { gross: ev.trade.gross } : {}),
          ...(ev.trade.fee ? { fee: ev.trade.fee } : {}),
        });
        revised++;
        // Update in-memory list so subsequent events in the same page see the active replacement
        const idx = existing.findIndex((t) => t.id === match.tradeId);
        if (idx >= 0) {
          const prev = existing[idx]!;
          existing[idx] = {
            ...prev,
            id: supersededId,
            occurredAt: ev.trade.occurredAt ?? prev.occurredAt,
            qtyAtoms: ev.trade.quantity?.atoms ?? prev.qtyAtoms,
            qtyScale: ev.trade.quantity?.scale ?? prev.qtyScale,
            grossMinor: ev.trade.gross?.minor ?? prev.grossMinor,
            grossCurrency: ev.trade.gross?.currency ?? prev.grossCurrency,
            feeMinor: ev.trade.fee?.minor ?? prev.feeMinor,
            feeCurrency: ev.trade.fee?.currency ?? prev.feeCurrency,
            version: prev.version + 1,
          };
        }
        await recordBrokerEventRow(ev, supersededId, null, "revised", evDigest);
      } else {
        unresolved.push(`${ev.externalId}:${match.reason}`);
        await recordBrokerEventRow(ev, null, null, "unresolved", evDigest);
      }
    } else if (ev.kind === "dividend" && ev.cash) {
      if (ev.trade?.instrument) {
        const divRec = await recordDividend(tx, {
          portfolioId,
          instrument: ev.trade.instrument,
          country: "PL",
          payDay: ev.at.slice(0, 10) as Day,
          gross: ev.cash,
          withheld: ev.withheld ?? null,
        });
        added++;
        await recordBrokerEventRow(ev, null, divRec.id, "applied", evDigest);
      } else {
        await recordBrokerEventRow(ev, null, null, "applied", evDigest);
      }
    } else if (ev.kind === "transfer") {
      // Self-transfer: NEVER create a synthetic sell trade! Record in broker_events for audit/reconciliation
      await recordBrokerEventRow(ev, null, null, "applied", evDigest);
    } else if (ev.kind === "unsupported") {
      unresolved.push(`${ev.externalId}:UNSUPPORTED`);
      await recordBrokerEventRow(ev, null, null, "unsupported", evDigest);
    } else {
      await recordBrokerEventRow(ev, null, null, "applied", evDigest);
    }
  }

  // Persist position observations & compute scale-normalized missing cost basis (NEVER create synthetic buys!)
  let basisMissing: Id[] = [];
  if (options.observations && options.observations.length > 0) {
    const ledgerHoldings = await computeLedgerHoldingsMap(tx, portfolioId);
    basisMissing = detectMissingBasisFromObservations(
      options.observations,
      ledgerHoldings,
    );
    if (options.brokerAccountId) {
      for (const obs of options.observations) {
        await tx.client.query(
          `INSERT INTO public.broker_observations (
             workspace_id, scope_id, owner_user_id, visibility,
             broker_account_id, observed_at, kind, instrument_id,
             qty_atoms, qty_scale
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, now(), 'position', $5::uuid, $6::numeric, $7::smallint)`,
          [
            port.workspace_id,
            port.scope_id,
            port.owner_user_id,
            options.brokerAccountId,
            obs.instrumentId,
            obs.atoms.toString(),
            obs.scale,
          ],
        );
      }
    }
  }

  // Record deduplicated, event-kind-accurate coverage window ONLY when stream completed (C4)
  if (options.brokerAccountId && options.recordCoverage !== false) {
    const coverageState =
      page.gaps.length > 0 || page.next !== null ? "partial" : "covered";
    const distinctKinds = new Set<string>(
      page.rows
        .map((r) => r.kind)
        .filter((k) => k !== "unsupported"),
    );
    if (distinctKinds.size === 0 && page.next === null && page.gaps.length === 0) {
      distinctKinds.add("fill");
    }
    for (const eventKind of distinctKinds) {
      const existsRes = await tx.client.query<{ id: string }>(
        `SELECT id FROM public.broker_coverage
         WHERE workspace_id = $1::uuid
           AND broker_account_id = $2::uuid
           AND event_kind = $3
           AND from_day = $4::date
           AND to_day = $5::date
           AND state = $6
         LIMIT 1`,
        [
          port.workspace_id,
          options.brokerAccountId,
          eventKind,
          page.period.from,
          page.period.to,
          coverageState,
        ],
      );
      if (existsRes.rows.length === 0) {
        await tx.client.query(
          `INSERT INTO public.broker_coverage (
             workspace_id, scope_id, owner_user_id, visibility,
             broker_account_id, event_kind, from_day, to_day, state
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5, $6::date, $7::date, $8)`,
          [
            port.workspace_id,
            port.scope_id,
            port.owner_user_id,
            options.brokerAccountId,
            eventKind,
            page.period.from,
            page.period.to,
            coverageState,
          ],
        );
      }
    }
  }

  return {
    added,
    linked,
    revised,
    unresolved,
    basisMissing,
  };
}

interface FetchedPreviewAccountPage {
  readonly brokerAccountId: Id;
  readonly remoteRef: string;
  readonly portfolioId: Id;
  readonly page: BrokerPage;
}

async function fetchPreviewPagesForConnection(
  tx: Tx,
  ctx: Ctx,
  connectionId: Id,
  options: RegisterBrokerEventRoutesOptions,
): Promise<{
  readonly digest: string;
  readonly pages: readonly FetchedPreviewAccountPage[];
}> {
  const connRes = await tx.client.query<{
    id: string;
    provider: string;
    status: string;
    revision: string;
  }>(
    `SELECT id, provider, status, revision::text AS revision
     FROM public.broker_connections
     WHERE workspace_id = $1::uuid AND id = $2::uuid AND owner_user_id = $3::uuid`,
    [ctx.workspace_id, connectionId, ctx.user_id],
  );
  const conn = connRes.rows[0];
  if (!conn) {
    throw new NotFoundError("Broker connection not found");
  }
  if (conn.status !== "active") {
    throw new ConflictError("Broker connection is not active", {
      code: "BROKER_CONNECTION_INACTIVE",
    });
  }

  const provider = options.providers?.get(conn.provider);
  if (!provider) {
    throw new ForbiddenError(
      `Broker provider '${conn.provider}' is not active in the public registry (file-only mode)`,
      { code: "BROKER_PROVIDER_FILE_ONLY" },
    );
  }

  const accRes = await tx.client.query<{
    id: string;
    remote_ref: string;
    portfolio_id: string | null;
  }>(
    `SELECT id, remote_ref, portfolio_id
     FROM public.broker_accounts
     WHERE workspace_id = $1::uuid
       AND connection_id = $2::uuid
       AND owner_user_id = $3::uuid
       AND active = true
       AND portfolio_id IS NOT NULL
     ORDER BY remote_ref ASC`,
    [ctx.workspace_id, connectionId, ctx.user_id],
  );

  const today = new Date().toISOString().slice(0, 10) as Day;
  const fromDay: Day = provider.capabilities().historyFrom ?? ("2020-01-01" as Day);

  if (accRes.rows.length === 0) {
    const emptyDigest = crypto
      .createHash("sha256")
      .update(JSON.stringify({ connectionId, revision: conn.revision, pages: [] }))
      .digest("hex");
    return { digest: emptyDigest, pages: [] };
  }

  const opened = await openBrokerCredential(tx, ctx, connectionId, conn.provider, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  let ref;
  try {
    ref = await provider.connect(ctx, opened.grant);
  } finally {
    opened.grant.secret.fill(0);
  }

  const proof = await provider.verifyPermissions(ctx, ref);
  assertReadOnly(proof, {
    expectedRef: ref,
    requiredAccounts: accRes.rows.map((a) => a.remote_ref),
  });

  const pages: FetchedPreviewAccountPage[] = [];
  const digestParts: unknown[] = [];
  let totalPreviewPages = 0;
  const maxPreviewPages = 100;

  for (const acc of accRes.rows) {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    while (totalPreviewPages < maxPreviewPages) {
      // Re-verify proven read-only permissions per preview page (I2)
      const pageProof = await provider.verifyPermissions(ctx, ref);
      assertReadOnly(pageProof, {
        expectedRef: ref,
        requiredAccounts: [acc.remote_ref],
      });

      const page = await provider.pullEvents(
        ctx,
        ref,
        acc.remote_ref,
        { from: fromDay, to: today },
        cursor,
      );
      totalPreviewPages += 1;
      if (page.account !== acc.remote_ref) {
        throw new ForbiddenError(
          "Broker provider returned events for an unselected account",
          { code: "BROKER_ACCOUNT_MISMATCH" },
        );
      }
      pages.push({
        brokerAccountId: acc.id,
        remoteRef: acc.remote_ref,
        portfolioId: acc.portfolio_id!,
        page,
      });
      digestParts.push({
        account: acc.remote_ref,
        portfolioId: acc.portfolio_id,
        period: page.period,
        next: page.next,
        gaps: page.gaps,
        events: page.rows.map((r) => digestEvent(r)),
      });
      if (!page.next || seenCursors.has(page.next)) {
        break;
      }
      seenCursors.add(page.next);
      cursor = page.next;
    }
  }

  const digest = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        connectionId,
        revision: conn.revision,
        pages: digestParts,
      }),
    )
    .digest("hex");

  return { digest, pages };
}

export function registerBrokerEventRoutes(
  app: FastifyInstance,
  options: RegisterBrokerEventRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/brokers/:id/preview",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    summary:
      "Preview pending broker sync diff and coverage window before committing events",
    tags: ["broker-sync"],
    paramsSchema: BrokerConnectionIdParamsSchema,
    responseSchema: BrokerDiffResponseSchema,
    handler: async ({ withScope: runScoped, ctx, params }) => {
      const result = await runScoped(async (tx) => {
        const fetched = await fetchPreviewPagesForConnection(
          tx,
          ctx,
          params.id,
          options,
        );
        let added = 0;
        let linked = 0;
        let revised = 0;
        const unresolved: string[] = [];
        const basisMissing: string[] = [];

        for (const item of fetched.pages) {
          const diff = await compareBrokerPage(tx, item.portfolioId, item.page, {
            brokerAccountId: item.brokerAccountId,
          });
          added += diff.added;
          linked += diff.linked;
          revised += diff.revised;
          unresolved.push(...diff.unresolved);
          basisMissing.push(...diff.basisMissing);
        }

        return {
          digest: fetched.digest,
          added,
          linked,
          revised,
          unresolved,
          basisMissing,
        };
      });
      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/brokers/:id/commit",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    idempotent: true,
    summary:
      "Commit a verified broker sync preview using its digest (rejects on digest mismatch)",
    tags: ["broker-sync"],
    paramsSchema: BrokerConnectionIdParamsSchema,
    bodySchema: BrokerCommitBodySchema,
    responseSchema: BrokerDiffResponseSchema,
    handler: async ({ withScope: runScoped, ctx, params, body }) => {
      const result = await runScoped(async (tx) => {
        const fetched = await fetchPreviewPagesForConnection(
          tx,
          ctx,
          params.id,
          options,
        );
        if (fetched.digest !== body.digest) {
          throw new ConflictError(
            "Preview digest does not match current broker events — please refresh preview before committing",
            { code: "BROKER_PREVIEW_DIGEST_MISMATCH" },
          );
        }

        let added = 0;
        let linked = 0;
        let revised = 0;
        const unresolved: string[] = [];
        const basisMissing: string[] = [];

        for (const item of fetched.pages) {
          const diff = await applyBrokerPage(tx, item.portfolioId, item.page, {
            brokerAccountId: item.brokerAccountId,
          });
          added += diff.added;
          linked += diff.linked;
          revised += diff.revised;
          unresolved.push(...diff.unresolved);
          basisMissing.push(...diff.basisMissing);
        }

        return {
          digest: fetched.digest,
          added,
          linked,
          revised,
          unresolved,
          basisMissing,
        };
      });
      return { statusCode: 200, body: result };
    },
  });
}
