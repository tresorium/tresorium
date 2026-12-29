import { assertNoCardSecretsInText } from "./cardSecrets.js";
import type { SqlQueryClient } from "./modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  currencyScale,
  type MoneyTx,
  normalizeCurrency,
  reducePositiveRatio,
} from "./money.js";
import type { BankRow, Quote, QuoteBasis } from "./ports.js";
import {
  ConflictError,
  type Currency,
  type Day,
  type Id,
  isUuid,
  NotFoundError,
  type Ratio,
  ValidationError,
  type Visibility,
} from "./types.js";

export const CATEGORY_KINDS = ["expense", "income", "transfer"] as const;
export type CategoryKind = (typeof CATEGORY_KINDS)[number];

export const POSTING_KINDS = ["ordinary", "balance_adjustment"] as const;
export type PostingKind = (typeof POSTING_KINDS)[number];

const CATEGORY_KIND_SET: ReadonlySet<string> = new Set(CATEGORY_KINDS);
const POSTING_KIND_SET: ReadonlySet<string> = new Set(POSTING_KINDS);
const QUOTE_BASIS_SET: ReadonlySet<string> = new Set<QuoteBasis>([
  "raw",
  "adjusted",
  "fixing",
]);
const FX_MODE_SET: ReadonlySet<string> = new Set(["ledger", "tax", "live"]);

export const MAX_SPLIT_PARTS = 200;
export const MAX_ADJUSTMENT_REASON_LENGTH = 500;

export function isCategoryKind(value: unknown): value is CategoryKind {
  return typeof value === "string" && CATEGORY_KIND_SET.has(value);
}

export function isPostingKind(value: unknown): value is PostingKind {
  return typeof value === "string" && POSTING_KIND_SET.has(value);
}

export type LedgerTx = MoneyTx;

export interface PostTransactionOptions {
  readonly categoryId?: Id | null;
  readonly paymentMethodId?: Id | null;
  readonly source?: string;
  readonly fingerprint?: string | null;
  readonly fxMode?: "ledger" | "tax" | "live";
  readonly taxDeductiblePctBps?: number | null;
  readonly costCenter?: string | null;
  readonly postingKind?: PostingKind;
  readonly adjustmentReason?: string | null;
}

export interface SplitPartInput {
  readonly category: Id;
  readonly minor: bigint;
  readonly note?: string | null;
}

export interface SplitOptions {
  readonly bumpRevision?: boolean;
}

interface AccountScopeRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly archived_at: Date | string | null;
}

interface LockedTransactionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly amount_minor: string;
  readonly base_currency: string | null;
  readonly base_amount_minor: string | null;
  readonly fx_snapshot_id: string | null;
  readonly status: "posted" | "voided";
  readonly posting_kind: PostingKind;
}

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

/**
 * Allocates `totalTargetMinor` proportionally across `partsMinor` using the
 * exact `bigint` Largest-Remainder (Hamilton) method with deterministic
 * tie-breaking by original index order ("remis po kolejności").
 *
 * Guarantees:
 * - Exact sum preservation: `SUM(result) === totalTargetMinor`
 * - Odd sign symmetry: `allocate(-T, -parts) === -allocate(T, parts)`
 * - Every element fits within PostgreSQL signed 64-bit `bigint` bounds.
 */
export function allocateLargestRemainder(
  totalTargetMinor: bigint,
  partsMinor: readonly bigint[],
): bigint[] {
  assertPgBigInt(totalTargetMinor, "allocateLargestRemainder totalTargetMinor");

  if (!Array.isArray(partsMinor) || partsMinor.length === 0) {
    throw new ValidationError(
      "Largest-remainder allocation requires at least one part",
      { code: "EMPTY_SPLIT_PARTS" },
    );
  }

  let totalSource = 0n;
  for (let i = 0; i < partsMinor.length; i++) {
    const part = partsMinor[i]!;
    assertPgBigInt(part, `allocateLargestRemainder part[${i}]`);
    totalSource += part;
  }

  if (totalSource === 0n) {
    if (totalTargetMinor === 0n) {
      return partsMinor.map(() => 0n);
    }
    throw new ValidationError(
      "Cannot proportionally allocate a non-zero target across zero-sum parts",
      { code: "ZERO_SOURCE_SUM" },
    );
  }

  if (totalTargetMinor === 0n) {
    return partsMinor.map(() => 0n);
  }

  // Normalize sign so negative expenses and positive incomes break ties identically by index order
  const negateOutput = totalTargetMinor < 0n;
  const target = negateOutput ? -totalTargetMinor : totalTargetMinor;
  const signedSource = negateOutput ? -totalSource : totalSource;
  const denominator = signedSource > 0n ? signedSource : -signedSource;
  const flipNumerator = signedSource < 0n;

  interface RemainderEntry {
    readonly index: number;
    floor: bigint;
    readonly rem: bigint;
  }

  const entries: RemainderEntry[] = [];
  let floorSum = 0n;

  for (let i = 0; i < partsMinor.length; i++) {
    const signedPart = negateOutput ? -partsMinor[i]! : partsMinor[i]!;
    const rawNum = target * signedPart;
    const numerator = flipNumerator ? -rawNum : rawNum;

    // Euclidean floor division: numerator = floor * denominator + rem with 0 <= rem < denominator
    let floorVal = numerator / denominator;
    let rem = numerator % denominator;
    if (rem < 0n) {
      rem += denominator;
      floorVal -= 1n;
    }

    floorSum += floorVal;
    entries.push({ index: i, floor: floorVal, rem });
  }

  const remainderUnits = target - floorSum;
  if (remainderUnits < 0n || remainderUnits > BigInt(partsMinor.length)) {
    throw new Error(
      `Invariant violation in allocateLargestRemainder: remainderUnits=${remainderUnits.toString()}`,
    );
  }

  const ranked = [...entries].sort((a, b) => {
    if (a.rem > b.rem) return -1;
    if (a.rem < b.rem) return 1;
    return a.index - b.index;
  });

  const extraCount = Number(remainderUnits);
  for (let k = 0; k < extraCount; k++) {
    ranked[k]!.floor += 1n;
  }

  const allocated: bigint[] = new Array<bigint>(partsMinor.length);
  for (const entry of entries) {
    const finalValue = negateOutput ? -entry.floor : entry.floor;
    allocated[entry.index] = assertPgBigInt(
      finalValue,
      `allocateLargestRemainder result[${entry.index}]`,
    );
  }

  return allocated;
}

/**
 * Converts zero-net offsetting split parts (`SUM(partsMinor) === 0n`) from
 * `fromCurrency` to `toCurrency` using an exact rational FX `rate`, applying
 * largest-remainder reconciliation with index-order tie-breaking so that every
 * part reflects its true converted base value AND `SUM(result) === 0n`.
 */
export function allocateZeroNetByRate(
  partsMinor: readonly bigint[],
  fromCurrency: Currency,
  toCurrency: Currency,
  rate: Ratio,
): bigint[] {
  if (!Array.isArray(partsMinor) || partsMinor.length === 0) {
    throw new ValidationError(
      "Zero-net rate allocation requires at least one part",
      { code: "EMPTY_SPLIT_PARTS" },
    );
  }

  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(toCurrency);
  const reduced = reducePositiveRatio(rate.n, rate.d);

  let sourceSum = 0n;
  for (let i = 0; i < partsMinor.length; i++) {
    const part = assertPgBigInt(partsMinor[i]!, `allocateZeroNetByRate part[${i}]`);
    sourceSum += part;
  }
  if (sourceSum !== 0n) {
    throw new ValidationError(
      "allocateZeroNetByRate requires parts summing to 0",
      { code: "NON_ZERO_SOURCE_SUM" },
    );
  }

  const scaleDelta = currencyScale(to) - currencyScale(from);
  const rateNum =
    scaleDelta > 0 ? reduced.n * 10n ** BigInt(scaleDelta) : reduced.n;
  const rateDen =
    scaleDelta < 0 ? reduced.d * 10n ** BigInt(-scaleDelta) : reduced.d;

  interface RemainderEntry {
    readonly index: number;
    floor: bigint;
    readonly rem: bigint;
  }

  const entries: RemainderEntry[] = [];
  let floorSum = 0n;

  for (let i = 0; i < partsMinor.length; i++) {
    const numerator = partsMinor[i]! * rateNum;
    let floorVal = numerator / rateDen;
    let rem = numerator % rateDen;
    if (rem < 0n) {
      rem += rateDen;
      floorVal -= 1n;
    }
    floorSum += floorVal;
    entries.push({ index: i, floor: floorVal, rem });
  }

  const remainderUnits = 0n - floorSum;
  if (remainderUnits < 0n || remainderUnits > BigInt(partsMinor.length)) {
    throw new Error(
      `Invariant violation in allocateZeroNetByRate: remainderUnits=${remainderUnits.toString()}`,
    );
  }

  const ranked = [...entries].sort((a, b) => {
    if (a.rem > b.rem) return -1;
    if (a.rem < b.rem) return 1;
    return a.index - b.index;
  });

  const extraCount = Number(remainderUnits);
  for (let k = 0; k < extraCount; k++) {
    ranked[k]!.floor += 1n;
  }

  const allocated: bigint[] = new Array<bigint>(partsMinor.length);
  for (const entry of entries) {
    allocated[entry.index] = assertPgBigInt(
      entry.floor,
      `allocateZeroNetByRate result[${entry.index}]`,
    );
  }

  return allocated;
}

/**
 * Posts a ledger transaction onto `account` inside an active RLS-scoped
 * transaction, freezing an immutable `public.fx_snapshots` record and strictly
 * inheriting the parent account's `(workspace_id, scope_id, owner_user_id, visibility)`.
 */
export async function post(
  tx: LedgerTx,
  account: Id,
  row: BankRow,
  fx: Quote,
  options: PostTransactionOptions = {},
): Promise<Id> {
  if (!isUuid(account)) {
    throw new ValidationError("Invalid account id: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  if (!row || typeof row !== "object") {
    throw new ValidationError("Transaction row must be an object", {
      code: "INVALID_TRANSACTION_ROW",
    });
  }

  const bookedOn = assertIsoDay(row.booked);
  const occurredOn =
    row.occurred !== null && row.occurred !== undefined
      ? assertIsoDay(row.occurred)
      : null;

  if (!row.amount || typeof row.amount !== "object") {
    throw new ValidationError("Transaction amount must be a Money object", {
      code: "INVALID_MONEY",
    });
  }
  const amountMinor = assertPgBigInt(row.amount.minor, "transaction amount");
  const rowCurrency = normalizeCurrency(row.amount.currency);

  if (typeof row.payee !== "string" || row.payee.length > 240) {
    throw new ValidationError("Payee must be a string up to 240 characters", {
      code: "INVALID_PAYEE",
    });
  }
  if (typeof row.title !== "string" || row.title.length > 512) {
    throw new ValidationError("Title must be a string up to 512 characters", {
      code: "INVALID_TITLE",
    });
  }
  const payee = row.payee.trim();
  const title = row.title.trim();
  assertNoCardSecretsInText(payee, "payee");
  assertNoCardSecretsInText(title, "title");

  let sourceId: string | null = null;
  if (row.sourceId !== null && row.sourceId !== undefined) {
    if (typeof row.sourceId !== "string") {
      throw new ValidationError("sourceId must be a string or null", {
        code: "INVALID_SOURCE_ID",
      });
    }
    const trimmedSourceId = row.sourceId.trim();
    if (trimmedSourceId.length === 0 || trimmedSourceId.length > 256) {
      throw new ValidationError(
        "sourceId must be between 1 and 256 non-whitespace characters",
        { code: "INVALID_SOURCE_ID" },
      );
    }
    sourceId = trimmedSourceId;
  }

  const source = (options.source ?? "manual").trim();
  if (source.length === 0 || source.length > 64) {
    throw new ValidationError("Transaction source must be 1..64 characters", {
      code: "INVALID_SOURCE",
    });
  }

  const postingKind: PostingKind = options.postingKind ?? "ordinary";
  if (!isPostingKind(postingKind)) {
    throw new ValidationError(`Invalid postingKind: "${String(postingKind)}"`, {
      code: "INVALID_POSTING_KIND",
    });
  }

  let adjustmentReason: string | null = null;
  if (postingKind === "ordinary") {
    if (source === "balance_adjustment") {
      throw new ValidationError(
        "source 'balance_adjustment' is reserved for the dedicated balance adjustment path",
        { code: "INVALID_SOURCE" },
      );
    }
    if (
      options.adjustmentReason !== undefined &&
      options.adjustmentReason !== null
    ) {
      throw new ValidationError(
        "Ordinary transactions cannot specify adjustmentReason",
        { code: "INVALID_ADJUSTMENT_REASON" },
      );
    }
  } else {
    if (source !== "balance_adjustment") {
      throw new ValidationError(
        "postingKind 'balance_adjustment' can only be posted via the dedicated balance adjustment path",
        { code: "INVALID_POSTING_KIND" },
      );
    }
    if (amountMinor === 0n) {
      throw new ValidationError("Balance adjustment delta must be non-zero", {
        code: "ZERO_ADJUSTMENT_DELTA",
      });
    }
    const rawReason =
      typeof options.adjustmentReason === "string"
        ? options.adjustmentReason.trim()
        : "";
    if (
      rawReason.length === 0 ||
      rawReason.length > MAX_ADJUSTMENT_REASON_LENGTH
    ) {
      throw new ValidationError(
        `Adjustment reason must be 1..${MAX_ADJUSTMENT_REASON_LENGTH} characters`,
        { code: "ADJUSTMENT_REASON_REQUIRED" },
      );
    }
    assertNoCardSecretsInText(rawReason, "adjustmentReason");
    adjustmentReason = rawReason;
    if (
      (options.categoryId !== undefined && options.categoryId !== null) ||
      (options.paymentMethodId !== undefined &&
        options.paymentMethodId !== null) ||
      sourceId !== null ||
      (options.fingerprint !== undefined && options.fingerprint !== null) ||
      (options.taxDeductiblePctBps !== undefined &&
        options.taxDeductiblePctBps !== null) ||
      (options.costCenter !== undefined && options.costCenter !== null) ||
      payee !== "" ||
      title !== ""
    ) {
      throw new ValidationError(
        "Balance adjustments cannot carry category, payment method, bank match, tax/cost metadata, or payee/title text",
        { code: "INVALID_BALANCE_ADJUSTMENT" },
      );
    }
  }

  let fingerprint: string | null = null;
  if (options.fingerprint !== null && options.fingerprint !== undefined) {
    const trimmedFp = options.fingerprint.trim();
    if (trimmedFp.length === 0 || trimmedFp.length > 128) {
      throw new ValidationError("Fingerprint must be 1..128 characters", {
        code: "INVALID_FINGERPRINT",
      });
    }
    fingerprint = trimmedFp;
  }

  const fxMode = options.fxMode ?? "ledger";
  if (!FX_MODE_SET.has(fxMode)) {
    throw new ValidationError(`Invalid FX mode: "${String(fxMode)}"`, {
      code: "INVALID_FX_MODE",
    });
  }

  const taxDeductiblePctBps = options.taxDeductiblePctBps ?? null;
  if (
    taxDeductiblePctBps !== null &&
    (!Number.isInteger(taxDeductiblePctBps) ||
      taxDeductiblePctBps < 0 ||
      taxDeductiblePctBps > 10000)
  ) {
    throw new ValidationError(
      "taxDeductiblePctBps must be an integer between 0 and 10000",
      { code: "INVALID_TAX_DEDUCTIBLE_PCT" },
    );
  }

  let costCenter: string | null = null;
  if (options.costCenter !== null && options.costCenter !== undefined) {
    const trimmedCc = options.costCenter.trim();
    if (trimmedCc.length > 120) {
      throw new ValidationError("costCenter must be at most 120 characters", {
        code: "INVALID_COST_CENTER",
      });
    }
    costCenter = trimmedCc.length > 0 ? trimmedCc : null;
    assertNoCardSecretsInText(costCenter, "costCenter");
  }

  // Validate FX quote and compute exact converted base amount
  if (!fx || typeof fx !== "object") {
    throw new ValidationError("FX quote is required to post a transaction", {
      code: "INVALID_QUOTE",
    });
  }
  const fxSource = typeof fx.source === "string" ? fx.source.trim() : "";
  if (fxSource.length === 0 || fxSource.length > 64) {
    throw new ValidationError("FX quote source must be 1..64 characters", {
      code: "INVALID_QUOTE",
    });
  }
  if (!QUOTE_BASIS_SET.has(fx.basis)) {
    throw new ValidationError(`Invalid quote basis: "${String(fx.basis)}"`, {
      code: "INVALID_QUOTE_BASIS",
    });
  }
  if (typeof fx.at !== "string" || Number.isNaN(Date.parse(fx.at))) {
    throw new ValidationError("FX quote timestamp `at` must be a valid ISO instant", {
      code: "INVALID_QUOTE",
    });
  }

  const maybeExtendedFx = fx as Quote & {
    readonly effectiveDay?: Day;
    readonly tableNumber?: string | null;
  };
  const effectiveDay =
    typeof maybeExtendedFx.effectiveDay === "string"
      ? assertIsoDay(maybeExtendedFx.effectiveDay)
      : assertIsoDay(fx.at.slice(0, 10));
  const tableNumber =
    typeof maybeExtendedFx.tableNumber === "string" &&
    maybeExtendedFx.tableNumber.trim().length > 0
      ? maybeExtendedFx.tableNumber.trim().slice(0, 64)
      : null;

  const baseMoney = convertMoney(
    { minor: amountMinor, currency: rowCurrency },
    fx,
  );
  const reducedRate = reducePositiveRatio(fx.value.n, fx.value.d);

  const client = getQueryClient(tx);

  // Lock parent account FOR SHARE to serialize against archival or currency edits
  const accRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       currency,
       archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [account],
  );

  const accRow = accRes.rows[0] as AccountScopeRow | undefined;
  if (!accRow || typeof accRow.id !== "string") {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (accRow.archived_at !== null) {
    throw new ConflictError("Cannot post transaction to an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const accountCurrency = normalizeCurrency(accRow.currency);
  if (accountCurrency !== rowCurrency) {
    throw new ValidationError(
      `Transaction currency (${rowCurrency}) does not match account currency (${accountCurrency})`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          accountCurrency,
          transactionCurrency: rowCurrency,
        },
      },
    );
  }

  let categoryId: Id | null = null;
  if (options.categoryId !== null && options.categoryId !== undefined) {
    if (!isUuid(options.categoryId)) {
      throw new ValidationError("Invalid categoryId: expected UUID", {
        code: "INVALID_CATEGORY",
      });
    }
    const catRes = await client.query(
      `SELECT id, archived_at
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [accRow.workspace_id, accRow.scope_id, options.categoryId],
    );
    const catRow = catRes.rows[0] as
      | { id: string; archived_at: Date | string | null }
      | undefined;
    if (!catRow) {
      throw new ValidationError(
        "Category does not exist in the target account scope",
        { code: "INVALID_CATEGORY" },
      );
    }
    if (catRow.archived_at !== null) {
      throw new ValidationError("Cannot post to an archived category", {
        code: "CATEGORY_ARCHIVED",
      });
    }
    categoryId = catRow.id;
  }

  let paymentMethodId: Id | null = null;
  if (options.paymentMethodId !== null && options.paymentMethodId !== undefined) {
    if (!isUuid(options.paymentMethodId)) {
      throw new ValidationError("Invalid paymentMethodId: expected UUID", {
        code: "INVALID_PAYMENT_METHOD",
      });
    }
    const pmRes = await client.query(
      `SELECT id, archived_at
       FROM public.payment_methods
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND owner_user_id = $3::uuid
         AND visibility = $4::text
         AND id = $5::uuid
       LIMIT 1`,
      [
        accRow.workspace_id,
        accRow.scope_id,
        accRow.owner_user_id,
        accRow.visibility,
        options.paymentMethodId,
      ],
    );
    const pmRow = pmRes.rows[0] as
      | { id: string; archived_at: Date | string | null }
      | undefined;
    if (!pmRow) {
      throw new ValidationError(
        "Payment method does not exist in the target account scope",
        { code: "INVALID_PAYMENT_METHOD" },
      );
    }
    if (pmRow.archived_at !== null) {
      throw new ValidationError("Cannot link an archived payment method", {
        code: "PAYMENT_METHOD_ARCHIVED",
      });
    }
    paymentMethodId = pmRow.id;
  }

  if (sourceId !== null) {
    const dupCheck = await client.query(
      `SELECT 1 AS exists
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND account_id = $3::uuid
         AND source_id = $4::text
       LIMIT 1`,
      [accRow.workspace_id, accRow.scope_id, accRow.id, sourceId],
    );
    if (dupCheck.rows.length > 0) {
      throw new ConflictError(
        "A transaction with this sourceId already exists on this account",
        { code: "DUPLICATE_SOURCE_ID" },
      );
    }
  }

  // Insert immutable frozen FX snapshot inheriting parent account scope
  const snapRes = await client.query(
    `INSERT INTO public.fx_snapshots (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       source,
       table_number,
       effective_day,
       requested_day,
       mode,
       basis,
       from_currency,
       to_currency,
       rate_n,
       rate_d,
       source_minor,
       base_minor,
       quoted_at
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::text,
       $7::date,
       $8::date,
       $9::text,
       $10::text,
       $11::text,
       $12::text,
       $13::numeric(78,0),
       $14::numeric(78,0),
       $15::bigint,
       $16::bigint,
       $17::timestamptz
     )
     RETURNING id`,
    [
      accRow.workspace_id,
      accRow.scope_id,
      accRow.owner_user_id,
      accRow.visibility,
      fxSource,
      tableNumber,
      effectiveDay,
      bookedOn,
      fxMode,
      fx.basis,
      rowCurrency,
      baseMoney.currency,
      reducedRate.n.toString(10),
      reducedRate.d.toString(10),
      amountMinor.toString(10),
      baseMoney.minor.toString(10),
      fx.at,
    ],
  );
  const fxSnapshotId = String(snapRes.rows[0]?.id ?? "");

  const insertRes = await client.query(
    `INSERT INTO public.transactions (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       booked_on,
       occurred_on,
       amount_minor,
       currency,
       base_amount_minor,
       base_currency,
       fx_snapshot_id,
       payee,
       title,
       category_id,
       payment_method_id,
       source,
       source_id,
       fingerprint,
       tax_deductible_pct_bps,
       cost_center,
       posting_kind,
       adjustment_reason
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::date,
       $7::date,
       $8::bigint,
       $9::text,
       $10::bigint,
       $11::text,
       $12::uuid,
       $13::text,
       $14::text,
       $15::uuid,
       $16::uuid,
       $17::text,
       $18::text,
       $19::text,
       $20::integer,
       $21::text,
       $22::text,
       $23::text
     )
     ON CONFLICT (workspace_id, scope_id, account_id, source_id)
       WHERE source_id IS NOT NULL
       DO NOTHING
     RETURNING id`,
    [
      accRow.workspace_id,
      accRow.scope_id,
      accRow.owner_user_id,
      accRow.visibility,
      accRow.id,
      bookedOn,
      occurredOn,
      amountMinor.toString(10),
      rowCurrency,
      baseMoney.minor.toString(10),
      baseMoney.currency,
      fxSnapshotId,
      payee,
      title,
      categoryId,
      paymentMethodId,
      source,
      sourceId,
      fingerprint,
      taxDeductiblePctBps,
      costCenter,
      postingKind,
      adjustmentReason,
    ],
  );

  if (insertRes.rows.length === 0) {
    await client.query(
      `DELETE FROM public.fx_snapshots
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [accRow.workspace_id, accRow.scope_id, fxSnapshotId],
    );
    throw new ConflictError(
      "A transaction with this sourceId already exists on this account",
      { code: "DUPLICATE_SOURCE_ID" },
    );
  }
  return String(insertRes.rows[0]!.id);
}

/**
 * Replaces the split breakdown of transaction `id` atomically inside an active
 * RLS-scoped transaction.
 *
 * - Rejects empty parts or sum mismatch (`422 SPLIT_SUM_MISMATCH`) BEFORE any
 *   DELETE/INSERT so previous splits remain completely untouched.
 * - Validates every part category belongs to the parent transaction's exact
 *   `(workspace_id, scope_id)`.
 * - Allocates `base_amount_minor` across parts via `allocateLargestRemainder`
 *   with deterministic tie-breaking by order.
 * - Inherits parent `(workspace_id, scope_id, owner_user_id, visibility)`.
 */
export async function split(
  tx: LedgerTx,
  id: Id,
  parts: readonly SplitPartInput[],
  options: SplitOptions = {},
): Promise<void> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid transaction id: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new ValidationError("Split requires at least one part", {
      code: "EMPTY_SPLIT_PARTS",
    });
  }
  if (parts.length > MAX_SPLIT_PARTS) {
    throw new ValidationError(
      `Split cannot exceed ${MAX_SPLIT_PARTS} parts`,
      { code: "TOO_MANY_SPLIT_PARTS" },
    );
  }

  let partsSum = 0n;
  const uniqueCategoryIds = new Set<string>();
  const normalizedParts: Array<{
    readonly category: Id;
    readonly minor: bigint;
    readonly note: string | null;
  }> = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part || typeof part !== "object") {
      throw new ValidationError(`Split part[${i}] must be an object`, {
        code: "INVALID_SPLIT_PART",
      });
    }
    if (!isUuid(part.category)) {
      throw new ValidationError(
        `Split part[${i}] category must be a valid UUID`,
        { code: "INVALID_CATEGORY" },
      );
    }
    const partMinor = assertPgBigInt(part.minor, `split part[${i}].minor`);
    let note: string | null = null;
    if (part.note !== undefined && part.note !== null) {
      if (typeof part.note !== "string" || part.note.length > 240) {
        throw new ValidationError(
          `Split part[${i}] note must be at most 240 characters`,
          { code: "INVALID_SPLIT_NOTE" },
        );
      }
      const trimmedNote = part.note.trim();
      note = trimmedNote.length > 0 ? trimmedNote : null;
      assertNoCardSecretsInText(note, `splits[${i}].note`);
    }

    partsSum += partMinor;
    uniqueCategoryIds.add(part.category);
    normalizedParts.push({
      category: part.category,
      minor: partMinor,
      note,
    });
  }

  const client = getQueryClient(tx);

  const txRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       currency,
       amount_minor::text AS amount_minor,
       base_currency,
       base_amount_minor::text AS base_amount_minor,
       fx_snapshot_id,
       status,
       posting_kind
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [id],
  );

  const parent = txRes.rows[0] as LockedTransactionRow | undefined;
  if (!parent || typeof parent.id !== "string") {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (parent.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be split",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }

  if (parent.status === "voided") {
    throw new ConflictError("Cannot split a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  const parentAmountMinor = assertPgBigInt(
    BigInt(parent.amount_minor),
    "transaction.amount_minor",
  );

  if (partsSum !== parentAmountMinor) {
    throw new ValidationError(
      `Split parts sum (${partsSum.toString()}) does not equal transaction amount (${parentAmountMinor.toString()})`,
      {
        code: "SPLIT_SUM_MISMATCH",
        details: {
          expectedMinor: parentAmountMinor.toString(),
          actualMinor: partsSum.toString(),
          differenceMinor: (partsSum - parentAmountMinor).toString(),
        },
      },
    );
  }

  // Verify every split category exists inside parent's exact (workspace_id, scope_id) and is not archived
  const categoryList = [...uniqueCategoryIds];
  const catRes = await client.query(
    `SELECT id, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])`,
    [parent.workspace_id, parent.scope_id, categoryList],
  );
  if (catRes.rows.length !== categoryList.length) {
    throw new ValidationError(
      "One or more split categories do not exist in the transaction scope",
      { code: "INVALID_CATEGORY" },
    );
  }
  const hasArchivedCategory = catRes.rows.some(
    (r) => (r as { archived_at: Date | string | null }).archived_at !== null,
  );
  if (hasArchivedCategory) {
    throw new ValidationError("Cannot split into an archived category", {
      code: "CATEGORY_ARCHIVED",
    });
  }

  const txCurrency = normalizeCurrency(parent.currency);
  let effectiveBaseCurrency =
    parent.base_currency !== null
      ? normalizeCurrency(parent.base_currency)
      : null;

  if (effectiveBaseCurrency === null) {
    const wsRes = await client.query(
      `SELECT base_currency
       FROM public.workspaces
       WHERE id = $1::uuid
       LIMIT 1`,
      [parent.workspace_id],
    );
    const wsBase = wsRes.rows[0]?.base_currency;
    if (typeof wsBase === "string") {
      effectiveBaseCurrency = normalizeCurrency(wsBase);
    }
  }

  let parentBaseAmountMinor: bigint;
  if (parent.base_amount_minor !== null && parent.base_currency !== null) {
    parentBaseAmountMinor = assertPgBigInt(
      BigInt(parent.base_amount_minor),
      "transaction.base_amount_minor",
    );
  } else {
    // Never silently default 1:1 for foreign-currency transactions missing frozen FX
    if (effectiveBaseCurrency === null || txCurrency !== effectiveBaseCurrency) {
      throw new ValidationError(
        "Cannot split a foreign-currency transaction without frozen FX base amount",
        { code: "MISSING_BASE_FX" },
      );
    }
    parentBaseAmountMinor = parentAmountMinor;
  }

  let baseAllocations: bigint[];
  if (
    effectiveBaseCurrency !== null &&
    txCurrency === effectiveBaseCurrency &&
    parentBaseAmountMinor === parentAmountMinor
  ) {
    // Same-currency 1:1 (including zero-net offsetting splits like [-5000n, +5000n])
    baseAllocations = normalizedParts.map((p) => p.minor);
  } else if (parentAmountMinor !== 0n) {
    baseAllocations = allocateLargestRemainder(
      parentBaseAmountMinor,
      normalizedParts.map((p) => p.minor),
    );
  } else if (
    parentBaseAmountMinor === 0n &&
    normalizedParts.every((p) => p.minor === 0n)
  ) {
    baseAllocations = normalizedParts.map(() => 0n);
  } else {
    // Zero-net foreign-currency transaction with non-zero offsetting parts (e.g. [-5000n, +5000n] USD)
    if (parentBaseAmountMinor !== 0n) {
      throw new ValidationError(
        "Zero-net transaction cannot have a non-zero base amount",
        { code: "INVALID_BASE_FX" },
      );
    }
    if (!parent.fx_snapshot_id || effectiveBaseCurrency === null) {
      throw new ValidationError(
        "Cannot split a zero-net foreign-currency transaction with non-zero parts without an FX snapshot",
        { code: "MISSING_BASE_FX" },
      );
    }
    const snapRes = await client.query(
      `SELECT from_currency, to_currency, rate_n::text AS rate_n, rate_d::text AS rate_d
       FROM public.fx_snapshots
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [parent.workspace_id, parent.scope_id, parent.fx_snapshot_id],
    );
    const snap = snapRes.rows[0] as
      | {
          from_currency: string;
          to_currency: string;
          rate_n: string;
          rate_d: string;
        }
      | undefined;
    if (!snap) {
      throw new ValidationError(
        "Frozen FX snapshot not found for zero-net foreign-currency split",
        { code: "MISSING_BASE_FX" },
      );
    }
    if (
      normalizeCurrency(snap.from_currency) !== txCurrency ||
      normalizeCurrency(snap.to_currency) !== effectiveBaseCurrency
    ) {
      throw new ValidationError(
        "FX snapshot currency pair does not match transaction currencies",
        { code: "INVALID_BASE_FX" },
      );
    }
    baseAllocations = allocateZeroNetByRate(
      normalizedParts.map((p) => p.minor),
      txCurrency,
      effectiveBaseCurrency,
      {
        n: BigInt(snap.rate_n),
        d: BigInt(snap.rate_d),
      },
    );
  }

  // Protect splits referenced by asset_cost_parts before deleting existing splits
  const linkedAssetSplitRes = await client.query(
    `SELECT id, asset_id, split_id
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
       AND split_id IS NOT NULL
     ORDER BY id ASC
     LIMIT 1`,
    [parent.workspace_id, parent.scope_id, parent.id],
  );
  const linkedAssetSplit = linkedAssetSplitRes.rows[0] as
    | { id: string; asset_id: string; split_id: string }
    | undefined;
  if (linkedAssetSplit) {
    throw new ConflictError(
      "Cannot replace splits referenced by asset cost allocations; unlink asset parts first",
      {
        code: "LINKED_ASSET_COST_PART",
        details: {
          transactionId: parent.id,
          assetCostPartId: linkedAssetSplit.id,
          assetId: linkedAssetSplit.asset_id,
          splitId: linkedAssetSplit.split_id,
        },
      },
    );
  }

  // Sanitized cross-guardian check (M3v2-53 / C2): block replacing splits on a transaction
  // reconciled with a family allowance entry without exposing protected program details.
  const linkedAllowanceSplitRes = await client.query(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
       THEN app_rls.has_reconciled_allowance_links($1::uuid, ARRAY[$2::uuid])
       ELSE ARRAY[]::uuid[]
     END AS linked_ids`,
    [parent.scope_id, parent.id],
  );
  const linkedAllowanceSplitIds = (
    linkedAllowanceSplitRes.rows[0] as { linked_ids?: string[] | null } | undefined
  )?.linked_ids;
  if (Array.isArray(linkedAllowanceSplitIds) && linkedAllowanceSplitIds.length > 0) {
    throw new ConflictError(
      "Cannot replace splits of a transaction linked to a family allowance entry",
      {
        code: "LINKED_ALLOWANCE_ENTRY",
        details: {
          transactionId: parent.id,
        },
      },
    );
  }

  const linkedBizCostSplitRes = await client.query(
    `SELECT id, split_id
     FROM public.business_cost_allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
       AND split_id IS NOT NULL
     ORDER BY id ASC
     LIMIT 1`,
    [parent.workspace_id, parent.scope_id, parent.id],
  );
  const linkedBizCostSplit = linkedBizCostSplitRes.rows[0] as
    | { id: string; split_id: string }
    | undefined;
  if (linkedBizCostSplit) {
    throw new ConflictError(
      "Cannot replace splits of a transaction linked to a business cost allocation",
      {
        code: "LINKED_BUSINESS_COST_ALLOCATION",
        details: {
          transactionId: parent.id,
          allocationId: linkedBizCostSplit.id,
          splitId: linkedBizCostSplit.split_id,
        },
      },
    );
  }

  // Atomically replace existing splits only after all validations pass
  await client.query(
    `DELETE FROM public.splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [parent.workspace_id, parent.scope_id, parent.id],
  );

  for (let i = 0; i < normalizedParts.length; i++) {
    const part = normalizedParts[i]!;
    const baseMinor = baseAllocations[i]!;
    await client.query(
      `INSERT INTO public.splits (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         transaction_id,
         position,
         category_id,
         amount_minor,
         base_amount_minor,
         note
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::integer,
         $7::uuid,
         $8::bigint,
         $9::bigint,
         $10::text
       )`,
      [
        parent.workspace_id,
        parent.scope_id,
        parent.owner_user_id,
        parent.visibility,
        parent.id,
        i,
        part.category,
        part.minor.toString(10),
        baseMinor.toString(10),
        part.note,
      ],
    );
  }

  const nextCategoryId =
    normalizedParts.length === 1 ? normalizedParts[0]!.category : null;
  const shouldBumpRevision = options.bumpRevision ?? true;

  if (shouldBumpRevision) {
    await client.query(
      `UPDATE public.transactions
       SET category_id = $4::uuid,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [parent.workspace_id, parent.scope_id, parent.id, nextCategoryId],
    );
  } else {
    await client.query(
      `UPDATE public.transactions
       SET category_id = $4::uuid
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [parent.workspace_id, parent.scope_id, parent.id, nextCategoryId],
    );
  }
}

/**
 * Unconditionally guards one or more transactions before voiding, regardless of
 * whether optional modules (`subscriptions_cards`, `investments_net_worth`,
 * `country_packs`, `inbox`) are enabled.
 *
 * Locks target transaction rows in deterministic UUID-ASC order unless
 * `options.alreadyLocked === true`, then rejects voiding if any transaction is
 * linked to `public.flow_occurrences` (`409 LINKED_FLOW_OCCURRENCE`),
 * `public.oki_cash_events` (`409 LINKED_OKI_CASH_EVENT`), or
 * `public.inbox_bookings` (`409 LINKED_INBOX_BOOKING`).
 */
export async function assertTransactionsCanBeVoidedInTx(
  tx: LedgerTx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  transactionIds: readonly Id[],
  options: { readonly alreadyLocked?: boolean } = {},
): Promise<void> {
  if (!isUuid(scope.workspaceId) || !isUuid(scope.scopeId)) {
    throw new ValidationError("Invalid workspaceId or scopeId UUID", {
      code: "INVALID_UUID",
    });
  }
  const sortedIds = [...new Set(transactionIds)].sort((a, b) =>
    a.localeCompare(b),
  );
  if (sortedIds.length === 0) {
    return;
  }
  for (const txId of sortedIds) {
    if (!isUuid(txId)) {
      throw new ValidationError(`Invalid transactionId UUID: "${txId}"`, {
        code: "INVALID_UUID",
      });
    }
  }

  const client = getQueryClient(tx);

  if (!options.alreadyLocked) {
    await client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [scope.workspaceId, scope.scopeId, sortedIds],
    );
  }

  const linkedFlowOccRes = await client.query(
    `SELECT id, transaction_id
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedOcc = linkedFlowOccRes.rows[0] as
    | { id: string; transaction_id: string }
    | undefined;
  if (linkedOcc) {
    throw new ConflictError(
      "Cannot void a transaction linked to a forecast flow occurrence; unmatch the occurrence first",
      {
        code: "LINKED_FLOW_OCCURRENCE",
        details: {
          transactionId: linkedOcc.transaction_id,
          occurrenceId: linkedOcc.id,
        },
      },
    );
  }

  const linkedOkiEventRes = await client.query(
    `SELECT id, transaction_id
     FROM public.oki_cash_events
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedOki = linkedOkiEventRes.rows[0] as
    | { id: string; transaction_id: string }
    | undefined;
  if (linkedOki) {
    throw new ConflictError(
      "Cannot void a transaction linked to a confirmed OKI cash event",
      {
        code: "LINKED_OKI_CASH_EVENT",
        details: {
          transactionId: linkedOki.transaction_id,
          okiCashEventId: linkedOki.id,
        },
      },
    );
  }

  const linkedInboxBookingRes = await client.query(
    `SELECT id, transaction_id
     FROM public.inbox_bookings
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedInboxBooking = linkedInboxBookingRes.rows[0] as
    | { id: string; transaction_id: string }
    | undefined;
  if (linkedInboxBooking) {
    throw new ConflictError(
      "Cannot void a transaction linked to an accepted inbox booking",
      {
        code: "LINKED_INBOX_BOOKING",
        details: {
          transactionId: linkedInboxBooking.transaction_id,
          bookingId: linkedInboxBooking.id,
        },
      },
    );
  }

  const linkedProjectPartRes = await client.query(
    `SELECT id, project_id, transaction_id
     FROM public.project_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedProjectPart = linkedProjectPartRes.rows[0] as
    | { id: string; project_id: string; transaction_id: string }
    | undefined;
  if (linkedProjectPart) {
    throw new ConflictError(
      "Cannot void a transaction linked to a project budget allocation; unlink the project part first",
      {
        code: "LINKED_PROJECT_PART",
        details: {
          transactionId: linkedProjectPart.transaction_id,
          projectPartId: linkedProjectPart.id,
          projectId: linkedProjectPart.project_id,
        },
      },
    );
  }

  const linkedPersonalLoanRes = await client.query(
    `SELECT id, party_id, transaction_id
     FROM public.personal_loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedPersonalLoan = linkedPersonalLoanRes.rows[0] as
    | { id: string; party_id: string; transaction_id: string }
    | undefined;
  if (linkedPersonalLoan) {
    throw new ConflictError(
      "Cannot void a transaction linked to a personal loan or shared expense claim; remove the claim link first",
      {
        code: "LINKED_PERSONAL_LOAN",
        details: {
          transactionId: linkedPersonalLoan.transaction_id,
          personalLoanId: linkedPersonalLoan.id,
          partyId: linkedPersonalLoan.party_id,
        },
      },
    );
  }

  const linkedPersonalSettlementRes = await client.query(
    `SELECT id, claim_id, transaction_id
     FROM public.personal_settlements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedPersonalSettlement = linkedPersonalSettlementRes.rows[0] as
    | { id: string; claim_id: string; transaction_id: string }
    | undefined;
  if (linkedPersonalSettlement) {
    throw new ConflictError(
      "Cannot void a transaction linked to a personal loan repayment or settlement",
      {
        code: "LINKED_PERSONAL_SETTLEMENT",
        details: {
          transactionId: linkedPersonalSettlement.transaction_id,
          settlementId: linkedPersonalSettlement.id,
          claimId: linkedPersonalSettlement.claim_id,
        },
      },
    );
  }

  const linkedAssetCostPartRes = await client.query(
    `SELECT id, asset_id, transaction_id
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedAssetCostPart = linkedAssetCostPartRes.rows[0] as
    | { id: string; asset_id: string; transaction_id: string }
    | undefined;
  if (linkedAssetCostPart) {
    throw new ConflictError(
      "Cannot void a transaction linked to an asset cost allocation; unlink asset parts first",
      {
        code: "LINKED_ASSET_COST_PART",
        details: {
          transactionId: linkedAssetCostPart.transaction_id,
          assetCostPartId: linkedAssetCostPart.id,
          assetId: linkedAssetCostPart.asset_id,
        },
      },
    );
  }

  const linkedInstallmentRes = await client.query(
    `SELECT id, loan_id, linked_transaction_id
     FROM public.installments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND linked_transaction_id = ANY($3::uuid[])
     ORDER BY linked_transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedInstallment = linkedInstallmentRes.rows[0] as
    | { id: string; loan_id: string; linked_transaction_id: string }
    | undefined;
  if (linkedInstallment) {
    throw new ConflictError(
      "Cannot void a transaction linked to a loan installment",
      {
        code: "LINKED_INSTALLMENT",
        details: {
          transactionId: linkedInstallment.linked_transaction_id,
          installmentId: linkedInstallment.id,
          loanId: linkedInstallment.loan_id,
        },
      },
    );
  }

  const linkedRentReceiptRes = await client.query(
    `SELECT id, due_id, transaction_id
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedRentReceipt = linkedRentReceiptRes.rows[0] as
    | { id: string; due_id: string; transaction_id: string }
    | undefined;
  if (linkedRentReceipt) {
    throw new ConflictError(
      "Cannot void a transaction linked to a rent receipt",
      {
        code: "LINKED_RENT_RECEIPT",
        details: {
          transactionId: linkedRentReceipt.transaction_id,
          rentReceiptId: linkedRentReceipt.id,
          dueId: linkedRentReceipt.due_id,
        },
      },
    );
  }

  const linkedRentalDepositRes = await client.query(
    `SELECT id, asset_id, transaction_id
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedRentalDeposit = linkedRentalDepositRes.rows[0] as
    | { id: string; asset_id: string; transaction_id: string }
    | undefined;
  if (linkedRentalDeposit) {
    throw new ConflictError(
      "Cannot void a transaction linked to a rental security deposit",
      {
        code: "LINKED_RENTAL_DEPOSIT",
        details: {
          transactionId: linkedRentalDeposit.transaction_id,
          rentalDepositId: linkedRentalDeposit.id,
          assetId: linkedRentalDeposit.asset_id,
        },
      },
    );
  }

  // Sanitized cross-guardian check (M3v2-53): blocks voiding transactions linked to
  // reconciled family allowance entries even when caller is not an assigned guardian,
  // without exposing any protected allowance program/entry metadata.
  const linkedAllowanceRes = await client.query(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
       THEN app_rls.has_reconciled_allowance_links($1::uuid, $2::uuid[])
       ELSE ARRAY[]::uuid[]
     END AS linked_ids`,
    [scope.scopeId, sortedIds],
  );
  const linkedAllowanceIds = (
    linkedAllowanceRes.rows[0] as { linked_ids?: string[] | null } | undefined
  )?.linked_ids;
  if (Array.isArray(linkedAllowanceIds) && linkedAllowanceIds.length > 0) {
    throw new ConflictError(
      "Cannot void a transaction linked to a family allowance entry",
      {
        code: "LINKED_ALLOWANCE_ENTRY",
        details: {
          transactionId: linkedAllowanceIds[0]!,
        },
      },
    );
  }

  const linkedReservePaymentRes = await client.query(
    `SELECT id, reserve_id, transaction_id
     FROM public.reserve_payments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedReservePayment = linkedReservePaymentRes.rows[0] as
    | { id: string; reserve_id: string; transaction_id: string }
    | undefined;
  if (linkedReservePayment) {
    throw new ConflictError(
      "Cannot void a transaction allocated to a business reserve payment",
      {
        code: "LINKED_RESERVE_PAYMENT",
        details: {
          transactionId: linkedReservePayment.transaction_id,
          reservePaymentId: linkedReservePayment.id,
          reserveId: linkedReservePayment.reserve_id,
        },
      },
    );
  }

  const linkedBusinessCostRes = await client.query(
    `SELECT id, transaction_id
     FROM public.business_cost_allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     ORDER BY transaction_id ASC, id ASC
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, sortedIds],
  );
  const linkedBusinessCost = linkedBusinessCostRes.rows[0] as
    | { id: string; transaction_id: string }
    | undefined;
  if (linkedBusinessCost) {
    throw new ConflictError(
      "Cannot void a transaction linked to a business cost allocation",
      {
        code: "LINKED_BUSINESS_COST_ALLOCATION",
        details: {
          transactionId: linkedBusinessCost.transaction_id,
          allocationId: linkedBusinessCost.id,
        },
      },
    );
  }
}

/**
 * Singular wrapper around `assertTransactionsCanBeVoidedInTx`.
 */
export async function assertTransactionCanBeVoidedInTx(
  tx: LedgerTx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  transactionId: Id,
  options: { readonly alreadyLocked?: boolean } = {},
): Promise<void> {
  return assertTransactionsCanBeVoidedInTx(tx, scope, [transactionId], options);
}
