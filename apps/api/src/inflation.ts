import {
  type GetPersonalInflationQueryDto,
  GetPersonalInflationQuerySchema,
  type PersonalInflationBasketItemDto,
  type PersonalInflationBasketResponseDto,
  PersonalInflationBasketResponseSchema,
  type PersonalInflationBasketSummaryDto,
  type PersonalInflationContributionDto,
  type PersonalInflationExclusionDto,
  type PersonalInflationResponseDto,
  PersonalInflationResponseSchema,
  type PersonalInflationSourceRefDto,
  type PutPersonalInflationBasketBodyDto,
  PutPersonalInflationBasketBodySchema,
  type RevokePersonalInflationConsentResponseDto,
  RevokePersonalInflationConsentResponseSchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  allocateLargestRemainder,
  analyzePriceIndex,
  applyPersonalLoanAdjustmentsToLines,
  applyPersonalSettlementAdjustmentsToLines,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  averagePackQty,
  type BasketUnit,
  type CalculationReport,
  type CalculationReportSource,
  type CanonicalBasketUnit,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  detectShrinkflation,
  enabled,
  ForbiddenError,
  type Id,
  type Inflation,
  isUuid,
  normalizeCurrency,
  normalizeLine,
  NotFoundError,
  type Period,
  PERSONAL_INFLATION_CALC_VERSION,
  PERSONAL_INFLATION_L2_CALC_VERSION,
  type PersonalInflationExclusionReason,
  type PersonalInflationSourceKind,
  type PersonalLoanKind,
  type PersonalLoanLineAdjustmentInput,
  type PersonalSettlementLineAdjustmentInput,
  type PricePair,
  type Qty,
  type Quote,
  type Ratio,
  reducePositiveRatio,
  reduceSignedRatio,
  type Scope,
  sumPositiveQtys,
  type SupportedCurrency,
  ValidationError,
  type View,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  type ContractPaymentInflationMeta,
  listContractPaymentsForInflation,
} from "./contracts.js";
import { listScopedEnergyCarrierBuckets } from "./energy.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterPersonalInflationRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

const RESERVED_PRODUCT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const FX_LOOKBACK_DAYS = 14;

const VARIABLE_BILL_NOTES_RE =
  /\b(variable|metered|usage[- ]based|zmienn[aey]|wg zu[zż]ycia)\b/i;
const FIXED_BILL_NOTES_RE = /\b(fixed|flat[- ]rate|rycza[lł]t)\b/i;

interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
}

interface SubscriptionInflationMeta {
  readonly id: Id;
  readonly scopeId: Id;
  readonly label: string;
  readonly cadence: string;
  readonly currency: SupportedCurrency;
  readonly notes: string | null;
  readonly revision: string;
}

interface ScheduledFlowInflationMeta {
  readonly id: Id;
  readonly scopeId: Id;
  readonly label: string;
  readonly cadence: string;
  readonly currency: SupportedCurrency;
  readonly notes: string | null;
  readonly revision: string;
}

interface RecurringOccurrenceRow {
  readonly id: string;
  readonly scope_id: string;
  readonly occurrence_key: string;
  readonly due_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly state: "planned" | "paid" | "cancelled";
  readonly scheduled_flow_id: string | null;
  readonly subscription_id: string | null;
  readonly contract_payment_id: string | null;
  readonly transaction_id: string | null;
  readonly revision: string;
  readonly tx_booked_on: string | null;
  readonly tx_amount_minor: string | null;
  readonly tx_base_amount_minor: string | null;
  readonly tx_base_currency: string | null;
  readonly tx_currency: string | null;
  readonly tx_status: "posted" | "voided" | null;
  readonly tx_voided_at: Date | string | null;
  readonly tx_posting_kind: "ordinary" | "balance_adjustment" | null;
  readonly tx_is_transfer: boolean | null;
}

interface SettledOccurrenceItem {
  readonly id: Id;
  readonly scopeId: Id;
  readonly day: Day;
  readonly dueOn: Day;
  readonly nativeMinor: bigint;
  readonly nativeCurrency: SupportedCurrency;
  readonly baseMinor: bigint | null;
  readonly transactionId: Id | null;
  readonly revision: string;
  readonly occurrenceKey: string;
}

interface EvaluatedPersonalInflation {
  readonly level: 1 | 2;
  readonly view: View;
  readonly base: Period;
  readonly current: Period;
  readonly includeTotalChange: boolean;
  readonly report: CalculationReport<Inflation>;
  readonly matchedBaseSpendMinor: bigint;
  readonly matchedCurrentSpendMinor: bigint;
  readonly baseTotalSpendMinor: bigint | null;
  readonly currentTotalSpendMinor: bigint | null;
  readonly coverageRatio: Ratio | null;
  readonly contributions: readonly PersonalInflationContributionDto[];
  readonly exclusions: readonly PersonalInflationExclusionDto[];
  readonly sourceRefs: readonly PersonalInflationSourceRefDto[];
  readonly basketSummary: PersonalInflationBasketSummaryDto | null;
}

interface InflationBasketRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly consent_granted: boolean;
  readonly consent_granted_at: Date | string | null;
  readonly basket_version: string;
  readonly shared_summary_opt_in: boolean;
  readonly revision: string;
}

interface JoinedBasketItemRow {
  readonly id: string;
  readonly basket_id: string;
  readonly receipt_item_scope_id: string;
  readonly receipt_item_id: string;
  readonly product_key: string;
  readonly pack_atoms: string;
  readonly pack_scale: number;
  readonly unit: BasketUnit;
  readonly confirmed: boolean;
  readonly confirmed_receipt_revision: string | null;
  readonly confirmed_label: string | null;
  readonly confirmed_quantity_milli: string | null;
  readonly confirmed_amount_minor: string | null;
  readonly revision: string;
  readonly document_id: string;
  readonly doc_type: "receipt" | "invoice";
  readonly captured_on: string | null;
  readonly vendor_name: string | null;
  readonly doc_currency: string | null;
  readonly doc_total_minor: string | null;
  readonly ri_line_no: number;
  readonly ri_asset_id: string | null;
  readonly ri_label: string;
  readonly ri_quantity_milli: number;
  readonly ri_amount_minor: string;
  readonly ri_revision: string;
}

interface LinkedDocTxRow {
  readonly document_id: string;
  readonly scope_id: string;
  readonly transaction_id: string;
  readonly allocated_minor: string;
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly base_amount_minor: string | null;
  readonly base_currency: string | null;
}

function isReceiptItemSnapshotStale(row: {
  readonly confirmed: boolean;
  readonly confirmed_receipt_revision: string | null;
  readonly confirmed_label: string | null;
  readonly confirmed_quantity_milli: string | null;
  readonly confirmed_amount_minor: string | null;
  readonly ri_revision: string;
  readonly ri_label: string;
  readonly ri_quantity_milli: number;
  readonly ri_amount_minor: string;
}): boolean {
  if (!row.confirmed) {
    return false;
  }
  if (
    row.confirmed_receipt_revision === null ||
    row.confirmed_label === null ||
    row.confirmed_quantity_milli === null ||
    row.confirmed_amount_minor === null
  ) {
    return true;
  }
  return (
    BigInt(row.confirmed_receipt_revision) !== BigInt(row.ri_revision) ||
    row.confirmed_label !== row.ri_label ||
    BigInt(row.confirmed_quantity_milli) !== BigInt(row.ri_quantity_milli) ||
    BigInt(row.confirmed_amount_minor) !== BigInt(row.ri_amount_minor)
  );
}

function toIsoInstantOrNull(val: Date | string | null): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(val)}`);
  }
  return parsed.toISOString();
}

async function resolveCallerPrivateScope(
  tx: Tx,
  ctx: Ctx,
): Promise<Scope> {
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND owner_user_id = app_rls.ctx_user_id()
       AND visibility = 'private'
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new ForbiddenError("Private scope is not available for this user", {
      code: "PRIVATE_SCOPE_REQUIRED",
    });
  }
  return {
    workspace_id: ctx.workspace_id,
    scope_id: row.id,
    owner_user_id: ctx.user_id,
    visibility: "private",
  };
}

async function loadPrivateInflationBasketRow(
  tx: Tx,
  forUpdate = false,
): Promise<InflationBasketRow | null> {
  const res = await tx.client.query<InflationBasketRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       consent_granted,
       consent_granted_at,
       basket_version::text AS basket_version,
       shared_summary_opt_in,
       revision::text AS revision
     FROM public.inflation_baskets
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND owner_user_id = app_rls.ctx_user_id()
     LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
  );
  return res.rows[0] ?? null;
}

export async function getPersonalInflationBasket(
  tx: Tx,
): Promise<PersonalInflationBasketResponseDto> {
  if (!(await enabled(tx, "personal_inflation"))) {
    throw new ForbiddenError(
      "Module 'personal_inflation' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  if (!(await enabled(tx, "receipts_invoices"))) {
    throw new ForbiddenError(
      "Module 'receipts_invoices' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  const basket = await loadPrivateInflationBasketRow(tx, false);
  if (!basket) {
    return {
      exists: false,
      basketId: null,
      consentGranted: false,
      consentGrantedAt: null,
      basketVersion: "0",
      sharedSummaryOptIn: false,
      revision: "0",
      items: [],
    };
  }

  const itemsRes = await tx.client.query<JoinedBasketItemRow>(
    `SELECT
       bi.id,
       bi.basket_id,
       bi.receipt_item_scope_id,
       bi.receipt_item_id,
       bi.product_key,
       bi.pack_atoms::text AS pack_atoms,
       bi.pack_scale,
       bi.unit,
       bi.confirmed,
       bi.confirmed_receipt_revision::text AS confirmed_receipt_revision,
       bi.confirmed_label,
       bi.confirmed_quantity_milli::text AS confirmed_quantity_milli,
       bi.confirmed_amount_minor::text AS confirmed_amount_minor,
       bi.revision::text AS revision,
       ri.document_id,
       d.doc_type,
       to_char(d.captured_on, 'YYYY-MM-DD') AS captured_on,
       d.vendor_name,
       d.currency AS doc_currency,
       d.total_minor::text AS doc_total_minor,
       ri.line_no AS ri_line_no,
       ri.asset_id AS ri_asset_id,
       ri.label AS ri_label,
       ri.quantity_milli AS ri_quantity_milli,
       ri.amount_minor::text AS ri_amount_minor,
       ri.revision::text AS ri_revision
     FROM public.basket_items AS bi
     JOIN public.receipt_items AS ri
       ON ri.workspace_id = bi.workspace_id
      AND ri.scope_id = bi.receipt_item_scope_id
      AND ri.id = bi.receipt_item_id
     JOIN public.documents AS d
       ON d.workspace_id = ri.workspace_id
      AND d.scope_id = ri.scope_id
      AND d.id = ri.document_id
     WHERE bi.workspace_id = app_rls.ctx_workspace_id()
       AND bi.basket_id = $1::uuid
     ORDER BY bi.product_key ASC, d.captured_on ASC NULLS LAST, bi.id ASC`,
    [basket.id],
  );

  const items: PersonalInflationBasketItemDto[] = itemsRes.rows.map((r) => ({
    id: r.id,
    receiptItemId: r.receipt_item_id,
    receiptItemScopeId: r.receipt_item_scope_id,
    documentId: r.document_id,
    documentType: r.doc_type,
    documentCapturedOn: r.captured_on ? assertIsoDay(r.captured_on) : null,
    documentVendorName: r.vendor_name ? clampLabel(r.vendor_name) : null,
    receiptItemLabel: clampLabel(r.ri_label),
    receiptItemQuantityMilli: Number(r.ri_quantity_milli),
    receiptItemAmountMinor: assertPgBigInt(
      BigInt(r.ri_amount_minor),
      "receipt_items.amount_minor",
    ).toString(10),
    receiptCurrency: r.doc_currency ? normalizeCurrency(r.doc_currency) : null,
    productKey: r.product_key,
    packAtoms: r.pack_atoms,
    packScale: Number(r.pack_scale),
    unit: r.unit,
    confirmed: Boolean(r.confirmed),
    needsReconfirmation: isReceiptItemSnapshotStale(r),
    revision: BigInt(r.revision).toString(10),
  }));

  return {
    exists: true,
    basketId: basket.id,
    consentGranted: Boolean(basket.consent_granted),
    consentGrantedAt: toIsoInstantOrNull(basket.consent_granted_at),
    basketVersion: BigInt(basket.basket_version).toString(10),
    sharedSummaryOptIn: Boolean(basket.shared_summary_opt_in),
    revision: BigInt(basket.revision).toString(10),
    items,
  };
}

export async function putPersonalInflationBasket(
  tx: Tx,
  ctx: Ctx,
  body: PutPersonalInflationBasketBodyDto,
  options: {
    readonly auditDb?: AuditDb;
    readonly auditEnabled?: boolean;
    readonly ip?: string | null;
    readonly userAgent?: string | null;
  } = {},
): Promise<PersonalInflationBasketResponseDto> {
  if (!(await enabled(tx, "personal_inflation"))) {
    throw new ForbiddenError(
      "Module 'personal_inflation' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  if (!(await enabled(tx, "receipts_invoices"))) {
    throw new ForbiddenError(
      "Module 'receipts_invoices' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Only active workspace owners and members may modify personal inflation baskets",
      { code: "FORBIDDEN_ROLE" },
    );
  }

  const expectedRevision = assertPgBigInt(
    BigInt(body.expectedRevision),
    "expectedRevision",
  );
  if (expectedRevision < 0n) {
    throw new ValidationError("expectedRevision must be non-negative", {
      code: "VALIDATION_ERROR",
    });
  }

  if (body.sharedSummaryOptIn === true && !body.consentGranted) {
    throw new ValidationError(
      "sharedSummaryOptIn requires explicit Level 2 consent",
      { code: "BASKET_CONSENT_REQUIRED_FOR_SHARED_SUMMARY" },
    );
  }

  const privateScope = await resolveCallerPrivateScope(tx, ctx);

  // Validate items & acquire share locks in canonical cross-table order:
  // public.documents (FOR SHARE) -> public.receipt_items (FOR SHARE) -> public.inflation_baskets (FOR UPDATE) -> public.basket_items (FOR UPDATE)
  // This matches saveReceiptItems / revokeDocument (documents -> receipt_items -> basket_items) and eliminates lock inversions.
  let normalizedItems: Array<{
    readonly receiptItemId: Id;
    readonly productKey: string;
    readonly packAtoms: string;
    readonly packScale: number;
    readonly unit: BasketUnit;
    readonly confirmed: boolean;
    readonly reconfirm: boolean;
  }> | null = null;
  let requestedIds: Id[] = [];
  const riInfoById = new Map<
    string,
    {
      readonly scopeId: Id;
      readonly revision: string;
      readonly label: string;
      readonly quantityMilli: string;
      readonly amountMinor: string;
    }
  >();

  if (body.items !== undefined) {
    const seenReceiptItemIds = new Set<string>();
    normalizedItems = [];

    for (let i = 0; i < body.items.length; i += 1) {
      const item = body.items[i]!;
      const riIdLower = item.receiptItemId.toLowerCase();
      if (seenReceiptItemIds.has(riIdLower)) {
        throw new ValidationError(
          `Duplicate receiptItemId '${item.receiptItemId}' in basket items`,
          { code: "DUPLICATE_BASKET_RECEIPT_ITEM" },
        );
      }
      seenReceiptItemIds.add(riIdLower);

      const productKey = item.productKey.trim();
      if (
        productKey.length === 0 ||
        productKey.length > 120 ||
        RESERVED_PRODUCT_KEYS.has(productKey)
      ) {
        throw new ValidationError(
          `items[${i}].productKey must be a valid non-empty string up to 120 characters`,
          { code: "INVALID_BASKET_SKU" },
        );
      }
      assertNoCardSecretsInText(productKey, `items[${i}].productKey`);

      const packAtoms = BigInt(item.packAtoms);
      if (packAtoms <= 0n) {
        throw new ValidationError(
          `items[${i}].packAtoms must be strictly positive`,
          { code: "INVALID_BASKET_PACK" },
        );
      }

      normalizedItems.push({
        receiptItemId: item.receiptItemId,
        productKey,
        packAtoms: packAtoms.toString(10),
        packScale: item.packScale,
        unit: item.unit,
        confirmed: Boolean(item.confirmed),
        reconfirm: item.reconfirm === true,
      });
    }

    requestedIds = normalizedItems.map((it) => it.receiptItemId);
    if (requestedIds.length > 0) {
      // 1. Lock parent documents FIRST in deterministic id order
      await tx.client.query(
        `SELECT d.id
         FROM public.documents AS d
         WHERE d.workspace_id = app_rls.ctx_workspace_id()
           AND d.id IN (
             SELECT DISTINCT ri.document_id
             FROM public.receipt_items AS ri
             WHERE ri.workspace_id = app_rls.ctx_workspace_id()
               AND ri.id = ANY($1::uuid[])
           )
         ORDER BY d.id ASC
         FOR SHARE`,
        [requestedIds],
      );

      // 2. Lock target receipt_items SECOND in deterministic id order and validate against locked documents
      const riRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: "private" | "shared";
        doc_type: "receipt" | "invoice" | "bill";
        doc_status: string;
        doc_deleted_at: Date | string | null;
        ri_revision: string;
        ri_label: string;
        ri_quantity_milli: number;
        ri_amount_minor: string;
      }>(
        `SELECT
           ri.id,
           ri.scope_id,
           ri.visibility,
           d.doc_type,
           d.status AS doc_status,
           d.deleted_at AS doc_deleted_at,
           ri.revision::text AS ri_revision,
           ri.label AS ri_label,
           ri.quantity_milli AS ri_quantity_milli,
           ri.amount_minor::text AS ri_amount_minor
         FROM public.receipt_items AS ri
         JOIN public.documents AS d
           ON d.workspace_id = ri.workspace_id
          AND d.scope_id = ri.scope_id
          AND d.id = ri.document_id
         WHERE ri.workspace_id = app_rls.ctx_workspace_id()
           AND ri.id = ANY($1::uuid[])
         ORDER BY ri.id ASC
         FOR SHARE OF ri`,
        [requestedIds],
      );

      const byId = new Map(riRes.rows.map((r) => [r.id.toLowerCase(), r]));
      for (const item of normalizedItems) {
        const row = byId.get(item.receiptItemId.toLowerCase());
        if (!row) {
          throw new NotFoundError(
            "One or more receipt items were not found in accessible scopes",
            { code: "NOT_FOUND" },
          );
        }
        const isOwnPrivate =
          row.visibility === "private" &&
          row.scope_id === privateScope.scope_id;
        const isShared = row.visibility === "shared";
        if (!isOwnPrivate && !isShared) {
          throw new ForbiddenError(
            "Basket items may only reference your own private or workspace shared receipt items",
            { code: "FORBIDDEN_SCOPE" },
          );
        }
        if (row.doc_type !== "receipt" && row.doc_type !== "invoice") {
          throw new ValidationError(
            `Basket items may only reference receipt or invoice documents (got '${row.doc_type}')`,
            {
              code: "BASKET_DOCUMENT_TYPE_UNSUPPORTED",
              details: {
                receiptItemId: item.receiptItemId,
                docType: row.doc_type,
              },
            },
          );
        }
        if (row.doc_status !== "ready" || row.doc_deleted_at !== null) {
          throw new ValidationError(
            "Basket items may only reference ready, non-deleted documents",
            {
              code: "BASKET_DOCUMENT_NOT_READY",
              details: { receiptItemId: item.receiptItemId },
            },
          );
        }
        riInfoById.set(item.receiptItemId.toLowerCase(), {
          scopeId: row.scope_id,
          revision: BigInt(row.ri_revision).toString(10),
          label: row.ri_label,
          quantityMilli: BigInt(row.ri_quantity_milli).toString(10),
          amountMinor: assertPgBigInt(
            BigInt(row.ri_amount_minor),
            "receipt_items.amount_minor",
          ).toString(10),
        });
      }
    }
  }

  // 3. Lock private inflation_baskets row THIRD
  const existing = await loadPrivateInflationBasketRow(tx, true);

  let basketId: Id;
  let nextSharedSummaryOptIn: boolean;

  if (!existing) {
    if (expectedRevision !== 0n) {
      throw new ConflictError(
        "Inflation basket revision mismatch; reload and retry",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRevision.toString(10),
            currentRevision: "0",
          },
        },
      );
    }
    nextSharedSummaryOptIn =
      body.consentGranted && body.sharedSummaryOptIn === true;

    const inserted = await tx.client.query<{ id: string }>(
      `INSERT INTO public.inflation_baskets (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         consent_granted,
         consent_granted_at,
         basket_version,
         shared_summary_opt_in
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         'private',
         $4::boolean,
         CASE WHEN $4::boolean THEN now() ELSE NULL END,
         1,
         $5::boolean
       )
       RETURNING id`,
      [
        privateScope.workspace_id,
        privateScope.scope_id,
        privateScope.owner_user_id,
        body.consentGranted,
        nextSharedSummaryOptIn,
      ],
    );
    basketId = inserted.rows[0]!.id;
  } else {
    const currentRevision = BigInt(existing.revision);
    if (currentRevision !== expectedRevision) {
      throw new ConflictError(
        "Inflation basket revision mismatch; reload and retry",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRevision.toString(10),
            currentRevision: currentRevision.toString(10),
          },
        },
      );
    }
    basketId = existing.id;
    nextSharedSummaryOptIn = body.consentGranted
      ? (body.sharedSummaryOptIn ?? Boolean(existing.shared_summary_opt_in))
      : false;

    await tx.client.query(
      `UPDATE public.inflation_baskets
       SET consent_granted = $3::boolean,
           consent_granted_at = CASE
             WHEN $3::boolean THEN COALESCE(consent_granted_at, now())
             ELSE NULL
           END,
           shared_summary_opt_in = $4::boolean,
           basket_version = basket_version + 1,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND id = $2::uuid`,
      [
        privateScope.workspace_id,
        basketId,
        body.consentGranted,
        nextSharedSummaryOptIn,
      ],
    );
  }

  if (normalizedItems !== null) {

    const existingItemsRes = await tx.client.query<{
      id: string;
      receipt_item_id: string;
      product_key: string;
      pack_atoms: string;
      pack_scale: number;
      unit: BasketUnit;
      confirmed: boolean;
    }>(
      `SELECT
         id,
         receipt_item_id,
         product_key,
         pack_atoms::text AS pack_atoms,
         pack_scale,
         unit,
         confirmed
       FROM public.basket_items
       WHERE workspace_id = $1::uuid
         AND basket_id = $2::uuid
       ORDER BY id ASC
       FOR UPDATE`,
      [privateScope.workspace_id, basketId],
    );
    const existingByRiId = new Map(
      existingItemsRes.rows.map((r) => [r.receipt_item_id.toLowerCase(), r]),
    );

    if (requestedIds.length === 0) {
      await tx.client.query(
        `DELETE FROM public.basket_items
         WHERE workspace_id = $1::uuid
           AND basket_id = $2::uuid`,
        [privateScope.workspace_id, basketId],
      );
    } else {
      await tx.client.query(
        `DELETE FROM public.basket_items
         WHERE workspace_id = $1::uuid
           AND basket_id = $2::uuid
           AND NOT (receipt_item_id = ANY($3::uuid[]))`,
        [privateScope.workspace_id, basketId, requestedIds],
      );
    }

    for (const item of normalizedItems) {
      const riInfo = riInfoById.get(item.receiptItemId.toLowerCase())!;
      const prev = existingByRiId.get(item.receiptItemId.toLowerCase());
      const snapRev = item.confirmed ? riInfo.revision : null;
      const snapLabel = item.confirmed ? riInfo.label : null;
      const snapQty = item.confirmed ? riInfo.quantityMilli : null;
      const snapAmt =
        item.confirmed && BigInt(riInfo.amountMinor) > 0n
          ? riInfo.amountMinor
          : null;

      if (prev) {
        const changed =
          prev.product_key !== item.productKey ||
          prev.pack_atoms !== item.packAtoms ||
          Number(prev.pack_scale) !== item.packScale ||
          prev.unit !== item.unit ||
          Boolean(prev.confirmed) !== item.confirmed ||
          (item.reconfirm && item.confirmed);
        if (changed) {
          await tx.client.query(
            `UPDATE public.basket_items
             SET product_key = $3::text,
                 pack_atoms = $4::numeric(78, 0),
                 pack_scale = $5::integer,
                 unit = $6::text,
                 confirmed = $7::boolean,
                 confirmed_receipt_revision = $8::bigint,
                 confirmed_label = $9::text,
                 confirmed_quantity_milli = $10::bigint,
                 confirmed_amount_minor = $11::bigint,
                 updated_at = now(),
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND id = $2::uuid`,
            [
              privateScope.workspace_id,
              prev.id,
              item.productKey,
              item.packAtoms,
              item.packScale,
              item.unit,
              item.confirmed,
              snapRev,
              snapLabel,
              snapQty,
              snapAmt,
            ],
          );
        }
      } else {
        await tx.client.query(
          `INSERT INTO public.basket_items (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             basket_id,
             receipt_item_scope_id,
             receipt_item_id,
             product_key,
             pack_atoms,
             pack_scale,
             unit,
             confirmed,
             confirmed_receipt_revision,
             confirmed_label,
             confirmed_quantity_milli,
             confirmed_amount_minor
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             'private',
             $4::uuid,
             $5::uuid,
             $6::uuid,
             $7::text,
             $8::numeric(78, 0),
             $9::integer,
             $10::text,
             $11::boolean,
             $12::bigint,
             $13::text,
             $14::bigint,
             $15::bigint
           )`,
          [
            privateScope.workspace_id,
            privateScope.scope_id,
            privateScope.owner_user_id,
            basketId,
            riInfo.scopeId,
            item.receiptItemId,
            item.productKey,
            item.packAtoms,
            item.packScale,
            item.unit,
            item.confirmed,
            snapRev,
            snapLabel,
            snapQty,
            snapAmt,
          ],
        );
      }
    }
  }

  if (options.auditEnabled !== false && options.auditDb) {
    const auditDb = options.auditDb;
    registerAfterCommit(tx, async () => {
      await audit(
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.PERSONAL_INFLATION_BASKET_UPDATE,
          result: "success",
          ip: sanitizeAuditIp(options.ip ?? null),
          userAgent: sanitizeAuditUserAgent(options.userAgent ?? null),
          at: new Date().toISOString(),
          scope: privateScope,
        },
        { db: auditDb },
      ).catch(() => undefined);
    });
  }

  return getPersonalInflationBasket(tx);
}

export async function revokePersonalInflationConsent(
  tx: Tx,
  ctx: Ctx,
  options: {
    readonly auditDb?: AuditDb;
    readonly auditEnabled?: boolean;
    readonly ip?: string | null;
    readonly userAgent?: string | null;
  } = {},
): Promise<RevokePersonalInflationConsentResponseDto> {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Only active workspace owners and members may revoke personal inflation consent",
      { code: "FORBIDDEN_ROLE" },
    );
  }
  const privateScope = await resolveCallerPrivateScope(tx, ctx);
  const existing = await loadPrivateInflationBasketRow(tx, true);
  if (!existing) {
    return {
      revoked: false,
      consentGranted: false,
      sharedSummaryOptIn: false,
      revision: "0",
    };
  }

  let nextRevision = BigInt(existing.revision);
  let revoked = false;
  if (existing.consent_granted || existing.shared_summary_opt_in) {
    const upd = await tx.client.query<{ revision: string }>(
      `UPDATE public.inflation_baskets
       SET consent_granted = false,
           consent_granted_at = NULL,
           shared_summary_opt_in = false,
           basket_version = basket_version + 1,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND id = $2::uuid
       RETURNING revision::text AS revision`,
      [privateScope.workspace_id, existing.id],
    );
    nextRevision = BigInt(upd.rows[0]!.revision);
    revoked = true;
  }

  if (options.auditEnabled !== false && options.auditDb) {
    const auditDb = options.auditDb;
    registerAfterCommit(tx, async () => {
      await audit(
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.PERSONAL_INFLATION_CONSENT_REVOKE,
          result: "success",
          ip: sanitizeAuditIp(options.ip ?? null),
          userAgent: sanitizeAuditUserAgent(options.userAgent ?? null),
          at: new Date().toISOString(),
          scope: privateScope,
        },
        { db: auditDb },
      ).catch(() => undefined);
    });
  }

  return {
    revoked,
    consentGranted: false,
    sharedSummaryOptIn: false,
    revision: nextRevision.toString(10),
  };
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
  }>(
    `SELECT base_currency, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone?.trim() || "UTC",
  };
}

function normalizeCadence(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  if (lowered === "annual") return "yearly";
  return lowered;
}

function buildDefaultPeriods(today: Day): {
  readonly base: Period;
  readonly current: Period;
} {
  const year = Number.parseInt(today.slice(0, 4), 10);
  const month = Number.parseInt(today.slice(5, 7), 10);
  const thisMonthIdx = year * 12 + (month - 1);
  const prevMonthIdx = thisMonthIdx - 1;

  const fmtMonthStart = (idx: number): Day => {
    const y = Math.floor(idx / 12);
    const m = ((idx % 12) + 12) % 12 + 1;
    return assertIsoDay(
      `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`,
    );
  };

  return {
    current: {
      from: fmtMonthStart(prevMonthIdx),
      to: fmtMonthStart(thisMonthIdx),
    },
    base: {
      from: fmtMonthStart(prevMonthIdx - 12),
      to: fmtMonthStart(thisMonthIdx - 12),
    },
  };
}

function assertValidPeriod(period: Period, label: string): Period {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      `${label} period requires 'from' strictly before 'to' ([from, to))`,
      { code: "INVALID_DATE_RANGE" },
    );
  }
  return { from, to };
}

function clampLabel(raw: string, maxLen = 240): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "Unnamed item";
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

function isVariableNativeSeries(amounts: readonly bigint[]): boolean {
  if (amounts.length <= 1) return false;
  const distinct = new Set<bigint>(amounts);
  if (distinct.size <= 1) return false;
  if (amounts.length <= 2) return true;
  if (distinct.size > 2) return true;

  let transitions = 0;
  for (let i = 1; i < amounts.length; i += 1) {
    if (amounts[i] !== amounts[i - 1]) {
      transitions += 1;
      if (transitions > 1) return true;
    }
  }
  return false;
}

function hasFixedNotesMarker(notesList: readonly (string | null)[]): boolean {
  for (const note of notesList) {
    if (!note) continue;
    if (FIXED_BILL_NOTES_RE.test(note)) {
      return true;
    }
  }
  return false;
}

function hasVariableNotesMarker(notesList: readonly (string | null)[]): boolean {
  for (const note of notesList) {
    if (!note) continue;
    if (VARIABLE_BILL_NOTES_RE.test(note) && !FIXED_BILL_NOTES_RE.test(note)) {
      return true;
    }
  }
  return false;
}

async function resolveHistoricalFixing(
  tx: Tx,
  params: {
    readonly scopeIds: readonly Id[];
    readonly fromCurrency: SupportedCurrency;
    readonly toCurrency: SupportedCurrency;
    readonly onOrBefore: Day;
  },
): Promise<Quote | null> {
  const windowStart = addCalendarDays(params.onOrBefore, -FX_LOOKBACK_DAYS);
  const pair = `${params.fromCurrency}/${params.toCurrency}`;

  const mqRes = await tx.client.query<{
    source: string;
    effective_day: string;
    quoted_at: Date | string | null;
    rate_n: string;
    rate_d: string;
  }>(
    `SELECT
       source,
       effective_day::text AS effective_day,
       quoted_at,
       value_n::text AS rate_n,
       value_d::text AS rate_d
     FROM public.market_quotes
     WHERE currency = $1::text
       AND instrument IN ($2::text, $3::text)
       AND basis = 'fixing'
       AND is_current = true
       AND interval = '1day'
       AND effective_day >= $4::date
       AND effective_day <= $5::date
     ORDER BY effective_day DESC, quoted_at DESC
     LIMIT 1`,
    [params.toCurrency, params.fromCurrency, pair, windowStart, params.onOrBefore],
  );

  let best: { readonly day: Day; readonly quote: Quote } | null = null;
  const mqRow = mqRes.rows[0];
  if (mqRow) {
    const day = assertIsoDay(String(mqRow.effective_day).slice(0, 10));
    best = {
      day,
      quote: {
        instrument: pair,
        currency: params.toCurrency,
        value: reducePositiveRatio(BigInt(mqRow.rate_n), BigInt(mqRow.rate_d)),
        at:
          mqRow.quoted_at instanceof Date
            ? mqRow.quoted_at.toISOString()
            : `${day}T00:00:00.000Z`,
        source: mqRow.source || "market_quotes",
        basis: "fixing",
      },
    };
  }

  if (params.scopeIds.length > 0) {
    const snapRes = await tx.client.query<{
      source: string;
      effective_day: string;
      quoted_at: Date | string | null;
      rate_n: string;
      rate_d: string;
    }>(
      `SELECT
         source,
         effective_day::text AS effective_day,
         quoted_at,
         rate_n::text AS rate_n,
         rate_d::text AS rate_d
       FROM public.fx_snapshots
       WHERE scope_id = ANY($1::uuid[])
         AND to_currency = $2::text
         AND from_currency = $3::text
         AND basis = 'fixing'
         AND effective_day >= $4::date
         AND effective_day <= $5::date
       ORDER BY effective_day DESC, quoted_at DESC
       LIMIT 1`,
      [
        [...params.scopeIds],
        params.toCurrency,
        params.fromCurrency,
        windowStart,
        params.onOrBefore,
      ],
    );
    const snapRow = snapRes.rows[0];
    if (snapRow) {
      const day = assertIsoDay(String(snapRow.effective_day).slice(0, 10));
      if (!best || day > best.day) {
        best = {
          day,
          quote: {
            instrument: pair,
            currency: params.toCurrency,
            value: reducePositiveRatio(
              BigInt(snapRow.rate_n),
              BigInt(snapRow.rate_d),
            ),
            at:
              snapRow.quoted_at instanceof Date
                ? snapRow.quoted_at.toISOString()
                : `${day}T00:00:00.000Z`,
            source: snapRow.source || "fx_snapshots",
            basis: "fixing",
          },
        };
      }
    }
  }

  return best ? best.quote : null;
}

async function computeTotalConsumptionSpend(
  tx: Tx,
  params: {
    readonly scopeIds: readonly Id[];
    readonly period: Period;
    readonly baseCurrency: SupportedCurrency;
    readonly unmatchedPaidOccurrencesBaseMinor: bigint;
    readonly hasUnmatchedMissingFx: boolean;
    readonly includeTransactionIds: readonly Id[];
    readonly excludeTransactionIds?: readonly Id[];
  },
): Promise<{ readonly totalMinor: bigint | null; readonly fxIncomplete: boolean }> {
  if (params.hasUnmatchedMissingFx) {
    return { totalMinor: null, fxIncomplete: true };
  }
  if (params.scopeIds.length === 0) {
    return { totalMinor: 0n, fxIncomplete: false };
  }
  const excludedTxIds = [
    ...new Set((params.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];

  const res = await tx.client.query<{
    line_id: string;
    transaction_id: string;
    scope_id: string;
    source_minor: string;
    effective_base_minor: string | null;
    is_transfer: boolean;
  }>(
    `WITH base_tx AS (
       SELECT
         t.id,
         t.workspace_id,
         t.scope_id,
         t.category_id,
         t.currency,
         t.base_currency,
         t.amount_minor AS source_minor,
         CASE
           WHEN t.currency = $4::text THEN t.amount_minor
           WHEN t.base_currency = $4::text AND t.base_amount_minor IS NOT NULL THEN t.base_amount_minor
           ELSE NULL
         END AS effective_base_minor,
         EXISTS (
           SELECT 1
           FROM public.transfer_pairs AS tp
           JOIN public.transactions AS lt
             ON lt.workspace_id = tp.workspace_id
            AND lt.scope_id = tp.scope_id
            AND lt.id = tp.left_transaction_id
            AND lt.status = 'posted'
            AND lt.voided_at IS NULL
           JOIN public.transactions AS rt
             ON rt.workspace_id = tp.workspace_id
            AND rt.scope_id = tp.scope_id
            AND rt.id = tp.right_transaction_id
            AND rt.status = 'posted'
            AND rt.voided_at IS NULL
           WHERE tp.workspace_id = t.workspace_id
             AND tp.scope_id = t.scope_id
             AND tp.status = 'confirmed'
             AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
         ) AS is_paired_transfer
       FROM public.transactions AS t
       WHERE t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.posting_kind = 'ordinary'
         AND t.scope_id = ANY($1::uuid[])
         AND NOT (t.id = ANY($6::uuid[]))
         AND (
           t.id = ANY($5::uuid[])
           OR (
             t.booked_on >= $2::date
             AND t.booked_on < $3::date
             AND NOT EXISTS (
               SELECT 1
               FROM public.flow_occurrences AS fo_out
               WHERE fo_out.workspace_id = t.workspace_id
                 AND fo_out.scope_id = t.scope_id
                 AND fo_out.transaction_id = t.id
                 AND fo_out.state = 'paid'
                 AND (fo_out.due_on < $2::date OR fo_out.due_on >= $3::date)
             )
             AND NOT EXISTS (
               SELECT 1
               FROM public.vehicle_energy AS ve_out
               WHERE ve_out.workspace_id = t.workspace_id
                 AND ve_out.scope_id = t.scope_id
                 AND ve_out.transaction_id = t.id
                 AND (ve_out.day < $2::date OR ve_out.day >= $3::date)
             )
           )
         )
     ),
     expanded AS (
       SELECT
         bt.id::text AS line_id,
         bt.id::text AS transaction_id,
         bt.scope_id,
         bt.source_minor::text AS source_minor,
         bt.effective_base_minor::text AS effective_base_minor,
         (bt.is_paired_transfer OR COALESCE(c.kind = 'transfer', false)) AS is_transfer
       FROM base_tx AS bt
       LEFT JOIN public.categories AS c
         ON c.workspace_id = bt.workspace_id
        AND c.scope_id = bt.scope_id
        AND c.id = bt.category_id
       WHERE NOT EXISTS (
         SELECT 1
         FROM public.splits AS s
         WHERE s.workspace_id = bt.workspace_id
           AND s.scope_id = bt.scope_id
           AND s.transaction_id = bt.id
       )
       UNION ALL
       SELECT
         s.id::text AS line_id,
         bt.id::text AS transaction_id,
         bt.scope_id,
         s.amount_minor::text AS source_minor,
         CASE
           WHEN bt.currency = $4::text THEN s.amount_minor::text
           WHEN bt.base_currency = $4::text AND bt.effective_base_minor IS NOT NULL THEN s.base_amount_minor::text
           ELSE NULL
         END AS effective_base_minor,
         (bt.is_paired_transfer OR COALESCE(sc.kind = 'transfer', false)) AS is_transfer
       FROM base_tx AS bt
       JOIN public.splits AS s
         ON s.workspace_id = bt.workspace_id
        AND s.scope_id = bt.scope_id
        AND s.transaction_id = bt.id
       LEFT JOIN public.categories AS sc
         ON sc.workspace_id = s.workspace_id
        AND sc.scope_id = s.scope_id
        AND sc.id = s.category_id
     )
     SELECT
       line_id,
       transaction_id,
       scope_id,
       source_minor,
       effective_base_minor,
       is_transfer
     FROM expanded
     ORDER BY line_id ASC`,
    [
      [...params.scopeIds],
      params.period.from,
      params.period.to,
      params.baseCurrency,
      [...params.includeTransactionIds],
      excludedTxIds,
    ],
  );

  let fxIncomplete = false;
  const lines = res.rows.map((r) => {
    const sourceMinor = assertPgBigInt(BigInt(r.source_minor), "total spend source");
    if (!r.is_transfer && sourceMinor < 0n && r.effective_base_minor === null) {
      fxIncomplete = true;
    }
    const signedBase =
      r.effective_base_minor !== null ? BigInt(r.effective_base_minor) : 0n;
    return {
      id: r.line_id,
      transactionId: r.transaction_id,
      splitId: r.line_id !== r.transaction_id ? r.line_id : null,
      sourceMinor,
      signedBaseMinor: signedBase,
      isTransfer: Boolean(r.is_transfer),
    };
  });

  if (fxIncomplete) {
    return { totalMinor: null, fxIncomplete: true };
  }

  const nonTransferLines = lines.filter((l) => !l.isTransfer);
  if (nonTransferLines.length > 0) {
    const txIds = [...new Set(nonTransferLines.map((l) => l.transactionId))].sort();

    const plRes = await tx.client.query<{
      transaction_id: string;
      split_id: string | null;
      kind: PersonalLoanKind;
      principal_minor: string;
    }>(
      `SELECT
         transaction_id::text AS transaction_id,
         split_id::text AS split_id,
         kind,
         principal_minor::text AS principal_minor
       FROM public.personal_loans
       WHERE scope_id = ANY($1::uuid[])
         AND transaction_id = ANY($2::uuid[])
       ORDER BY id ASC`,
      [[...params.scopeIds], txIds],
    );
    if (plRes.rows.length > 0) {
      const loanInputs: PersonalLoanLineAdjustmentInput[] = plRes.rows.map((r) => ({
        transactionId: r.transaction_id,
        splitId: r.split_id,
        kind: r.kind,
        principalMinor: assertPgBigInt(
          BigInt(r.principal_minor),
          "inflation personal loan principal",
        ),
      }));
      applyPersonalLoanAdjustmentsToLines(nonTransferLines, loanInputs, {
        cautious: false,
      });
    }

    const psRes = await tx.client.query<{
      transaction_id: string;
      claim_kind: PersonalLoanKind;
      amount_minor: string;
    }>(
      `SELECT
         ps.transaction_id::text AS transaction_id,
         pl.kind AS claim_kind,
         ps.amount_minor::text AS amount_minor
       FROM public.personal_settlements AS ps
       JOIN public.personal_loans AS pl
         ON pl.workspace_id = ps.workspace_id
        AND pl.scope_id = ps.scope_id
        AND pl.id = ps.claim_id
       WHERE ps.scope_id = ANY($1::uuid[])
         AND ps.transaction_id = ANY($2::uuid[])
       ORDER BY ps.id ASC`,
      [[...params.scopeIds], txIds],
    );
    if (psRes.rows.length > 0) {
      const settleInputs: PersonalSettlementLineAdjustmentInput[] = psRes.rows.map(
        (r) => ({
          transactionId: r.transaction_id,
          claimKind: r.claim_kind,
          amountMinor: assertPgBigInt(
            BigInt(r.amount_minor),
            "inflation personal settlement amount",
          ),
        }),
      );
      applyPersonalSettlementAdjustmentsToLines(nonTransferLines, settleInputs);
    }

    const rdRes = await tx.client.query<{
      transaction_id: string;
      kind: "received" | "refunded";
      minor: string;
    }>(
      `SELECT
         rd.transaction_id::text AS transaction_id,
         rd.kind,
         rd.minor::text AS minor
       FROM public.rental_deposits AS rd
       WHERE rd.scope_id = ANY($1::uuid[])
         AND rd.transaction_id = ANY($2::uuid[])
         AND rd.kind IN ('received', 'refunded')
       ORDER BY rd.id ASC`,
      [[...params.scopeIds], txIds],
    );
    if (rdRes.rows.length > 0) {
      const depInputs: PersonalSettlementLineAdjustmentInput[] = rdRes.rows.map(
        (r) => ({
          transactionId: r.transaction_id,
          claimKind: r.kind === "refunded" ? "borrowed" : "lent",
          amountMinor: assertPgBigInt(
            BigInt(r.minor),
            "inflation rental deposit minor",
          ),
        }),
      );
      applyPersonalSettlementAdjustmentsToLines(nonTransferLines, depInputs);
    }
  }

  let totalSpend = params.unmatchedPaidOccurrencesBaseMinor;
  for (const line of nonTransferLines) {
    if (line.signedBaseMinor < 0n) {
      totalSpend = assertPgBigInt(
        totalSpend + -line.signedBaseMinor,
        "period total consumption spend",
      );
    }
  }
  return { totalMinor: totalSpend, fxIncomplete: false };
}

export interface GetPersonalInflationOptions {
  /**
   * Optional transaction and document IDs to exclude before Level 1, Level 2,
   * and total-spend aggregation (used strictly by AI/MCP isolation views for
   * guardian-only child allowances without altering normal personal inflation UI).
   */
  readonly excludeTransactionIds?: readonly Id[];
  readonly excludeDocumentIds?: readonly Id[];
}

async function evaluatePersonalInflationInternal(
  tx: Tx,
  params: {
    readonly view: View;
    readonly base: Period;
    readonly current: Period;
    readonly level: 1 | 2;
    readonly includeTotalChange: boolean;
    readonly excludeTransactionIds?: readonly Id[];
    readonly excludeDocumentIds?: readonly Id[];
  },
): Promise<EvaluatedPersonalInflation> {
  const safeView = parseViewParam(params.view, "all");
  const base = assertValidPeriod(params.base, "Base");
  const current = assertValidPeriod(params.current, "Current");
  const excludedTxIds = [
    ...new Set((params.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];
  const excludedTxIdSet = new Set<string>(excludedTxIds);
  const excludedDocIds = [
    ...new Set((params.excludeDocumentIds ?? []).filter((id) => isUuid(id))),
  ];

  if (params.level !== 1 && params.level !== 2) {
    throw new ValidationError("Personal inflation level must be 1 or 2", {
      code: "INVALID_INFLATION_LEVEL",
    });
  }

  if (!(await enabled(tx, "personal_inflation"))) {
    throw new ForbiddenError(
      "Module 'personal_inflation' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  const privateBasketRow = await loadPrivateInflationBasketRow(tx, false);

  if (params.level === 2) {
    if (!(await enabled(tx, "receipts_invoices"))) {
      throw new ForbiddenError(
        "Module 'receipts_invoices' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
    if (!privateBasketRow || privateBasketRow.consent_granted !== true) {
      throw new ForbiddenError(
        "Personal inflation level 2 requires explicit receipt basket consent",
        { code: "PERSONAL_INFLATION_LEVEL2_CONSENT_REQUIRED" },
      );
    }
  }

  const meta = await getWorkspaceMeta(tx);
  const asOf = getTodayInTimeZone(meta.timezone);
  const scopeIds = await visibleScopes(tx, safeView);
  const calcVersion =
    params.level === 2
      ? PERSONAL_INFLATION_L2_CALC_VERSION
      : PERSONAL_INFLATION_CALC_VERSION;

  const assumptions =
    params.level === 2
      ? [
          "Level 2 consented personal inflation combining deterministic Level 1 recurring/energy items with confirmed receipt-item basket SKUs",
          "Fixed-base Laspeyres index on matched comparable items: sum(p1*q0)/sum(p0*q0) - 1",
          "Price delta = sum((p1 - p0)*q0), quantity delta = matchedChange - priceDelta, mix delta = totalChange - priceDelta - quantityDelta",
          "Receipt line amounts use exact post-discount amount_minor (gross_minor - discount_minor) and quantity_milli normalized to kg, l, or piece",
          "Pack-size changes on the same SKU and canonical unit remain comparable and flag shrinkflation when pack size shrinks while unit price rises",
          "Receipt lines whose linked transaction is already covered in Level 1 are excluded to prevent double counting",
          "Shared view ('ours') never exposes private SKU identifiers; explicit sharedSummaryOptIn exposes only an anonymized aggregate summary",
        ]
      : [
          "Level 1 deterministic personal inflation (no OCR, no AI, no external calls)",
          "Fixed-base Laspeyres index on matched comparable items: sum(p1*q0)/sum(p0*q0) - 1",
          "Price delta = sum((p1 - p0)*q0), quantity delta = matchedChange - priceDelta, mix delta = totalChange - priceDelta - quantityDelta",
          "Recurring bills, contracts, and subscriptions deduplicated by unified Task 11 series identity",
          "Variable bills without quantity and without fixed tariff are excluded as non-comparable",
          "Vehicle fuel (L) and EV charging (kWh) unit prices are quantity-weighted by total quantity per carrier and currency",
        ];

  const reportMissing: string[] = [];
  const addMissing = (code: string) => {
    if (!reportMissing.includes(code)) reportMissing.push(code);
  };

  if (scopeIds.length === 0) {
    addMissing("no_comparable_items");
    const emptyInflation: Inflation = {
      rate: null,
      priceDelta: 0n,
      quantityDelta: 0n,
      mixDelta: null,
      matched: 0,
      excluded: 0,
    };
    return {
      level: params.level,
      view: safeView,
      base,
      current,
      includeTotalChange: params.includeTotalChange,
      report: {
        value: emptyInflation,
        period: current,
        currency: meta.baseCurrency,
        complete: false,
        missing: reportMissing,
        sources: [],
        asOf,
        version: calcVersion,
        assumptions,
      },
      matchedBaseSpendMinor: 0n,
      matchedCurrentSpendMinor: 0n,
      baseTotalSpendMinor: params.includeTotalChange ? 0n : null,
      currentTotalSpendMinor: params.includeTotalChange ? 0n : null,
      coverageRatio: null,
      contributions: [],
      exclusions: [],
      sourceRefs: [],
      basketSummary:
        safeView === "ours"
          ? null
          : privateBasketRow
            ? {
                exists: true,
                consentGranted: Boolean(privateBasketRow.consent_granted),
                basketVersion: BigInt(privateBasketRow.basket_version).toString(10),
                sharedSummaryOptIn: Boolean(privateBasketRow.shared_summary_opt_in),
                shrinkflationCount: 0,
              }
            : {
                exists: false,
                consentGranted: false,
                basketVersion: "0",
                sharedSummaryOptIn: false,
                shrinkflationCount: 0,
              },
    };
  }

  // 1. Load recurring source metadata across visible scopes
  const contractPayments = await listContractPaymentsForInflation(tx, scopeIds);
  const subsRes = await tx.client.query<{
    id: string;
    scope_id: string;
    label: string;
    cadence: string;
    currency: string;
    notes: string | null;
    revision: string;
  }>(
    `SELECT id, scope_id, label, cadence, currency, notes, revision::text AS revision
     FROM public.subscriptions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = ANY($1::uuid[])
     ORDER BY id ASC`,
    [scopeIds],
  );
  const sfRes = await tx.client.query<{
    id: string;
    scope_id: string;
    label: string;
    cadence: string;
    currency: string;
    notes: string | null;
    revision: string;
  }>(
    `SELECT id, scope_id, label, cadence, currency, notes, revision::text AS revision
     FROM public.scheduled_flows
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = ANY($1::uuid[])
       AND kind = 'expense'
     ORDER BY id ASC`,
    [scopeIds],
  );

  const cpById = new Map<Id, ContractPaymentInflationMeta>(
    contractPayments.map((cp) => [cp.contractPaymentId, cp]),
  );
  const subById = new Map<Id, SubscriptionInflationMeta>(
    subsRes.rows.map((r) => [
      r.id,
      {
        id: r.id,
        scopeId: r.scope_id,
        label: r.label,
        cadence: r.cadence,
        currency: normalizeCurrency(r.currency),
        notes: r.notes,
        revision: BigInt(r.revision).toString(10),
      },
    ]),
  );
  const sfById = new Map<Id, ScheduledFlowInflationMeta>(
    sfRes.rows.map((r) => [
      r.id,
      {
        id: r.id,
        scopeId: r.scope_id,
        label: r.label,
        cadence: r.cadence,
        currency: normalizeCurrency(r.currency),
        notes: r.notes,
        revision: BigInt(r.revision).toString(10),
      },
    ]),
  );

  // 2. Load recurring flow_occurrences in base and current windows
  const loadOccurrencesInPeriod = async (
    period: Period,
  ): Promise<RecurringOccurrenceRow[]> => {
    const res = await tx.client.query<RecurringOccurrenceRow>(
      `SELECT
         fo.id,
         fo.scope_id,
         fo.occurrence_key,
         fo.due_on::text AS due_on,
         fo.amount_minor::text AS amount_minor,
         fo.currency,
         fo.state,
         fo.scheduled_flow_id,
         fo.subscription_id,
         fo.contract_payment_id,
         fo.transaction_id,
         fo.revision::text AS revision,
         t.booked_on::text AS tx_booked_on,
         t.amount_minor::text AS tx_amount_minor,
         t.base_amount_minor::text AS tx_base_amount_minor,
         t.base_currency AS tx_base_currency,
         t.currency AS tx_currency,
         t.status AS tx_status,
         t.voided_at AS tx_voided_at,
         t.posting_kind AS tx_posting_kind,
         CASE
           WHEN t.id IS NULL THEN NULL
           ELSE (
             EXISTS (
               SELECT 1
               FROM public.transfer_pairs AS tp
               JOIN public.transactions AS lt
                 ON lt.workspace_id = tp.workspace_id
                AND lt.scope_id = tp.scope_id
                AND lt.id = tp.left_transaction_id
                AND lt.status = 'posted'
                AND lt.voided_at IS NULL
               JOIN public.transactions AS rt
                 ON rt.workspace_id = tp.workspace_id
                AND rt.scope_id = tp.scope_id
                AND rt.id = tp.right_transaction_id
                AND rt.status = 'posted'
                AND rt.voided_at IS NULL
               WHERE tp.workspace_id = t.workspace_id
                 AND tp.scope_id = t.scope_id
                 AND tp.status = 'confirmed'
                 AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
             )
             OR COALESCE(c.kind = 'transfer', false)
           )
         END AS tx_is_transfer
       FROM public.flow_occurrences AS fo
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = fo.workspace_id
        AND t.scope_id = fo.scope_id
        AND t.id = fo.transaction_id
       LEFT JOIN public.categories AS c
         ON c.workspace_id = t.workspace_id
        AND c.scope_id = t.scope_id
        AND c.id = t.category_id
       WHERE fo.workspace_id = app_rls.ctx_workspace_id()
         AND fo.scope_id = ANY($1::uuid[])
         AND fo.due_on >= $2::date
         AND fo.due_on < $3::date
         AND (
           fo.scheduled_flow_id IS NOT NULL
           OR fo.subscription_id IS NOT NULL
           OR fo.contract_payment_id IS NOT NULL
         )
       ORDER BY fo.due_on ASC, (fo.transaction_id IS NULL) ASC, fo.occurrence_key ASC, fo.id ASC`,
      [scopeIds, period.from, period.to],
    );
    return res.rows;
  };

  const [baseOccRows, curOccRows] = await Promise.all([
    loadOccurrencesInPeriod(base),
    loadOccurrencesInPeriod(current),
  ]);

  // 3. Union-Find to establish canonical Task 11 series identity across linked sources
  const ufParent = new Map<string, string>();
  const ensureNode = (node: string): string => {
    if (!ufParent.has(node)) ufParent.set(node, node);
    return node;
  };
  const findRoot = (node: string): string => {
    ensureNode(node);
    let cur = node;
    while (ufParent.get(cur) !== cur) {
      const p = ufParent.get(cur)!;
      const gp = ufParent.get(p)!;
      ufParent.set(cur, gp);
      cur = gp;
    }
    return cur;
  };
  const uniteNodes = (a: string, b: string): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra === rb) return;
    if (ra < rb) ufParent.set(rb, ra);
    else ufParent.set(ra, rb);
  };

  for (const cp of contractPayments) {
    const cpNode = `cp:${cp.contractPaymentId}`;
    ensureNode(cpNode);
    if (cp.scheduledFlowId) uniteNodes(cpNode, `sf:${cp.scheduledFlowId}`);
    if (cp.effectiveSubscriptionId) {
      uniteNodes(cpNode, `sub:${cp.effectiveSubscriptionId}`);
    }
  }
  for (const sub of subById.values()) ensureNode(`sub:${sub.id}`);
  for (const sf of sfById.values()) ensureNode(`sf:${sf.id}`);

  for (const row of [...baseOccRows, ...curOccRows]) {
    const nodes: string[] = [];
    if (row.scheduled_flow_id) nodes.push(`sf:${row.scheduled_flow_id}`);
    if (row.subscription_id) nodes.push(`sub:${row.subscription_id}`);
    if (row.contract_payment_id) nodes.push(`cp:${row.contract_payment_id}`);
    for (let i = 1; i < nodes.length; i += 1) {
      uniteNodes(nodes[0]!, nodes[i]!);
    }
  }

  // Group linked definitions per canonical series component
  interface SeriesComponentMeta {
    readonly root: string;
    readonly contractPayments: ContractPaymentInflationMeta[];
    readonly subscriptions: SubscriptionInflationMeta[];
    readonly scheduledFlows: ScheduledFlowInflationMeta[];
  }
  const components = new Map<string, SeriesComponentMeta>();
  const getComponent = (root: string): SeriesComponentMeta => {
    let comp = components.get(root);
    if (!comp) {
      comp = {
        root,
        contractPayments: [],
        subscriptions: [],
        scheduledFlows: [],
      };
      components.set(root, comp);
    }
    return comp;
  };

  for (const cp of contractPayments) {
    getComponent(findRoot(`cp:${cp.contractPaymentId}`)).contractPayments.push(cp);
  }
  for (const sub of subById.values()) {
    getComponent(findRoot(`sub:${sub.id}`)).subscriptions.push(sub);
  }
  for (const sf of sfById.values()) {
    getComponent(findRoot(`sf:${sf.id}`)).scheduledFlows.push(sf);
  }

  const resolveOccurrenceComponentRoot = (row: RecurringOccurrenceRow): string | null => {
    if (row.contract_payment_id) return findRoot(`cp:${row.contract_payment_id}`);
    if (row.subscription_id) return findRoot(`sub:${row.subscription_id}`);
    if (row.scheduled_flow_id) return findRoot(`sf:${row.scheduled_flow_id}`);
    return null;
  };

  // Deduplicate paid & planned occurrences per (componentRoot, currency) inside each period
  interface PeriodSeriesBucket {
    readonly paidByDedupKey: Map<string, SettledOccurrenceItem>;
    readonly seenTxIds: Set<string>;
    plannedCount: number;
  }

  const seriesBuckets = new Map<
    string,
    {
      readonly root: string;
      readonly currency: SupportedCurrency;
      readonly base: PeriodSeriesBucket;
      readonly current: PeriodSeriesBucket;
    }
  >();

  const getSeriesBucket = (root: string, currency: SupportedCurrency) => {
    const k = `${root}|${currency}`;
    let entry = seriesBuckets.get(k);
    if (!entry) {
      entry = {
        root,
        currency,
        base: { paidByDedupKey: new Map(), seenTxIds: new Set(), plannedCount: 0 },
        current: { paidByDedupKey: new Map(), seenTxIds: new Set(), plannedCount: 0 },
      };
      seriesBuckets.set(k, entry);
    }
    return entry;
  };

  const fxQuoteCache = new Map<string, Quote | null>();
  const resolveFxCached = async (
    fromCcy: SupportedCurrency,
    onOrBefore: Day,
  ): Promise<Quote | null> => {
    const cacheKey = `${fromCcy}:${onOrBefore}`;
    if (fxQuoteCache.has(cacheKey)) {
      return fxQuoteCache.get(cacheKey) ?? null;
    }
    const quote = await resolveHistoricalFixing(tx, {
      scopeIds,
      fromCurrency: fromCcy,
      toCurrency: meta.baseCurrency,
      onOrBefore,
    });
    fxQuoteCache.set(cacheKey, quote);
    return quote;
  };

  let baseUnmatchedPaidBaseMinor = 0n;
  let baseUnmatchedMissingFx = false;
  let currentUnmatchedPaidBaseMinor = 0n;
  let currentUnmatchedMissingFx = false;

  const absorbOccurrenceRows = async (
    rows: readonly RecurringOccurrenceRow[],
    which: "base" | "current",
  ): Promise<void> => {
    const globalSeenTxInPeriod = new Set<string>();
    for (const row of rows) {
      const root = resolveOccurrenceComponentRoot(row);
      if (!root) continue;

      if (row.state === "cancelled") continue;

      const dueOn = assertIsoDay(String(row.due_on).slice(0, 10));
      if (row.state === "planned") {
        const foAmount = BigInt(row.amount_minor);
        if (foAmount >= 0n) continue; // ignore planned inflows
        const ccy = normalizeCurrency(row.currency);
        const bucket = getSeriesBucket(root, ccy)[which];
        bucket.plannedCount += 1;
        continue;
      }

      // Confirmed paid occurrence (`state === 'paid'`)
      let nativeMinor: bigint;
      let nativeCurrency: SupportedCurrency;
      let baseMinor: bigint | null;
      let settledDay: Day = dueOn;

      if (row.transaction_id !== null) {
        if (excludedTxIdSet.has(row.transaction_id)) {
          continue;
        }
        if (
          row.tx_status !== "posted" ||
          row.tx_voided_at !== null ||
          row.tx_posting_kind !== "ordinary" ||
          row.tx_is_transfer === true
        ) {
          continue;
        }
        const txAmount = BigInt(row.tx_amount_minor ?? "0");
        if (txAmount >= 0n) continue; // not an expense outflow
        nativeMinor = assertPgBigInt(-txAmount, "matched tx outflow");
        nativeCurrency = normalizeCurrency(row.tx_currency ?? row.currency);
        settledDay = row.tx_booked_on
          ? assertIsoDay(String(row.tx_booked_on).slice(0, 10))
          : dueOn;
        if (nativeCurrency === meta.baseCurrency) {
          baseMinor = nativeMinor;
        } else if (
          row.tx_base_amount_minor !== null &&
          row.tx_base_currency !== null &&
          normalizeCurrency(row.tx_base_currency) === meta.baseCurrency
        ) {
          const baseSigned = BigInt(row.tx_base_amount_minor);
          baseMinor = baseSigned < 0n ? -baseSigned : baseSigned;
        } else {
          baseMinor = null;
        }
      } else {
        const foAmount = BigInt(row.amount_minor);
        if (foAmount >= 0n) continue; // ignore inflows
        nativeMinor = assertPgBigInt(-foAmount, "paid occurrence outflow");
        nativeCurrency = normalizeCurrency(row.currency);
        if (nativeCurrency === meta.baseCurrency) {
          baseMinor = nativeMinor;
        } else {
          const quote = await resolveFxCached(nativeCurrency, dueOn);
          baseMinor = quote
            ? convertMoney({ minor: nativeMinor, currency: nativeCurrency }, quote)
                .minor
            : null;
        }
      }

      const bucket = getSeriesBucket(root, nativeCurrency)[which];
      const dedupKey = `${row.scope_id}\0${dueOn}`;
      // Prevent counting the exact same settled transaction or exact same (series, dueOn) twice!
      if (bucket.paidByDedupKey.has(dedupKey)) {
        continue;
      }
      if (row.transaction_id !== null) {
        if (
          bucket.seenTxIds.has(row.transaction_id) ||
          globalSeenTxInPeriod.has(row.transaction_id)
        ) {
          continue;
        }
        bucket.seenTxIds.add(row.transaction_id);
        globalSeenTxInPeriod.add(row.transaction_id);
      }

      bucket.paidByDedupKey.set(dedupKey, {
        id: row.id,
        scopeId: row.scope_id,
        day: settledDay,
        dueOn,
        nativeMinor,
        nativeCurrency,
        baseMinor,
        transactionId: row.transaction_id,
        revision: BigInt(row.revision).toString(10),
        occurrenceKey: row.occurrence_key.trim(),
      });
    }
  };

  await absorbOccurrenceRows(baseOccRows, "base");
  await absorbOccurrenceRows(curOccRows, "current");

  // 4. Evaluate recurring series comparability and build PricePairs + Exclusions
  interface PendingPairMeta {
    readonly pair: PricePair;
    readonly label: string;
    readonly sourceKind: PersonalInflationSourceKind;
    readonly cadence: string | null;
    readonly unit: string;
    readonly currency: SupportedCurrency;
    readonly sources: readonly PersonalInflationSourceRefDto[];
    readonly shrinkflation?: boolean;
    readonly basePack?: Qty;
    readonly currentPack?: Qty;
    readonly packSizeChangeRatio?: Ratio;
  }

  const pendingPairs: PendingPairMeta[] = [];
  const exclusions: PersonalInflationExclusionDto[] = [];
  const baseIncludedTxIds = new Set<Id>();
  const currentIncludedTxIds = new Set<Id>();
  interface AcceptedTxCoverage {
    coveredNativeMinor: bigint;
    txNativeAbs: bigint;
    fullTxCovered: boolean;
    readonly sourceKinds: Set<string>;
  }
  const acceptedTxCoverage = new Map<Id, AcceptedTxCoverage>();

  const pushExclusion = (
    key: string,
    label: string,
    sourceKind: PersonalInflationSourceKind,
    reason: PersonalInflationExclusionReason,
    detail: string | null = null,
  ) => {
    exclusions.push({ key, label: clampLabel(label), sourceKind, reason, detail });
  };

  const sortedSeriesEntries = [...seriesBuckets.values()].sort((a, b) => {
    if (a.root !== b.root) return a.root < b.root ? -1 : 1;
    return a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0;
  });

  for (const series of sortedSeriesEntries) {
    const comp = components.get(series.root);
    const cps = comp?.contractPayments ?? [];
    const subs = comp?.subscriptions ?? [];
    const sfs = comp?.scheduledFlows ?? [];

    const sourceKind: PersonalInflationSourceKind =
      cps.length > 0
        ? "contract"
        : subs.length > 0
          ? "subscription"
          : "scheduled_flow";

    const label = clampLabel(
      subs[0]?.label ??
        (cps[0] ? `${cps[0].contractName} · ${cps[0].paymentLabel}` : undefined) ??
        sfs[0]?.label ??
        series.root,
    );

    const seriesKey = `recurring:${series.root}:${series.currency}`;

    const basePaid = [...series.base.paidByDedupKey.values()].sort((a, b) =>
      a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : a.id < b.id ? -1 : 1,
    );
    const curPaid = [...series.current.paidByDedupKey.values()].sort((a, b) =>
      a.dueOn < b.dueOn ? -1 : a.dueOn > b.dueOn ? 1 : a.id < b.id ? -1 : 1,
    );

    // 4a. Unverified OCR/AI draft contract -> exclude before affecting total spend / mixDelta
    if (cps.some((cp) => !cp.contractVerified)) {
      pushExclusion(seriesKey, label, sourceKind, "unconfirmed", "contract_unverified");
      continue;
    }

    // Reconcile verified paid occurrences into period total spend & boundary attribution
    for (const occ of basePaid) {
      if (occ.transactionId !== null) {
        baseIncludedTxIds.add(occ.transactionId);
      } else if (occ.baseMinor === null) {
        baseUnmatchedMissingFx = true;
      } else {
        baseUnmatchedPaidBaseMinor = assertPgBigInt(
          baseUnmatchedPaidBaseMinor + occ.baseMinor,
          "base unmatched paid sum",
        );
      }
    }
    for (const occ of curPaid) {
      if (occ.transactionId !== null) {
        currentIncludedTxIds.add(occ.transactionId);
      } else if (occ.baseMinor === null) {
        currentUnmatchedMissingFx = true;
      } else {
        currentUnmatchedPaidBaseMinor = assertPgBigInt(
          currentUnmatchedPaidBaseMinor + occ.baseMinor,
          "current unmatched paid sum",
        );
      }
    }

    // 4b. Cadence comparability check (normalize 'annual' === 'yearly')
    const cadences = new Set<string>();
    for (const cp of cps) cadences.add(normalizeCadence(cp.cadence));
    for (const sub of subs) cadences.add(normalizeCadence(sub.cadence));
    for (const sf of sfs) cadences.add(normalizeCadence(sf.cadence));

    if (cadences.has("once")) {
      pushExclusion(seriesKey, label, sourceKind, "non_recurring_once", "cadence:once");
      continue;
    }
    if (cadences.size > 1) {
      pushExclusion(
        seriesKey,
        label,
        sourceKind,
        "cadence_mismatch",
        [...cadences].sort().join(","),
      );
      continue;
    }
    const canonicalCadence = [...cadences][0] ?? "monthly";

    // 4c. Require confirmed paid occurrences in BOTH base and current periods
    if (basePaid.length === 0 && curPaid.length === 0) {
      if (series.base.plannedCount > 0 || series.current.plannedCount > 0) {
        pushExclusion(seriesKey, label, sourceKind, "unconfirmed", "planned_only");
      }
      continue;
    }
    if (basePaid.length === 0) {
      pushExclusion(
        seriesKey,
        label,
        sourceKind,
        series.base.plannedCount > 0 ? "unconfirmed" : "only_in_current",
        series.base.plannedCount > 0 ? "base_planned_only" : null,
      );
      continue;
    }
    if (curPaid.length === 0) {
      pushExclusion(
        seriesKey,
        label,
        sourceKind,
        series.current.plannedCount > 0 ? "unconfirmed" : "only_in_base",
        series.current.plannedCount > 0 ? "current_planned_only" : null,
      );
      continue;
    }

    // 4d. Variable bill without quantity and without fixed service check
    const allNotes = [
      ...cps.map((cp) => cp.contractNotes),
      ...subs.map((sub) => sub.notes),
      ...sfs.map((sf) => sf.notes),
    ];
    const hasExplicitFixedNote = hasFixedNotesMarker(allNotes);
    const isUtilityContract =
      cps.some((cp) => cp.contractKind === "utilities") && !hasExplicitFixedNote;
    const hasVariableNote = hasVariableNotesMarker(allNotes);
    const baseNativeAmounts = basePaid.map((o) => o.nativeMinor);
    const curNativeAmounts = curPaid.map((o) => o.nativeMinor);

    if (
      isUtilityContract ||
      hasVariableNote ||
      isVariableNativeSeries(baseNativeAmounts) ||
      isVariableNativeSeries(curNativeAmounts)
    ) {
      pushExclusion(
        seriesKey,
        label,
        sourceKind,
        "variable_bill_no_quantity",
        isUtilityContract
          ? "utilities_without_quantity"
          : hasVariableNote
            ? "variable_tariff_note"
            : "varying_bill_amounts_no_quantity",
      );
      continue;
    }

    // 4e. Exact base-currency FX check (NEVER mix currencies!)
    let baseSumMinor = 0n;
    let curSumMinor = 0n;
    let missingFx = false;
    for (const o of basePaid) {
      if (o.baseMinor === null) {
        missingFx = true;
        break;
      }
      baseSumMinor = assertPgBigInt(baseSumMinor + o.baseMinor, "base series sum");
    }
    if (!missingFx) {
      for (const o of curPaid) {
        if (o.baseMinor === null) {
          missingFx = true;
          break;
        }
        curSumMinor = assertPgBigInt(curSumMinor + o.baseMinor, "current series sum");
      }
    }
    if (missingFx || baseSumMinor <= 0n || curSumMinor <= 0n) {
      const fxCode = `missing_fx:${series.currency}/${meta.baseCurrency}`;
      addMissing(fxCode);
      pushExclusion(seriesKey, label, sourceKind, "missing_fx", fxCode);
      continue;
    }

    const baseCycles = BigInt(basePaid.length);
    const curCycles = BigInt(curPaid.length);
    const basePrice = reduceSignedRatio(baseSumMinor, baseCycles);
    const currentPrice = reduceSignedRatio(curSumMinor, curCycles);

    const sources: PersonalInflationSourceRefDto[] = [...basePaid, ...curPaid].map(
      (occ) => ({
        id: occ.occurrenceKey || occ.id,
        kind: sourceKind,
        label,
        day: occ.day,
        version: occ.revision,
      }),
    );

    pendingPairs.push({
      pair: {
        key: seriesKey,
        basePrice,
        currentPrice,
        baseQty: { atoms: baseCycles, scale: 0, unit: "cycle" },
        currentQty: { atoms: curCycles, scale: 0, unit: "cycle" },
      },
      label,
      sourceKind,
      cadence: canonicalCadence,
      unit: "cycle",
      currency: series.currency,
      sources,
    });
    for (const occ of [...basePaid, ...curPaid]) {
      if (occ.transactionId !== null) {
        acceptedTxCoverage.set(occ.transactionId, {
          coveredNativeMinor: occ.nativeMinor,
          txNativeAbs: occ.nativeMinor,
          fullTxCovered: true,
          sourceKinds: new Set([sourceKind]),
        });
      }
    }
  }

  // 5. Vehicle fuel & EV kWh grouped by (carrier, currency) with quantity-weighted prices
  const [baseEnergyBuckets, curEnergyBuckets] = await Promise.all([
    listScopedEnergyCarrierBuckets(tx, {
      scopeIds,
      period: base,
      baseCurrency: meta.baseCurrency,
    }),
    listScopedEnergyCarrierBuckets(tx, {
      scopeIds,
      period: current,
      baseCurrency: meta.baseCurrency,
    }),
  ]);

  const baseEnergyMap = new Map(
    baseEnergyBuckets.map((b) => [`${b.carrier}:${b.currency}`, b]),
  );
  const curEnergyMap = new Map(
    curEnergyBuckets.map((b) => [`${b.carrier}:${b.currency}`, b]),
  );
  for (const b of baseEnergyBuckets) {
    for (const e of b.entries) {
      if (!excludedTxIdSet.has(e.transactionId)) {
        baseIncludedTxIds.add(e.transactionId);
      }
    }
  }
  for (const b of curEnergyBuckets) {
    for (const e of b.entries) {
      if (!excludedTxIdSet.has(e.transactionId)) {
        currentIncludedTxIds.add(e.transactionId);
      }
    }
  }
  const energyKeys = [...new Set([...baseEnergyMap.keys(), ...curEnergyMap.keys()])].sort();

  for (const eKey of energyKeys) {
    const bBucket = baseEnergyMap.get(eKey);
    const cBucket = curEnergyMap.get(eKey);
    const carrier = (bBucket ?? cBucket)!.carrier;
    const currency = (bBucket ?? cBucket)!.currency;
    const unit = (bBucket ?? cBucket)!.unit;
    const pairKey = `energy:${carrier}:${currency}`;
    const label = clampLabel(
      carrier === "fuel"
        ? `Vehicle fuel (${currency})`
        : `EV charging (${currency})`,
    );

    const bEntriesRaw = bBucket?.entries ?? [];
    const cEntriesRaw = cBucket?.entries ?? [];
    const bEntriesAll = bEntriesRaw.filter(
      (e) => !excludedTxIdSet.has(e.transactionId),
    );
    const cEntriesAll = cEntriesRaw.filter(
      (e) => !excludedTxIdSet.has(e.transactionId),
    );
    const bEntries = bEntriesAll.filter(
      (e) => acceptedTxCoverage.get(e.transactionId)?.fullTxCovered !== true,
    );
    const cEntries = cEntriesAll.filter(
      (e) => acceptedTxCoverage.get(e.transactionId)?.fullTxCovered !== true,
    );
    const bFilteredByL1 = bEntries.length < bEntriesAll.length;
    const cFilteredByL1 = cEntries.length < cEntriesAll.length;
    const bFilteredAny = bEntries.length < bEntriesRaw.length;
    const cFilteredAny = cEntries.length < cEntriesRaw.length;

    if (bEntries.length === 0 && cEntries.length === 0) {
      if (bFilteredByL1 || cFilteredByL1) {
        pushExclusion(
          pairKey,
          label,
          "energy",
          "already_in_level_1",
          "covered_by_recurring_series",
        );
      }
      continue;
    }
    if (bEntries.length === 0) {
      pushExclusion(
        pairKey,
        label,
        "energy",
        bFilteredByL1 ? "already_in_level_1" : "only_in_current",
        bFilteredByL1 ? "base_covered_by_recurring_series" : null,
      );
      continue;
    }
    if (cEntries.length === 0) {
      pushExclusion(
        pairKey,
        label,
        "energy",
        cFilteredByL1 ? "already_in_level_1" : "only_in_base",
        cFilteredByL1 ? "current_covered_by_recurring_series" : null,
      );
      continue;
    }

    const computeFilteredEnergyAgg = (entries: typeof bEntries) => {
      let baseSum = 0n;
      for (const e of entries) {
        if (e.baseCostMinor === null) return null;
        baseSum = assertPgBigInt(baseSum + e.baseCostMinor, "energy filtered base sum");
      }
      if (baseSum <= 0n) return null;
      const totalQuantity = sumPositiveQtys(entries.map((e) => e.quantity));
      const weightedBaseUnitPrice = reducePositiveRatio(
        baseSum * 10n ** BigInt(totalQuantity.scale),
        totalQuantity.atoms,
      );
      return { totalQuantity, weightedBaseUnitPrice };
    };

    const bAgg = bFilteredAny
      ? computeFilteredEnergyAgg(bEntries)
      : bBucket && bBucket.weightedBaseUnitPrice
        ? {
            totalQuantity: bBucket.totalQuantity,
            weightedBaseUnitPrice: bBucket.weightedBaseUnitPrice,
          }
        : null;
    const cAgg = cFilteredAny
      ? computeFilteredEnergyAgg(cEntries)
      : cBucket && cBucket.weightedBaseUnitPrice
        ? {
            totalQuantity: cBucket.totalQuantity,
            weightedBaseUnitPrice: cBucket.weightedBaseUnitPrice,
          }
        : null;

    if (!bAgg || !cAgg) {
      const fxCode = `missing_fx:${currency}/${meta.baseCurrency}`;
      addMissing(fxCode);
      pushExclusion(pairKey, label, "energy", "missing_fx", fxCode);
      continue;
    }

    // Register accepted energy coverage ONLY after both periods & FX checks pass
    // so rejected/one-sided energy entries never suppress valid Level 2 receipt SKUs.
    for (const e of [...bEntries, ...cEntries]) {
      if (e.costMinor <= 0n || e.quantity.atoms <= 0n) continue;
      const prev = acceptedTxCoverage.get(e.transactionId);
      const nextCovered = assertPgBigInt(
        (prev?.coveredNativeMinor ?? 0n) + e.costMinor,
        "energy accepted tx covered minor",
      );
      const txAbs = prev?.txNativeAbs ?? e.txNativeAbsMinor;
      const sourceKinds = new Set(prev?.sourceKinds ?? []);
      sourceKinds.add("energy");
      acceptedTxCoverage.set(e.transactionId, {
        coveredNativeMinor: nextCovered,
        txNativeAbs: txAbs,
        fullTxCovered: (prev?.fullTxCovered ?? false) || nextCovered >= txAbs,
        sourceKinds,
      });
    }

    const sources: PersonalInflationSourceRefDto[] = [
      ...bEntries,
      ...cEntries,
    ].map((e) => ({
      id: `vehicle_energy:${e.id}`,
      kind: "energy",
      label,
      day: e.day,
      version: e.revision,
    }));

    pendingPairs.push({
      pair: {
        key: pairKey,
        basePrice: bAgg.weightedBaseUnitPrice,
        currentPrice: cAgg.weightedBaseUnitPrice,
        baseQty: {
          atoms: bAgg.totalQuantity.atoms,
          scale: bAgg.totalQuantity.scale,
          unit,
        },
        currentQty: {
          atoms: cAgg.totalQuantity.atoms,
          scale: cAgg.totalQuantity.scale,
          unit,
        },
      },
      label,
      sourceKind: "energy",
      cadence: null,
      unit,
      currency,
      sources,
    });
  }

  // 5b. Level 2 Consented Receipt Basket (shrinkflation, pack/unit normalization, L1 dedup, shared privacy)
  const ENERGY_ITEM_KEYWORD_RE =
    /\b(fuel|petrol|diesel|pb95|pb98|lpg|paliwo|benzyna|olej nap[eę]dowy|kwh|charging|[lł]adowanie)\b/i;

  let isSharedAnonymizedCopy = false;
  let basketShrinkflationCount = 0;

  if (params.level === 2 && privateBasketRow) {
    if (safeView === "ours" && !privateBasketRow.shared_summary_opt_in) {
      addMissing("private_basket_hidden_in_shared_view");
      pushExclusion(
        "receipt_basket:private",
        "Private receipt basket",
        "receipt_basket",
        "private_basket_hidden_in_shared_view",
        "shared_summary_opt_in_disabled",
      );
    } else {
      isSharedAnonymizedCopy =
        safeView === "ours" && privateBasketRow.shared_summary_opt_in === true;

      const allowedBasketReceiptScopes = isSharedAnonymizedCopy
        ? await visibleScopes(tx, "all")
        : scopeIds;

      const biRes = await tx.client.query<JoinedBasketItemRow>(
        `SELECT
           bi.id,
           bi.basket_id,
           bi.receipt_item_scope_id,
           bi.receipt_item_id,
           bi.product_key,
           bi.pack_atoms::text AS pack_atoms,
           bi.pack_scale,
           bi.unit,
           bi.confirmed,
           bi.confirmed_receipt_revision::text AS confirmed_receipt_revision,
           bi.confirmed_label,
           bi.confirmed_quantity_milli::text AS confirmed_quantity_milli,
           bi.confirmed_amount_minor::text AS confirmed_amount_minor,
           bi.revision::text AS revision,
           ri.document_id,
           d.doc_type,
           to_char(d.captured_on, 'YYYY-MM-DD') AS captured_on,
           d.vendor_name,
           d.currency AS doc_currency,
           d.total_minor::text AS doc_total_minor,
           ri.line_no AS ri_line_no,
           ri.asset_id AS ri_asset_id,
           ri.label AS ri_label,
           ri.quantity_milli AS ri_quantity_milli,
           ri.amount_minor::text AS ri_amount_minor,
           ri.revision::text AS ri_revision
         FROM public.basket_items AS bi
         JOIN public.receipt_items AS ri
           ON ri.workspace_id = bi.workspace_id
          AND ri.scope_id = bi.receipt_item_scope_id
          AND ri.id = bi.receipt_item_id
         JOIN public.documents AS d
           ON d.workspace_id = ri.workspace_id
          AND d.scope_id = ri.scope_id
          AND d.id = ri.document_id
         WHERE bi.workspace_id = app_rls.ctx_workspace_id()
           AND bi.basket_id = $1::uuid
           AND bi.receipt_item_scope_id = ANY($2::uuid[])
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
           AND d.doc_type IN ('receipt', 'invoice')
           AND NOT (d.id = ANY($3::uuid[]))
         ORDER BY bi.product_key ASC, ri.line_no ASC, bi.id ASC`,
        [privateBasketRow.id, allowedBasketReceiptScopes, excludedDocIds],
      );

      const docIds = [...new Set(biRes.rows.map((r) => r.document_id))];
      const linkedTxByDocId = new Map<string, LinkedDocTxRow[]>();
      const allSiblingLinksByTxId = new Map<
        Id,
        Array<{ readonly documentId: Id; readonly allocatedMinor: bigint }>
      >();
      const allDocItemsByDocId = new Map<
        string,
        Array<{ readonly id: Id; readonly amountMinor: bigint }>
      >();

      if (docIds.length > 0) {
        type CombinedTxLinkRow = {
          readonly row_kind: "target" | "sibling";
          readonly document_id: string;
          readonly scope_id: string;
          readonly transaction_id: string;
          readonly allocated_minor: string;
          readonly booked_on: string | null;
          readonly amount_minor: string | null;
          readonly currency: string | null;
          readonly base_amount_minor: string | null;
          readonly base_currency: string | null;
        };
        const [txLinkRes, allDocItemsRes] = await Promise.all([
          tx.client.query<CombinedTxLinkRow>(
            `WITH target_links AS (
               SELECT
                 dtl.document_id,
                 dtl.scope_id,
                 t.id AS transaction_id,
                 dtl.allocated_minor::text AS allocated_minor,
                 to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
                 t.amount_minor::text AS amount_minor,
                 t.currency,
                 t.base_amount_minor::text AS base_amount_minor,
                 t.base_currency
               FROM public.document_transaction_links AS dtl
               JOIN public.transactions AS t
                 ON t.workspace_id = dtl.workspace_id
                AND t.scope_id = dtl.scope_id
                AND t.id = dtl.transaction_id
               LEFT JOIN public.categories AS c
                 ON c.workspace_id = t.workspace_id
                AND c.scope_id = t.scope_id
                AND c.id = t.category_id
               WHERE dtl.workspace_id = app_rls.ctx_workspace_id()
                 AND dtl.scope_id = ANY($1::uuid[])
                 AND dtl.document_id = ANY($2::uuid[])
                 AND NOT (t.id = ANY($3::uuid[]))
                 AND t.status = 'posted'
                 AND t.voided_at IS NULL
                 AND t.posting_kind = 'ordinary'
                 AND t.amount_minor < 0
                 AND NOT COALESCE(c.kind = 'transfer', false)
                 AND NOT EXISTS (
                   SELECT 1
                   FROM public.transfer_pairs AS tp
                   JOIN public.transactions AS lt
                     ON lt.workspace_id = tp.workspace_id
                    AND lt.scope_id = tp.scope_id
                    AND lt.id = tp.left_transaction_id
                    AND lt.status = 'posted'
                    AND lt.voided_at IS NULL
                   JOIN public.transactions AS rt
                     ON rt.workspace_id = tp.workspace_id
                    AND rt.scope_id = tp.scope_id
                    AND rt.id = tp.right_transaction_id
                    AND rt.status = 'posted'
                    AND rt.voided_at IS NULL
                   WHERE tp.workspace_id = t.workspace_id
                     AND tp.scope_id = t.scope_id
                     AND tp.status = 'confirmed'
                     AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
                 )
             ),
             sibling_links AS (
               SELECT
                 dtl.document_id,
                 dtl.scope_id,
                 dtl.transaction_id,
                 dtl.allocated_minor::text AS allocated_minor
               FROM public.document_transaction_links AS dtl
               WHERE dtl.workspace_id = app_rls.ctx_workspace_id()
                 AND dtl.scope_id = ANY($1::uuid[])
                 AND dtl.transaction_id IN (SELECT DISTINCT transaction_id FROM target_links)
             )
             SELECT
               'target'::text AS row_kind,
               tl.document_id,
               tl.scope_id,
               tl.transaction_id,
               tl.allocated_minor,
               tl.booked_on,
               tl.amount_minor,
               tl.currency,
               tl.base_amount_minor,
               tl.base_currency
             FROM target_links AS tl
             UNION ALL
             SELECT
               'sibling'::text AS row_kind,
               sl.document_id,
               sl.scope_id,
               sl.transaction_id,
               sl.allocated_minor,
               NULL::text AS booked_on,
               NULL::text AS amount_minor,
               NULL::text AS currency,
               NULL::text AS base_amount_minor,
               NULL::text AS base_currency
             FROM sibling_links AS sl
             ORDER BY row_kind ASC, booked_on ASC NULLS LAST, transaction_id ASC, document_id ASC`,
            [allowedBasketReceiptScopes, docIds, excludedTxIds],
          ),
          tx.client.query<{
            id: string;
            document_id: string;
            amount_minor: string;
          }>(
            `SELECT id, document_id, amount_minor::text AS amount_minor
             FROM public.receipt_items
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
               AND document_id = ANY($2::uuid[])
             ORDER BY document_id ASC, line_no ASC, id ASC`,
            [allowedBasketReceiptScopes, docIds],
          ),
        ]);

        for (const row of txLinkRes.rows) {
          if (row.row_kind === "target") {
            let list = linkedTxByDocId.get(row.document_id);
            if (!list) {
              list = [];
              linkedTxByDocId.set(row.document_id, list);
            }
            list.push({
              document_id: row.document_id,
              scope_id: row.scope_id,
              transaction_id: row.transaction_id,
              allocated_minor: row.allocated_minor,
              booked_on: row.booked_on!,
              amount_minor: row.amount_minor!,
              currency: row.currency!,
              base_amount_minor: row.base_amount_minor,
              base_currency: row.base_currency,
            });
          } else {
            const alloc = assertPgBigInt(
              BigInt(row.allocated_minor),
              "dtl.allocated_minor",
            );
            if (alloc <= 0n) continue;
            let list = allSiblingLinksByTxId.get(row.transaction_id);
            if (!list) {
              list = [];
              allSiblingLinksByTxId.set(row.transaction_id, list);
            }
            list.push({ documentId: row.document_id, allocatedMinor: alloc });
          }
        }
        for (const row of allDocItemsRes.rows) {
          let list = allDocItemsByDocId.get(row.document_id);
          if (!list) {
            list = [];
            allDocItemsByDocId.set(row.document_id, list);
          }
          list.push({
            id: row.id,
            amountMinor: assertPgBigInt(
              BigInt(row.amount_minor),
              "receipt_items.amount_minor",
            ),
          });
        }
      }

      // Transaction-level FX conservation across multiple documents funded by the SAME foreign transaction,
      // computed from the single atomic MVCC snapshot above (`target_links` + `sibling_links`).
      const foreignTxInfo = new Map<
        Id,
        { readonly txNativeAbs: bigint; readonly txBaseAbs: bigint }
      >();
      for (const links of linkedTxByDocId.values()) {
        for (const t of links) {
          if (normalizeCurrency(t.currency) === meta.baseCurrency) continue;
          if (
            t.base_currency === null ||
            normalizeCurrency(t.base_currency) !== meta.baseCurrency ||
            t.base_amount_minor === null
          ) {
            continue;
          }
          const txNativeAbs =
            BigInt(t.amount_minor) < 0n
              ? -BigInt(t.amount_minor)
              : BigInt(t.amount_minor);
          const txBaseAbs =
            BigInt(t.base_amount_minor) < 0n
              ? -BigInt(t.base_amount_minor)
              : BigInt(t.base_amount_minor);
          if (txNativeAbs > 0n && txBaseAbs > 0n) {
            foreignTxInfo.set(t.transaction_id, { txNativeAbs, txBaseAbs });
          }
        }
      }

      const txDocBaseAllocMap = new Map<string, bigint>();
      for (const [txId, info] of foreignTxInfo.entries()) {
        const txLinks = allSiblingLinksByTxId.get(txId) ?? [];
        let sumAllocated = 0n;
        for (const l of txLinks) {
          sumAllocated = assertPgBigInt(
            sumAllocated + l.allocatedMinor,
            "tx sumAllocated",
          );
        }
        const weights = txLinks.map((l) => l.allocatedMinor);
        const unlinkedNative =
          info.txNativeAbs > sumAllocated
            ? info.txNativeAbs - sumAllocated
            : 0n;
        if (unlinkedNative > 0n) {
          weights.push(unlinkedNative);
        }
        if (weights.length > 0 && info.txBaseAbs > 0n) {
          const allocatedBase = allocateLargestRemainder(
            info.txBaseAbs,
            weights,
          );
          for (let i = 0; i < txLinks.length; i += 1) {
            txDocBaseAllocMap.set(
              `${txId}:${txLinks[i]!.documentId}`,
              allocatedBase[i]!,
            );
          }
        }
      }

      const dayInPeriod = (day: Day, p: Period): boolean =>
        day >= p.from && day < p.to;

      type DocFundingEval =
        | { readonly status: "no_tx" }
        | { readonly status: "outside_periods" }
        | {
            readonly status: "excluded";
            readonly reason: PersonalInflationExclusionReason;
            readonly detail: string;
          }
        | {
            readonly status: "ok";
            readonly txCurrency: SupportedCurrency;
            readonly inBase: boolean;
            readonly inCurrent: boolean;
            readonly day: Day;
            readonly linkedTxs: readonly LinkedDocTxRow[];
            readonly baseMinorByItemId: ReadonlyMap<Id, bigint | null>;
          };

      const docFundingCache = new Map<string, DocFundingEval>();
      const evaluateDocumentFunding = (row: JoinedBasketItemRow): DocFundingEval => {
        const cached = docFundingCache.get(row.document_id);
        if (cached) return cached;

        const linkedTxs = linkedTxByDocId.get(row.document_id) ?? [];
        if (linkedTxs.length === 0) {
          const res: DocFundingEval = { status: "no_tx" };
          docFundingCache.set(row.document_id, res);
          return res;
        }

        // Check period consistency across ALL linked expense transactions
        let anyInBase = false;
        let anyInCurrent = false;
        let anyOutside = false;
        const linkPeriodBuckets = new Set<string>();
        for (const t of linkedTxs) {
          const d = assertIsoDay(t.booked_on);
          const ib = dayInPeriod(d, base);
          const ic = dayInPeriod(d, current);
          if (ib) anyInBase = true;
          if (ic) anyInCurrent = true;
          if (!ib && !ic) anyOutside = true;
          linkPeriodBuckets.add(`${ib ? "1" : "0"}:${ic ? "1" : "0"}`);
        }

        if (!anyInBase && !anyInCurrent) {
          const res: DocFundingEval = { status: "outside_periods" };
          docFundingCache.set(row.document_id, res);
          return res;
        }

        if (linkPeriodBuckets.size > 1 || anyOutside) {
          const res: DocFundingEval = {
            status: "excluded",
            reason: "missing_data",
            detail: "multi_period_receipt_funding",
          };
          docFundingCache.set(row.document_id, res);
          return res;
        }

        const txCurrencies = new Set(
          linkedTxs.map((t) => normalizeCurrency(t.currency)),
        );
        if (txCurrencies.size > 1) {
          const res: DocFundingEval = {
            status: "excluded",
            reason: "missing_fx",
            detail: "multi_fx_receipt_funding",
          };
          docFundingCache.set(row.document_id, res);
          return res;
        }
        const txCurrency = [...txCurrencies][0]!;

        if (
          row.doc_currency !== null &&
          normalizeCurrency(row.doc_currency) !== txCurrency
        ) {
          const res: DocFundingEval = {
            status: "excluded",
            reason: "missing_fx",
            detail: "document_transaction_currency_mismatch",
          };
          docFundingCache.set(row.document_id, res);
          return res;
        }

        const docItems = allDocItemsByDocId.get(row.document_id) ?? [];
        let docItemsTotalMinor = 0n;
        for (const it of docItems) {
          if (it.amountMinor > 0n) {
            docItemsTotalMinor = assertPgBigInt(
              docItemsTotalMinor + it.amountMinor,
              "docItemsTotalMinor",
            );
          }
        }
        const docTotalAbs =
          row.doc_total_minor !== null
            ? BigInt(row.doc_total_minor) < 0n
              ? -BigInt(row.doc_total_minor)
              : BigInt(row.doc_total_minor)
            : 0n;
        const requiredFundingMinor =
          docTotalAbs > docItemsTotalMinor ? docTotalAbs : docItemsTotalMinor;

        let fundedNativeMinor = 0n;
        for (const t of linkedTxs) {
          const alloc = assertPgBigInt(
            BigInt(t.allocated_minor),
            "dtl.allocated_minor",
          );
          fundedNativeMinor = assertPgBigInt(
            fundedNativeMinor + alloc,
            "fundedNativeMinor",
          );
        }

        if (requiredFundingMinor <= 0n || fundedNativeMinor < requiredFundingMinor) {
          const res: DocFundingEval = {
            status: "excluded",
            reason: "missing_data",
            detail: "partial_receipt_funding",
          };
          docFundingCache.set(row.document_id, res);
          return res;
        }

        const baseMinorByItemId = new Map<Id, bigint | null>();
        if (txCurrency === meta.baseCurrency) {
          for (const it of docItems) {
            baseMinorByItemId.set(it.id, it.amountMinor > 0n ? it.amountMinor : null);
          }
        } else {
          let fxRatio: Ratio | null = null;
          let fxMissing = false;
          let fxMulti = false;
          for (const t of linkedTxs) {
            if (
              t.base_currency === null ||
              normalizeCurrency(t.base_currency) !== meta.baseCurrency ||
              t.base_amount_minor === null
            ) {
              fxMissing = true;
              break;
            }
            const txNativeAbs =
              BigInt(t.amount_minor) < 0n
                ? -BigInt(t.amount_minor)
                : BigInt(t.amount_minor);
            const txBaseAbs =
              BigInt(t.base_amount_minor) < 0n
                ? -BigInt(t.base_amount_minor)
                : BigInt(t.base_amount_minor);
            if (txNativeAbs <= 0n || txBaseAbs <= 0n) {
              fxMissing = true;
              break;
            }
            const r = reducePositiveRatio(txBaseAbs, txNativeAbs);
            if (!fxRatio) {
              fxRatio = r;
            } else if (fxRatio.n !== r.n || fxRatio.d !== r.d) {
              fxMulti = true;
              break;
            }
          }

          if (fxMulti) {
            const res: DocFundingEval = {
              status: "excluded",
              reason: "missing_fx",
              detail: "multi_fx_receipt_funding",
            };
            docFundingCache.set(row.document_id, res);
            return res;
          }

          if (fxMissing || !fxRatio) {
            for (const it of docItems) {
              baseMinorByItemId.set(it.id, null);
            }
          } else {
            let docFundedBaseMinor = 0n;
            let allLinksMapped = true;
            for (const t of linkedTxs) {
              const allocatedBase = txDocBaseAllocMap.get(
                `${t.transaction_id}:${row.document_id}`,
              );
              if (allocatedBase === undefined) {
                allLinksMapped = false;
                break;
              }
              docFundedBaseMinor = assertPgBigInt(
                docFundedBaseMinor + allocatedBase,
                "docFundedBaseMinor",
              );
            }
            if (!allLinksMapped || docFundedBaseMinor <= 0n) {
              for (const it of docItems) {
                baseMinorByItemId.set(it.id, null);
              }
            } else {
              const positiveItems = docItems.filter((it) => it.amountMinor > 0n);
              const remainderNative =
                fundedNativeMinor > docItemsTotalMinor
                  ? fundedNativeMinor - docItemsTotalMinor
                  : 0n;
              const weights: bigint[] = positiveItems.map((it) => it.amountMinor);
              if (remainderNative > 0n) {
                weights.push(remainderNative);
              }
              if (weights.length > 0) {
                const allocated = allocateLargestRemainder(
                  docFundedBaseMinor,
                  weights,
                );
                for (let i = 0; i < positiveItems.length; i += 1) {
                  const conv = allocated[i]!;
                  baseMinorByItemId.set(
                    positiveItems[i]!.id,
                    conv > 0n ? conv : null,
                  );
                }
              } else {
                for (const it of docItems) {
                  baseMinorByItemId.set(it.id, null);
                }
              }
            }
          }
        }

        const primaryDay = assertIsoDay(linkedTxs[0]!.booked_on);
        const res: DocFundingEval = {
          status: "ok",
          txCurrency,
          inBase: anyInBase,
          inCurrent: anyInCurrent,
          day: primaryDay,
          linkedTxs,
          baseMinorByItemId,
        };
        docFundingCache.set(row.document_id, res);
        return res;
      };

      const recordBasketExclusion = (
        key: string,
        label: string,
        reason: PersonalInflationExclusionReason,
        detail: string | null,
      ) => {
        if (!isSharedAnonymizedCopy) {
          pushExclusion(key, label, "receipt_basket", reason, detail);
        }
      };

      interface BasketResolvedLine {
        readonly basketItemId: Id;
        readonly receiptItemId: Id;
        readonly day: Day;
        readonly revision: string;
        readonly label: string;
        readonly qtyMilli: bigint;
        readonly nativeMinor: bigint;
        readonly baseMinor: bigint | null;
        readonly canonicalUnit: CanonicalBasketUnit;
        readonly quantity: Qty;
        readonly packCanonical: Qty;
      }

      const skuGroups = new Map<
        string,
        {
          readonly skuNorm: string;
          readonly displayLabel: string;
          readonly currency: SupportedCurrency;
          readonly baseLines: BasketResolvedLine[];
          readonly curLines: BasketResolvedLine[];
        }
      >();

      const getSkuGroup = (
        skuNorm: string,
        displayLabel: string,
        currency: SupportedCurrency,
      ) => {
        const k = `${skuNorm}|${currency}`;
        let group = skuGroups.get(k);
        if (!group) {
          group = {
            skuNorm,
            displayLabel,
            currency,
            baseLines: [],
            curLines: [],
          };
          skuGroups.set(k, group);
        }
        return group;
      };

      const l2UsedNativeByTx = new Map<Id, bigint>();

      for (const row of biRes.rows) {
        const displayLabel = clampLabel(row.product_key);
        const skuNorm = row.product_key.trim().toLowerCase();
        const itemExKey = `receipt_basket:${skuNorm}:${row.id}`;
        const funding = evaluateDocumentFunding(row);

        if (funding.status === "no_tx") {
          const fallbackDay = row.captured_on
            ? assertIsoDay(row.captured_on)
            : null;
          if (
            fallbackDay === null ||
            dayInPeriod(fallbackDay, base) ||
            dayInPeriod(fallbackDay, current)
          ) {
            recordBasketExclusion(
              itemExKey,
              displayLabel,
              "missing_data",
              "missing_posted_transaction",
            );
          }
          continue;
        }

        if (funding.status === "outside_periods") {
          continue;
        }

        if (funding.status === "excluded") {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            funding.reason,
            funding.detail,
          );
          continue;
        }

        const lineAmountMinor = assertPgBigInt(
          BigInt(row.ri_amount_minor),
          "basket receipt_item amount_minor",
        );
        const qtyMilli = BigInt(row.ri_quantity_milli);

        // Accepted-coverage deduplication against Level 1 (recurring + energy)
        let coveredByLevel1 = false;
        for (const t of funding.linkedTxs) {
          const cov = acceptedTxCoverage.get(t.transaction_id);
          if (!cov) continue;
          if (cov.fullTxCovered) {
            coveredByLevel1 = true;
            break;
          }
          const alreadyL2 = l2UsedNativeByTx.get(t.transaction_id) ?? 0n;
          const looksLikeEnergyItem =
            row.ri_asset_id !== null ||
            ENERGY_ITEM_KEYWORD_RE.test(`${row.product_key} ${row.ri_label}`);
          if (
            looksLikeEnergyItem ||
            cov.coveredNativeMinor + alreadyL2 + lineAmountMinor > cov.txNativeAbs
          ) {
            coveredByLevel1 = true;
            break;
          }
        }
        if (coveredByLevel1) {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            "already_in_level_1",
            "covered_by_level_1_transaction",
          );
          continue;
        }

        if (!row.confirmed) {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            "unconfirmed",
            "basket_item_unconfirmed",
          );
          continue;
        }

        if (isReceiptItemSnapshotStale(row)) {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            "unconfirmed",
            "receipt_item_modified_reconfirm_required",
          );
          continue;
        }

        if (lineAmountMinor <= 0n || qtyMilli <= 0n) {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            "missing_data",
            "invalid_line_amount_or_quantity",
          );
          continue;
        }

        const baseMinor = funding.baseMinorByItemId.get(row.receipt_item_id) ?? null;

        let norm;
        try {
          norm = normalizeLine({
            sku: row.product_key,
            amount: { minor: lineAmountMinor, currency: funding.txCurrency },
            quantityMilli: qtyMilli,
            pack: {
              atoms: BigInt(row.pack_atoms),
              scale: Number(row.pack_scale),
            },
            unit: row.unit,
          });
        } catch {
          recordBasketExclusion(
            itemExKey,
            displayLabel,
            "invalid_pair",
            "invalid_pack_or_unit",
          );
          continue;
        }

        const resolved: BasketResolvedLine = {
          basketItemId: row.id,
          receiptItemId: row.receipt_item_id,
          day: funding.day,
          revision: BigInt(row.revision).toString(10),
          label: displayLabel,
          qtyMilli,
          nativeMinor: lineAmountMinor,
          baseMinor,
          canonicalUnit: norm.canonicalUnit,
          quantity: norm.quantity,
          packCanonical: norm.packCanonical,
        };

        for (const t of funding.linkedTxs) {
          l2UsedNativeByTx.set(
            t.transaction_id,
            (l2UsedNativeByTx.get(t.transaction_id) ?? 0n) + lineAmountMinor,
          );
        }

        const group = getSkuGroup(skuNorm, displayLabel, funding.txCurrency);
        if (funding.inBase) {
          group.baseLines.push(resolved);
          if (!isSharedAnonymizedCopy) {
            for (const t of funding.linkedTxs) {
              baseIncludedTxIds.add(t.transaction_id);
            }
          }
        }
        if (funding.inCurrent) {
          group.curLines.push(resolved);
          if (!isSharedAnonymizedCopy) {
            for (const t of funding.linkedTxs) {
              currentIncludedTxIds.add(t.transaction_id);
            }
          }
        }
      }

      const sortedSkuGroups = [...skuGroups.values()].sort((a, b) => {
        if (a.skuNorm !== b.skuNorm) return a.skuNorm < b.skuNorm ? -1 : 1;
        return a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0;
      });

      for (const grp of sortedSkuGroups) {
        const pairKey = `receipt_basket:${grp.skuNorm}:${grp.currency}`;
        const allLines = [...grp.baseLines, ...grp.curLines];
        const canonicalUnits = new Set(allLines.map((l) => l.canonicalUnit));

        if (canonicalUnits.size > 1) {
          recordBasketExclusion(
            pairKey,
            grp.displayLabel,
            "different_unit",
            `incompatible_units:${[...canonicalUnits].sort().join(",")}`,
          );
          continue;
        }

        if (grp.baseLines.length === 0) {
          recordBasketExclusion(
            pairKey,
            grp.displayLabel,
            "different_assortment",
            "only_in_current",
          );
          continue;
        }
        if (grp.curLines.length === 0) {
          recordBasketExclusion(
            pairKey,
            grp.displayLabel,
            "different_assortment",
            "only_in_base",
          );
          continue;
        }

        let baseSpendSum = 0n;
        let curSpendSum = 0n;
        let missingFx = false;
        for (const l of grp.baseLines) {
          if (l.baseMinor === null) {
            missingFx = true;
            break;
          }
          baseSpendSum = assertPgBigInt(
            baseSpendSum + l.baseMinor,
            "basket base spend sum",
          );
        }
        if (!missingFx) {
          for (const l of grp.curLines) {
            if (l.baseMinor === null) {
              missingFx = true;
              break;
            }
            curSpendSum = assertPgBigInt(
              curSpendSum + l.baseMinor,
              "basket current spend sum",
            );
          }
        }
        if (missingFx || baseSpendSum <= 0n || curSpendSum <= 0n) {
          const fxCode = `missing_fx:${grp.currency}/${meta.baseCurrency}`;
          if (!isSharedAnonymizedCopy) {
            addMissing(fxCode);
          }
          recordBasketExclusion(pairKey, grp.displayLabel, "missing_fx", fxCode);
          continue;
        }

        const canonicalUnit = [...canonicalUnits][0]!;
        const baseTotalQty = sumPositiveQtys(
          grp.baseLines.map((l) => l.quantity),
        );
        const curTotalQty = sumPositiveQtys(
          grp.curLines.map((l) => l.quantity),
        );
        const basePrice = reducePositiveRatio(
          baseSpendSum * 10n ** BigInt(baseTotalQty.scale),
          baseTotalQty.atoms,
        );
        const currentPrice = reducePositiveRatio(
          curSpendSum * 10n ** BigInt(curTotalQty.scale),
          curTotalQty.atoms,
        );

        const baseQtyMilliSum = grp.baseLines.reduce(
          (acc, l) => acc + l.qtyMilli,
          0n,
        );
        const curQtyMilliSum = grp.curLines.reduce(
          (acc, l) => acc + l.qtyMilli,
          0n,
        );
        const basePackAvg = averagePackQty(baseTotalQty, baseQtyMilliSum);
        const curPackAvg = averagePackQty(curTotalQty, curQtyMilliSum);

        const shrink = detectShrinkflation({
          basePack: basePackAvg,
          currentPack: curPackAvg,
          baseUnitPrice: basePrice,
          currentUnitPrice: currentPrice,
          canonicalUnit,
        });
        if (shrink.shrinkflation) {
          basketShrinkflationCount += 1;
        }

        const sources: PersonalInflationSourceRefDto[] = allLines.map((l) => ({
          id: `basket_item:${l.basketItemId}`,
          kind: "receipt_basket",
          label: grp.displayLabel,
          day: l.day,
          version: l.revision,
        }));

        pendingPairs.push({
          pair: {
            key: pairKey,
            basePrice,
            currentPrice,
            baseQty: {
              atoms: baseTotalQty.atoms,
              scale: baseTotalQty.scale,
              unit: canonicalUnit,
            },
            currentQty: {
              atoms: curTotalQty.atoms,
              scale: curTotalQty.scale,
              unit: canonicalUnit,
            },
          },
          label: grp.displayLabel,
          sourceKind: "receipt_basket",
          cadence: null,
          unit: canonicalUnit,
          currency: grp.currency,
          sources,
          shrinkflation: shrink.shrinkflation,
          basePack: shrink.basePack,
          currentPack: shrink.currentPack,
          packSizeChangeRatio: shrink.packSizeChangeRatio,
        });
      }
    }
  }

  // 6. Optional total spend change for mixDelta decomposition
  let baseTotalSpendMinor: bigint | null = null;
  let currentTotalSpendMinor: bigint | null = null;
  let totalChange: bigint | undefined = undefined;

  if (params.includeTotalChange && !isSharedAnonymizedCopy) {
    const [baseSpend, curSpend] = await Promise.all([
      computeTotalConsumptionSpend(tx, {
        scopeIds,
        period: base,
        baseCurrency: meta.baseCurrency,
        unmatchedPaidOccurrencesBaseMinor: baseUnmatchedPaidBaseMinor,
        hasUnmatchedMissingFx: baseUnmatchedMissingFx,
        includeTransactionIds: [...baseIncludedTxIds].sort(),
        excludeTransactionIds: excludedTxIds,
      }),
      computeTotalConsumptionSpend(tx, {
        scopeIds,
        period: current,
        baseCurrency: meta.baseCurrency,
        unmatchedPaidOccurrencesBaseMinor: currentUnmatchedPaidBaseMinor,
        hasUnmatchedMissingFx: currentUnmatchedMissingFx,
        includeTransactionIds: [...currentIncludedTxIds].sort(),
        excludeTransactionIds: excludedTxIds,
      }),
    ]);

    if (
      baseSpend.fxIncomplete ||
      curSpend.fxIncomplete ||
      baseSpend.totalMinor === null ||
      curSpend.totalMinor === null
    ) {
      addMissing("total_spend_fx_incomplete");
    } else {
      baseTotalSpendMinor = baseSpend.totalMinor;
      currentTotalSpendMinor = curSpend.totalMinor;
      totalChange = assertPgBigInt(
        currentTotalSpendMinor - baseTotalSpendMinor,
        "personal inflation totalChange",
      );
    }
  }

  // 7. Compute exact Laspeyres index & decomposition
  const analysis = analyzePriceIndex(
    pendingPairs.map((p) => p.pair),
    totalChange,
    exclusions.length,
  );

  if (analysis.inflation.matched === 0) {
    addMissing("no_comparable_items");
  }

  const metaByKey = new Map(pendingPairs.map((p) => [p.pair.key, p]));
  const contributions: PersonalInflationContributionDto[] = [];
  const sourceRefs: PersonalInflationSourceRefDto[] = [];
  const reportSources: CalculationReportSource[] = [];

  if (isSharedAnonymizedCopy) {
    // Emit only non-private Level 1 contributions/sources plus ONE minimal anonymized
    // summary contribution for the opted-in receipt basket (zero SKU, count, or version leaks).
    const basketPairsOnly: PricePair[] = [];
    for (const item of analysis.items) {
      const m = metaByKey.get(item.key)!;
      if (m.sourceKind === "receipt_basket") {
        basketPairsOnly.push(m.pair);
        continue;
      }
      contributions.push({
        key: item.key,
        label: m.label,
        sourceKind: m.sourceKind,
        cadence: m.cadence,
        unit: m.unit,
        currency: meta.baseCurrency,
        calculationCurrency: meta.baseCurrency,
        sourceCurrency: m.currency,
        basePrice: {
          n: item.basePrice.n.toString(10),
          d: item.basePrice.d.toString(10),
        },
        currentPrice: {
          n: item.currentPrice.n.toString(10),
          d: item.currentPrice.d.toString(10),
        },
        baseQty: {
          atoms: item.baseQty.atoms.toString(10),
          scale: item.baseQty.scale,
        },
        currentQty: {
          atoms: item.currentQty.atoms.toString(10),
          scale: item.currentQty.scale,
        },
        baseSpendMinor: item.baseSpendMinor.toString(10),
        currentSpendMinor: item.currentSpendMinor.toString(10),
        priceDeltaMinor: item.priceDeltaMinor.toString(10),
        quantityDeltaMinor: item.quantityDeltaMinor.toString(10),
        rate: {
          n: item.rate.n.toString(10),
          d: item.rate.d.toString(10),
        },
      });
      for (const s of m.sources) {
        sourceRefs.push(s);
        reportSources.push({ id: s.id, day: s.day, version: s.version });
      }
    }

    if (basketPairsOnly.length > 0 && privateBasketRow) {
      const basketSub = analyzePriceIndex(basketPairsOnly, undefined, 0);
      let reconciledBaseSpend = 0n;
      let reconciledCurSpend = 0n;
      let reconciledPriceDelta = 0n;
      let reconciledQtyDelta = 0n;
      for (const item of analysis.items) {
        const m = metaByKey.get(item.key);
        if (!m || m.sourceKind !== "receipt_basket") continue;
        reconciledBaseSpend = assertPgBigInt(
          reconciledBaseSpend + item.baseSpendMinor,
          "shared basket base spend",
        );
        reconciledCurSpend = assertPgBigInt(
          reconciledCurSpend + item.currentSpendMinor,
          "shared basket current spend",
        );
        reconciledPriceDelta = assertPgBigInt(
          reconciledPriceDelta + item.priceDeltaMinor,
          "shared basket price delta",
        );
        reconciledQtyDelta = assertPgBigInt(
          reconciledQtyDelta + item.quantityDeltaMinor,
          "shared basket qty delta",
        );
      }
      if (basketSub.inflation.rate !== null && reconciledBaseSpend > 0n) {
        const synthBasePrice = reducePositiveRatio(reconciledBaseSpend, 1n);
        const synthCurPrice = reducePositiveRatio(
          reconciledBaseSpend + reconciledPriceDelta > 0n
            ? reconciledBaseSpend + reconciledPriceDelta
            : 1n,
          1n,
        );
        contributions.push({
          key: "receipt_basket:shared_summary",
          label: "Personal receipt basket (shared summary)",
          sourceKind: "receipt_basket",
          cadence: null,
          unit: "basket",
          currency: meta.baseCurrency,
          calculationCurrency: meta.baseCurrency,
          sourceCurrency: meta.baseCurrency,
          basePrice: {
            n: synthBasePrice.n.toString(10),
            d: synthBasePrice.d.toString(10),
          },
          currentPrice: {
            n: synthCurPrice.n.toString(10),
            d: synthCurPrice.d.toString(10),
          },
          baseQty: { atoms: "1", scale: 0 },
          currentQty: { atoms: "1", scale: 0 },
          baseSpendMinor: reconciledBaseSpend.toString(10),
          currentSpendMinor: reconciledCurSpend.toString(10),
          priceDeltaMinor: reconciledPriceDelta.toString(10),
          quantityDeltaMinor: reconciledQtyDelta.toString(10),
          rate: {
            n: basketSub.inflation.rate.n.toString(10),
            d: basketSub.inflation.rate.d.toString(10),
          },
          shrinkflation: basketShrinkflationCount > 0,
        });
        const anonSource: PersonalInflationSourceRefDto = {
          id: "inflation_basket:shared_summary",
          kind: "receipt_basket",
          label: "Personal receipt basket (shared summary)",
          day: asOf,
          version: "1",
        };
        sourceRefs.push(anonSource);
        reportSources.push({
          id: anonSource.id,
          day: anonSource.day,
          version: anonSource.version,
        });
      }
    }
  } else {
    for (const item of analysis.items) {
      const m = metaByKey.get(item.key)!;
      contributions.push({
        key: item.key,
        label: m.label,
        sourceKind: m.sourceKind,
        cadence: m.cadence,
        unit: m.unit,
        currency: meta.baseCurrency,
        calculationCurrency: meta.baseCurrency,
        sourceCurrency: m.currency,
        basePrice: {
          n: item.basePrice.n.toString(10),
          d: item.basePrice.d.toString(10),
        },
        currentPrice: {
          n: item.currentPrice.n.toString(10),
          d: item.currentPrice.d.toString(10),
        },
        baseQty: {
          atoms: item.baseQty.atoms.toString(10),
          scale: item.baseQty.scale,
        },
        currentQty: {
          atoms: item.currentQty.atoms.toString(10),
          scale: item.currentQty.scale,
        },
        baseSpendMinor: item.baseSpendMinor.toString(10),
        currentSpendMinor: item.currentSpendMinor.toString(10),
        priceDeltaMinor: item.priceDeltaMinor.toString(10),
        quantityDeltaMinor: item.quantityDeltaMinor.toString(10),
        rate: {
          n: item.rate.n.toString(10),
          d: item.rate.d.toString(10),
        },
        ...(m.sourceKind === "receipt_basket"
          ? {
              shrinkflation: Boolean(m.shrinkflation),
              basePack: m.basePack
                ? {
                    atoms: m.basePack.atoms.toString(10),
                    scale: m.basePack.scale,
                  }
                : null,
              currentPack: m.currentPack
                ? {
                    atoms: m.currentPack.atoms.toString(10),
                    scale: m.currentPack.scale,
                  }
                : null,
              packSizeChangeRatio: m.packSizeChangeRatio
                ? {
                    n: m.packSizeChangeRatio.n.toString(10),
                    d: m.packSizeChangeRatio.d.toString(10),
                  }
                : null,
            }
          : {}),
      });
      for (const s of m.sources) {
        sourceRefs.push(s);
        reportSources.push({
          id: s.id,
          day: s.day,
          version: s.version,
        });
      }
    }
  }

  const coverageRatio =
    baseTotalSpendMinor !== null && baseTotalSpendMinor > 0n
      ? reduceSignedRatio(analysis.matchedBaseSpendMinor, baseTotalSpendMinor)
      : null;

  const complete =
    reportMissing.length === 0 && analysis.inflation.rate !== null;

  const publicInflation: Inflation = isSharedAnonymizedCopy
    ? {
        ...analysis.inflation,
        matched: contributions.length,
        excluded: exclusions.length,
      }
    : analysis.inflation;

  const basketSummary: PersonalInflationBasketSummaryDto | null =
    safeView === "ours"
      ? null
      : privateBasketRow
        ? {
            exists: true,
            consentGranted: Boolean(privateBasketRow.consent_granted),
            basketVersion: BigInt(privateBasketRow.basket_version).toString(10),
            sharedSummaryOptIn: Boolean(privateBasketRow.shared_summary_opt_in),
            shrinkflationCount: basketShrinkflationCount,
          }
        : {
            exists: false,
            consentGranted: false,
            basketVersion: "0",
            sharedSummaryOptIn: false,
            shrinkflationCount: 0,
          };

  return {
    level: params.level,
    view: safeView,
    base,
    current,
    includeTotalChange: params.includeTotalChange,
    report: {
      value: publicInflation,
      period: current,
      currency: meta.baseCurrency,
      complete,
      missing: reportMissing,
      sources: reportSources,
      asOf,
      version: calcVersion,
      assumptions,
    },
    matchedBaseSpendMinor: analysis.matchedBaseSpendMinor,
    matchedCurrentSpendMinor: analysis.matchedCurrentSpendMinor,
    baseTotalSpendMinor,
    currentTotalSpendMinor,
    coverageRatio,
    contributions,
    exclusions,
    sourceRefs,
    basketSummary,
  };
}

/**
 * Brief domain service contract:
 * `getPersonalInflation(tx: Tx, view: View, base: Period, current: Period, level: 1 | 2): Promise<CalculationReport<Inflation>>`
 */
export async function getPersonalInflation(
  tx: Tx,
  view: View,
  base: Period,
  current: Period,
  level: 1 | 2 = 1,
  options: GetPersonalInflationOptions = {},
): Promise<CalculationReport<Inflation>> {
  const evaluated = await evaluatePersonalInflationInternal(tx, {
    view,
    base,
    current,
    level,
    includeTotalChange: true,
    ...(options.excludeTransactionIds !== undefined
      ? { excludeTransactionIds: options.excludeTransactionIds }
      : {}),
    ...(options.excludeDocumentIds !== undefined
      ? { excludeDocumentIds: options.excludeDocumentIds }
      : {}),
  });
  return evaluated.report;
}

export async function getPersonalInflationResponse(
  tx: Tx,
  query: GetPersonalInflationQueryDto = {},
): Promise<PersonalInflationResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const today = getTodayInTimeZone(meta.timezone);
  const defaults = buildDefaultPeriods(today);

  const base: Period =
    query.baseFrom && query.baseTo
      ? { from: query.baseFrom, to: query.baseTo }
      : defaults.base;
  const current: Period =
    query.currentFrom && query.currentTo
      ? { from: query.currentFrom, to: query.currentTo }
      : defaults.current;
  const view = parseViewParam(query.view, "all");
  const level: 1 | 2 = query.level === "2" ? 2 : 1;
  const includeTotalChange = query.includeTotalChange !== "false";

  const evaluated = await evaluatePersonalInflationInternal(tx, {
    view,
    base,
    current,
    level,
    includeTotalChange,
  });

  const val = evaluated.report.value;
  return {
    level: evaluated.level,
    view: evaluated.view,
    base: evaluated.base,
    current: evaluated.current,
    includeTotalChange: evaluated.includeTotalChange,
    report: {
      value: val
        ? {
            rate: val.rate
              ? { n: val.rate.n.toString(10), d: val.rate.d.toString(10) }
              : null,
            priceDelta: val.priceDelta.toString(10),
            quantityDelta: val.quantityDelta.toString(10),
            mixDelta: val.mixDelta !== null ? val.mixDelta.toString(10) : null,
            matched: val.matched,
            excluded: val.excluded,
          }
        : null,
      period: evaluated.report.period,
      currency: evaluated.report.currency,
      complete: evaluated.report.complete,
      missing: [...evaluated.report.missing],
      sources: evaluated.report.sources.map((s) => ({
        id: s.id,
        day: s.day,
        version: s.version,
      })),
      asOf: evaluated.report.asOf,
      version: evaluated.report.version,
      assumptions: [...evaluated.report.assumptions],
    },
    coverage: {
      matchedCount: val?.matched ?? 0,
      excludedCount: val?.excluded ?? 0,
      baseMatchedSpendMinor: evaluated.matchedBaseSpendMinor.toString(10),
      currentMatchedSpendMinor: evaluated.matchedCurrentSpendMinor.toString(10),
      baseTotalSpendMinor:
        evaluated.baseTotalSpendMinor !== null
          ? evaluated.baseTotalSpendMinor.toString(10)
          : null,
      currentTotalSpendMinor:
        evaluated.currentTotalSpendMinor !== null
          ? evaluated.currentTotalSpendMinor.toString(10)
          : null,
      coverageRatio: evaluated.coverageRatio
        ? {
            n: evaluated.coverageRatio.n.toString(10),
            d: evaluated.coverageRatio.d.toString(10),
          }
        : null,
    },
    contributions: [...evaluated.contributions],
    exclusions: [...evaluated.exclusions],
    sources: [...evaluated.sourceRefs],
    basket: evaluated.basketSummary,
  };
}

export function registerPersonalInflationRoutes(
  app: FastifyInstance,
  options: RegisterPersonalInflationRoutesOptions = {},
): void {
  registerV1Route<
    unknown,
    GetPersonalInflationQueryDto,
    unknown,
    PersonalInflationResponseDto
  >(app, {
    method: "GET",
    path: "/personal-inflation",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "personal_inflation",
    idempotent: false,
    summary:
      "Compute deterministic Level 1 or consented Level 2 personal inflation (Laspeyres price index, price/quantity/mix decomposition, shrinkflation detection, coverage, exclusions, and sources)",
    tags: ["analytics", "personal-inflation"],
    querySchema: GetPersonalInflationQuerySchema,
    responseSchema: PersonalInflationResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getPersonalInflationResponse(tx, query),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    unknown,
    PersonalInflationBasketResponseDto
  >(app, {
    method: "GET",
    path: "/personal-inflation/basket",
    scope: "read:finance",
    requireSessionOnly: true,
    moduleKey: "personal_inflation",
    idempotent: false,
    summary:
      "Read the authenticated user's strictly private Level 2 personal inflation receipt basket, consent state, and pack/unit mappings",
    tags: ["analytics", "personal-inflation"],
    responseSchema: PersonalInflationBasketResponseSchema,
    handler: async ({ withScope: runScoped }) => {
      const body = await runScoped((tx) => getPersonalInflationBasket(tx));
      return { statusCode: 200, body };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    PutPersonalInflationBasketBodyDto,
    PersonalInflationBasketResponseDto
  >(app, {
    method: "PUT",
    path: "/personal-inflation/basket",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "personal_inflation",
    idempotent: true,
    summary:
      "Create or update the authenticated user's strictly private Level 2 personal inflation receipt basket, explicit consent, shared summary opt-in, and confirmed SKU pack/unit items",
    tags: ["analytics", "personal-inflation"],
    bodySchema: PutPersonalInflationBasketBodySchema,
    responseSchema: PersonalInflationBasketResponseSchema,
    handler: async ({ request, ctx, body, tx, withScope: runScoped }) => {
      const exec = (scopedTx: Tx) =>
        putPersonalInflationBasket(scopedTx, ctx, body, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ip: request.ip,
          userAgent:
            typeof request.headers["user-agent"] === "string"
              ? request.headers["user-agent"]
              : null,
        });
      const result = tx ? await exec(tx) : await runScoped(exec);
      return { statusCode: 200, body: result };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    unknown,
    RevokePersonalInflationConsentResponseDto
  >(app, {
    method: "DELETE",
    path: "/personal-inflation/basket/consent",
    scope: "write:transactions",
    requireSessionOnly: true,
    capability: "consent_revocation",
    idempotent: true,
    summary:
      "Revoke the authenticated user's Level 2 personal inflation consent (always-available consent revocation capability, works even when personal_inflation module is disabled)",
    tags: ["analytics", "personal-inflation"],
    responseSchema: RevokePersonalInflationConsentResponseSchema,
    handler: async ({ request, ctx, tx, withScope: runScoped }) => {
      const exec = (scopedTx: Tx) =>
        revokePersonalInflationConsent(scopedTx, ctx, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ip: request.ip,
          userAgent:
            typeof request.headers["user-agent"] === "string"
              ? request.headers["user-agent"]
              : null,
        });
      const result = tx ? await exec(tx) : await runScoped(exec);
      return { statusCode: 200, body: result };
    },
  });
}
