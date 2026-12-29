import {
  type CommitEffect,
  computeProposalEffectDigest,
  loadTransactionSnapshotsWithDigests,
  recordBookingConfirmations,
  recordEffects,
} from "./importEffects.js";
import {
  INBOX_PROPOSAL_WINDOW_DAYS,
  type InboxCandidate,
  type InboxMatchConflictReason,
  matchInboxDetailed,
} from "./inboxMatch.js";
import { allocateLargestRemainder, type LedgerTx, post } from "./ledger.js";
import type { SqlQueryClient } from "./modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  normalizeCurrency,
  reducePositiveRatio,
  type SupportedCurrency,
} from "./money.js";
import type { BankRow, Quote } from "./ports.js";
import {
  ConflictError,
  type Currency,
  type Day,
  type Id,
  isUuid,
  NotFoundError,
  ValidationError,
  type Visibility,
} from "./types.js";

export const RECONCILE_DATE_WINDOW_DAYS = 3;
export const TRANSFER_DATE_WINDOW_DAYS = 3;
export const MAX_RECONCILE_ROWS = 10_000;

/**
 * Explicit append-only provenance marker stored in `reversal_effects.revision`
 * ONLY when import rollback itself transitions a batch-owned `transfer_pairs`
 * row from `'proposed'` to `'rejected'`.
 *
 * Pre-existing historical rows and user-rejected proposals settled during
 * rollback keep `revision = 1`, ensuring `detectTransfers` fails closed
 * (keeps them suppressed) on any ambiguous historical rejection.
 */
export const ROLLBACK_REJECTED_PROPOSAL_REVERSAL_REVISION = 2n;

export const TRANSFER_PAIR_STATUSES = [
  "proposed",
  "confirmed",
  "rejected",
] as const;
export type TransferPairStatus = (typeof TRANSFER_PAIR_STATUSES)[number];

export const RECONCILE_DECISIONS = [
  "import",
  "duplicate",
  "conflict",
  "skip",
] as const;
export type ReconcileDecision = (typeof RECONCILE_DECISIONS)[number];

export type ReconcileConflictResolution = "import" | "skip";

export type ReconcileReason =
  | "SOURCE_ID_MATCH"
  | "FINGERPRINT_MATCH"
  | "BATCH_SOURCE_ID_DUPLICATE"
  | "SOURCE_ID_PAYLOAD_CONFLICT"
  | "VOIDED_SOURCE_ID_CONFLICT"
  | "BATCH_SOURCE_ID_CONFLICT"
  | "AMBIGUOUS_DATE_MATCH"
  | "USER_SKIP"
  | "USER_OVERRIDE_IMPORT"
  | "USER_RESTORE_VOIDED_SOURCE"
  | "INBOX_BANK_MATCH"
  | "INBOX_REVIEW_REQUIRED"
  | "PRIOR_REVIEW_REQUIRED"
  | "PRIOR_REVIEW_DISMISSED";

export interface InboxBankMatchRecord {
  readonly rowIndex: number;
  readonly bookingId: Id;
  readonly transactionId: Id;
  readonly oldBookedOn: Day;
  readonly newBookedOn: Day;
  readonly fxUpdated: boolean;
}

export interface InboxReviewRecord {
  readonly rowIndex: number;
  readonly sourceRef: string;
  readonly rowRef: string;
  readonly bankRow: BankRow;
  readonly fingerprint: string;
  readonly candidateBookingIds: readonly Id[];
  readonly reasons: readonly InboxMatchConflictReason[];
  readonly alreadyPersisted?: boolean;
}

export interface ConfirmedAnonymousMeta {
  readonly rowIndex: number;
  readonly transactionId: Id;
  readonly rowRef: string | null;
  readonly bankRow: BankRow;
  readonly fingerprint: string;
}

export interface FingerprintInput {
  readonly accountId: Id;
  readonly currency: Currency;
  readonly amountMinor: bigint;
  readonly payee: string;
  readonly title: string;
}

export interface ReconcileRowDecision {
  readonly rowIndex: number;
  readonly fingerprint: string;
  readonly sourceId: string | null;
  readonly decision: ReconcileDecision;
  readonly transactionId: Id | null;
  readonly reason: ReconcileReason | null;
  readonly conflictCandidateIds: readonly Id[];
}

export interface TransferPairRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly leftTransactionId: Id;
  readonly rightTransactionId: Id;
  readonly status: TransferPairStatus;
  /** Optional transfer fee in workspace base currency minor units (`bigint`). */
  readonly feeMinor: bigint | null;
  readonly createdAt: string;
  readonly revision: bigint;
}

export interface ReconcileResult {
  readonly accountId: Id;
  readonly batchId: Id | null;
  readonly decisions: readonly ReconcileRowDecision[];
  readonly postedIds: readonly Id[];
  readonly duplicateIds: readonly Id[];
  readonly conflicts: readonly ReconcileRowDecision[];
  readonly transferPairs: readonly TransferPairRecord[];
  readonly effects: readonly CommitEffect[];
  readonly inboxMatches?: readonly InboxBankMatchRecord[];
  readonly inboxReviews?: readonly InboxReviewRecord[];
  readonly confirmedAnonymousMeta?: readonly ConfirmedAnonymousMeta[];
}

export interface PreviewReconcileOptions {
  readonly source?: string;
  readonly batchId?: Id | null;
  readonly resolutions?: Readonly<Record<number, ReconcileConflictResolution>>;
}

export interface ReconcileClassification {
  readonly categoryId: Id;
  readonly ruleId?: Id | null;
  readonly packId?: string | null;
  readonly packVersion?: string | null;
}

export type TxLockMode = "share" | "update";

/**
 * Monotonic transaction UUID lock-order tracker shared across multi-step commit
 * phases (`restoreSourcesUnderLock` -> `reconcileDetailed` -> `detectTransfers`).
 *
 * All UUIDs are stored lowercased alongside the strongest lock mode currently
 * held (`"update"` dominates `"share"`). Once a transaction holds a lock on
 * `maxLockedId`, no subsequent phase may acquire a new lock on an unheld
 * pre-existing transaction with `id < maxLockedId` OR upgrade an already-held
 * `"share"` lock to `"update"`.
 */
export interface TxLockOrderGuard {
  /** Lowercased transaction UUIDs already locked (or created) by this transaction. */
  readonly lockedIds: Set<string>;
  /** Strongest lock mode held per lowercased transaction UUID (`"update"` dominates `"share"`). */
  readonly lockedModes: Map<string, TxLockMode>;
  /** Highest lowercased pre-existing transaction UUID locked so far, or null if none. */
  maxLockedId: string | null;
}

export function createTxLockOrderGuard(
  initialLockedIds: readonly Id[] = [],
  initialMode: TxLockMode = "update",
): TxLockOrderGuard {
  const lockedIds = new Set<string>();
  const lockedModes = new Map<string, TxLockMode>();
  let maxLockedId: string | null = null;
  for (const id of initialLockedIds) {
    const norm = id.toLowerCase();
    lockedIds.add(norm);
    lockedModes.set(norm, initialMode);
    if (maxLockedId === null || norm > maxLockedId) {
      maxLockedId = norm;
    }
  }
  return { lockedIds, lockedModes, maxLockedId };
}

export function hasTxLockMode(
  guard: TxLockOrderGuard,
  txId: Id,
  requiredMode: TxLockMode = "share",
): boolean {
  const norm = txId.toLowerCase();
  if (!guard.lockedIds.has(norm)) {
    return false;
  }
  const held = guard.lockedModes.get(norm) ?? "update";
  if (requiredMode === "update") {
    return held === "update";
  }
  return true;
}

export function recordLockedTransactionIds(
  guard: TxLockOrderGuard,
  ids: readonly Id[],
  mode: TxLockMode = "update",
): void {
  for (const id of ids) {
    const norm = id.toLowerCase();
    guard.lockedIds.add(norm);
    if (guard.lockedModes.get(norm) !== "update") {
      guard.lockedModes.set(norm, mode);
    }
    if (guard.maxLockedId === null || norm > guard.maxLockedId) {
      guard.maxLockedId = norm;
    }
  }
}

export function wouldInvertTxLockOrder(
  guard: TxLockOrderGuard,
  txId: Id,
  requiredMode: TxLockMode = "share",
): boolean {
  if (hasTxLockMode(guard, txId, requiredMode)) {
    return false;
  }
  const norm = txId.toLowerCase();
  // Upgrading an already-held FOR SHARE lock to FOR UPDATE is a deadlock hazard
  // under concurrent FOR SHARE holders even when norm === maxLockedId.
  if (guard.lockedIds.has(norm)) {
    return true;
  }
  if (guard.maxLockedId === null) {
    return false;
  }
  return norm < guard.maxLockedId.toLowerCase();
}

export interface ReconcileOptions extends PreviewReconcileOptions {
  readonly quote?: Quote;
  readonly quotesByDay?: ReadonlyMap<Day, Quote> | Readonly<Record<Day, Quote>>;
  readonly resolveQuote?: (
    row: BankRow,
    rowIndex: number,
    baseCurrency: SupportedCurrency,
  ) => Quote | undefined;
  readonly expectedAccountCurrency?: SupportedCurrency;
  readonly expectedBaseCurrency?: SupportedCurrency;
  readonly onConflict?: "hold" | "throw";
  /** When true, INBOX_REVIEW_REQUIRED / PRIOR_REVIEW_REQUIRED rows are held durably instead of throwing under onConflict="throw". */
  readonly holdInboxReviews?: boolean;
  /** Batch ID whose confirmations should be excluded from after-commit effect digests when batchId is null (e.g. imports.ts). */
  readonly confirmationBatchId?: Id | null;
  /** When true, caller handles persisting booking_confirmations (including inboxReviews) in the same transaction. */
  readonly deferConfirmations?: boolean;
  /** Optional operational page reference (e.g. `pass:<uuid>:<pageKey>`) for durable confirmations & active-pass scoping. */
  readonly pageRef?: string | null;
  /** Optional deterministic page key (e.g. `page:1` or `cursor:<sha256>`) used for stable anonymous row_ref across passes. */
  readonly pageKey?: string | null;
  /** Optional active sync traversal pass UUID; cross-page consumption is strictly scoped to this pass. */
  readonly activeSyncPassId?: Id | null;
  /** Optional confirmation timestamp override. */
  readonly confirmedAt?: string;
  /** Transaction IDs already consumed on earlier pages of the same multi-page sync pass (never re-consumed). */
  readonly excludeConsumedTxIds?: readonly Id[] | ReadonlySet<Id>;
  /** Test-only hook invoked right before acquiring FOR UPDATE locks on bank_match target transactions. */
  readonly onBeforeLockBankMatches?: () => Promise<void> | void;
  readonly detectTransfers?: boolean;
  /** Additional posted/restored transaction IDs to include in transfer detection seeding. */
  readonly extraTransferSeedIds?: readonly Id[];
  /** Monotonic transaction lock guard populated by an earlier restore pre-lock pass. */
  readonly txLockGuard?: TxLockOrderGuard;
  readonly classifyRow?: (
    row: BankRow,
    accountId: Id,
  ) => Id | ReconcileClassification | null;
}

export interface DetectTransfersOptions {
  readonly seedTransactionIds?: readonly Id[];
  /** Monotonic transaction lock guard preventing out-of-order FOR SHARE acquisitions. */
  readonly txLockGuard?: TxLockOrderGuard;
}

export interface PairTransferOptions {
  /** Optional explicit transfer fee in workspace base currency minor units (`bigint`). */
  readonly feeMinor?: bigint | null;
}

export interface ConfirmTransferPairOptions {
  readonly expectedRevision?: bigint;
  /** Optional updated transfer fee in workspace base currency minor units (`bigint`). */
  readonly feeMinor?: bigint | null;
}

export interface UnpairTransferOptions {
  readonly expectedRevision?: bigint;
}

export interface CashflowSummaryOptions {
  readonly scopeId?: Id;
  readonly accountId?: Id;
  readonly from?: Day;
  readonly to?: Day;
}

export interface CashflowSummary {
  readonly spending: bigint;
  readonly income: bigint;
  readonly net: bigint;
  readonly transferFees: bigint;
  readonly transferVolume: bigint;
}

interface AccountRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly archived_at: Date | string | null;
}

interface ExistingTxRow {
  readonly id: string;
  readonly account_id: string;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source_id: string | null;
  readonly fingerprint: string | null;
  readonly status: "posted" | "voided";
  readonly revision: string;
  readonly created_at: Date | string;
}

interface NormalizedExistingTx {
  readonly id: Id;
  readonly bookedOn: Day;
  readonly occurredOn: Day | null;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly sourceId: string | null;
  readonly fingerprint: string;
  readonly storedFingerprint: string | null;
  readonly hasStoredFingerprint: boolean;
  readonly status: "posted" | "voided";
  readonly revision: bigint;
}

interface NormalizedIncomingRow {
  readonly rowIndex: number;
  readonly row: BankRow;
  readonly sourceId: string | null;
  readonly sourceRef: string;
  readonly rowRef: string;
  readonly bookedOn: Day;
  readonly occurredOn: Day | null;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly payee: string;
  readonly title: string;
  readonly fingerprint: string;
}

interface WorkingDecision {
  readonly rowIndex: number;
  readonly fingerprint: string;
  readonly sourceId: string | null;
  decision: ReconcileDecision;
  transactionId: Id | null;
  reason: ReconcileReason | null;
  conflictCandidateIds: Id[];
  backfillSourceId: string | null;
  bankMatchBookingId: Id | null;
  batchDuplicateOfRowIndex: number | null;
}

interface FrozenFxSnapshotRate {
  readonly fromCurrency: SupportedCurrency;
  readonly toCurrency: SupportedCurrency;
  readonly rateN: bigint;
  readonly rateD: bigint;
}

interface TransferCandidateTxRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly base_amount_minor: string | null;
  readonly base_currency: string | null;
  readonly fx_from_currency: string | null;
  readonly fx_to_currency: string | null;
  readonly fx_rate_n: string | null;
  readonly fx_rate_d: string | null;
  readonly in_proposed_pair: boolean;
  readonly created_at: Date | string;
}

interface TransferCandidateTx {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly accountId: Id;
  readonly bookedOn: Day;
  readonly dayIndex: number;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly baseAmountMinor: bigint | null;
  readonly baseCurrency: SupportedCurrency | null;
  readonly fxSnapshot: FrozenFxSnapshotRate | null;
  readonly inProposedPair: boolean;
}

interface TransferPairDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly left_transaction_id: string;
  readonly right_transaction_id: string;
  readonly status: TransferPairStatus;
  readonly fee_minor: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

const LATIN_SPECIAL_MAP: Readonly<Record<string, string>> = {
  ł: "l",
  Ł: "l",
  đ: "d",
  Đ: "d",
  ø: "o",
  Ø: "o",
  ß: "ss",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
};

const LATIN_SPECIAL_RE = /[łŁđĐøØßæÆœŒ]/g;
const DIACRITIC_RE = /\p{Diacritic}/gu;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const TEXT_ENCODER = new TextEncoder();
const EPOCH_ISO_DAY: Day = "1970-01-01";

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function mapTransferPairRow(row: TransferPairDbRow): TransferPairRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    leftTransactionId: row.left_transaction_id,
    rightTransactionId: row.right_transaction_id,
    status: row.status,
    feeMinor:
      row.fee_minor !== null
        ? assertPgBigInt(BigInt(row.fee_minor), "transfer_pairs.fee_minor")
        : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

/**
 * Deterministically normalizes payee/title text for cross-source deduplication:
 * folds special Latin characters (including Polish `ł`/`Ł`), strips Unicode
 * diacritics, lowercases, and collapses non-alphanumeric separators to single spaces.
 */
export function normalizeFingerprintText(value: string): string {
  if (typeof value !== "string") {
    return "";
  }
  const foldedSpecial = value.replace(
    LATIN_SPECIAL_RE,
    (ch) => LATIN_SPECIAL_MAP[ch] ?? ch,
  );
  return foldedSpecial
    .normalize("NFKD")
    .replace(DIACRITIC_RE, "")
    .toLowerCase()
    .replace(NON_ALNUM_RE, " ")
    .trim();
}

async function sha256Hex(payload: string): Promise<string> {
  const bytes = TEXT_ENCODER.encode(payload);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes the canonical non-unique SHA-256 deduplication fingerprint (64 hex chars)
 * from normalized account, currency, exact `bigint` minor amount, payee, and title.
 * Dates are intentionally excluded from the base fingerprint so multiset matching
 * can tolerate ±3-day operation/booking shifts across file imports and PSD2 feeds.
 */
export async function computeTransactionFingerprint(
  input: FingerprintInput,
): Promise<string> {
  if (!isUuid(input.accountId)) {
    throw new ValidationError("Invalid account id: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const amountMinor = assertPgBigInt(input.amountMinor, "fingerprint amount");
  const canonicalPayload = JSON.stringify([
    "tresorium:tx-fp:v1",
    input.accountId.toLowerCase(),
    currency,
    amountMinor.toString(10),
    normalizeFingerprintText(input.payee),
    normalizeFingerprintText(input.title),
  ]);
  return sha256Hex(canonicalPayload);
}

interface NativePlainDate {
  until(
    other: NativePlainDate,
    options: { readonly largestUnit: "day" },
  ): { readonly days: number };
  add(duration: { readonly days: number }): NativePlainDate;
  toString(): string;
}

interface NativeTemporalNamespace {
  readonly PlainDate: {
    from(isoDay: string): NativePlainDate;
  };
}

function getTemporalPlainDate(): NativeTemporalNamespace["PlainDate"] {
  const temporal = (
    globalThis as unknown as { readonly Temporal?: NativeTemporalNamespace }
  ).Temporal;
  if (!temporal?.PlainDate) {
    throw new Error("Node 26 native Temporal.PlainDate is required");
  }
  return temporal.PlainDate;
}

function dayDiff(a: Day, b: Day): number {
  const PlainDate = getTemporalPlainDate();
  const da = PlainDate.from(assertIsoDay(a));
  const db = PlainDate.from(assertIsoDay(b));
  return Math.abs(da.until(db, { largestUnit: "day" }).days);
}

function shiftIsoDay(day: Day, deltaDays: number): Day {
  return getTemporalPlainDate()
    .from(assertIsoDay(day))
    .add({ days: deltaDays })
    .toString();
}

function toEpochDayIndex(
  day: Day,
  epochDate: NativePlainDate = getTemporalPlainDate().from(EPOCH_ISO_DAY),
): number {
  const plain = getTemporalPlainDate().from(assertIsoDay(day));
  return epochDate.until(plain, { largestUnit: "day" }).days;
}

function convertAccountFeeToBaseMinor(params: {
  readonly feeAccountMinor: bigint;
  readonly accountCurrency: SupportedCurrency;
  readonly workspaceBaseCurrency: SupportedCurrency;
  readonly fxSnapshot: FrozenFxSnapshotRate | null;
}): bigint | null {
  if (params.feeAccountMinor <= 0n) {
    return null;
  }
  if (params.accountCurrency === params.workspaceBaseCurrency) {
    return assertPgBigInt(params.feeAccountMinor, "transfer fee_minor");
  }
  if (
    params.fxSnapshot === null ||
    params.fxSnapshot.fromCurrency !== params.accountCurrency ||
    params.fxSnapshot.toCurrency !== params.workspaceBaseCurrency ||
    params.fxSnapshot.rateN <= 0n ||
    params.fxSnapshot.rateD <= 0n
  ) {
    return null;
  }
  const converted = convertMoney(
    { minor: params.feeAccountMinor, currency: params.accountCurrency },
    {
      instrument: `${params.accountCurrency}/${params.workspaceBaseCurrency}`,
      currency: params.workspaceBaseCurrency,
      value: {
        n: params.fxSnapshot.rateN,
        d: params.fxSnapshot.rateD,
      },
      at: "1970-01-01T00:00:00.000Z",
      source: "fx_snapshot",
      basis: "fixing",
    },
  );
  return converted.minor;
}

function evaluateDateWindow(
  incoming: { readonly bookedOn: Day; readonly occurredOn: Day | null },
  existing: { readonly bookedOn: Day; readonly occurredOn: Day | null },
  maxDays: number,
): { readonly anchorDiff: number; readonly bookedDiff: number } | null {
  const bookedDiff = dayDiff(incoming.bookedOn, existing.bookedOn);
  if (bookedDiff > maxDays) {
    return null;
  }

  const incomingAnchor = incoming.occurredOn ?? incoming.bookedOn;
  const existingAnchor = existing.occurredOn ?? existing.bookedOn;
  const anchorDiff = dayDiff(incomingAnchor, existingAnchor);
  if (anchorDiff > maxDays) {
    return null;
  }

  if (incoming.occurredOn !== null && existing.occurredOn !== null) {
    const occurredDiff = dayDiff(incoming.occurredOn, existing.occurredOn);
    if (occurredDiff > maxDays) {
      return null;
    }
  }

  return { anchorDiff, bookedDiff };
}

function buildIdentityQuote(currency: SupportedCurrency, bookedOn: Day): Quote {
  return {
    instrument: `${currency}/${currency}`,
    currency,
    value: { n: 1n, d: 1n },
    at: `${bookedOn}T00:00:00.000Z`,
    source: "identity",
    basis: "fixing",
  };
}

function resolveRowQuote(
  row: NormalizedIncomingRow,
  baseCurrency: SupportedCurrency,
  options: ReconcileOptions,
): Quote {
  if (options.resolveQuote) {
    const custom = options.resolveQuote(row.row, row.rowIndex, baseCurrency);
    if (custom !== undefined) {
      return custom;
    }
  }
  if (options.quotesByDay !== undefined) {
    const mapped =
      options.quotesByDay instanceof Map
        ? options.quotesByDay.get(row.bookedOn)
        : (options.quotesByDay as Readonly<Record<Day, Quote>>)[row.bookedOn];
    if (mapped !== undefined) {
      return mapped;
    }
  }
  if (options.quote !== undefined) {
    return options.quote;
  }
  if (row.currency === baseCurrency) {
    return buildIdentityQuote(row.currency, row.bookedOn);
  }
  throw new ConflictError(
    `Foreign-currency FX quote (${row.currency}/${baseCurrency} on ${row.bookedOn}) must be prepared outside the write transaction`,
    { code: "FX_PREPARE_REQUIRED" },
  );
}

const PASS_SCOPED_PAGE_REF_RE =
  /^pass:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const SUFFIX_PAGE_ANON_ROW_REF_RE =
  /^fp:([0-9a-f]{64}):([0-9]{4}-[0-9]{2}-[0-9]{2}):([0-9]+):pg:([0-9a-f]{64})$/i;
const PREFIX_PAGE_ANON_ROW_REF_RE =
  /^pg:([0-9a-f]{64}):fp:([0-9a-f]{64}):([0-9]{4}-[0-9]{2}-[0-9]{2}):([0-9]+)$/i;

/**
 * Canonicalizes page-scoped anonymous row references so legacy/restored
 * prefix-form (`pg:<pageHash>:fp:<fp>:<booked>:<occ>`) and canonical
 * suffix-form (`fp:<fp>:<booked>:<occ>:pg:<pageHash>`) resolve identically.
 * Named bank sourceIds (including values starting with `pg:` or `fp:`) are
 * returned unchanged.
 */
export function canonicalizeAnonymousRowRef(ref: string): string {
  const prefixMatch = PREFIX_PAGE_ANON_ROW_REF_RE.exec(ref);
  if (prefixMatch) {
    const [, pageHash, fp, booked, occ] = prefixMatch;
    return `fp:${fp!.toLowerCase()}:${booked!}:${occ!}:pg:${pageHash!.toLowerCase()}`;
  }
  const suffixMatch = SUFFIX_PAGE_ANON_ROW_REF_RE.exec(ref);
  if (suffixMatch) {
    const [, fp, booked, occ, pageHash] = suffixMatch;
    return `fp:${fp!.toLowerCase()}:${booked!}:${occ!}:pg:${pageHash!.toLowerCase()}`;
  }
  return ref;
}

/**
 * Expands page-scoped anonymous row references into both canonical suffix-form
 * and legacy/restored prefix-form for DB lookup queries while leaving named or
 * non-paginated references untouched.
 */
export function expandAnonymousRowRefVariants(refs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const ref of refs) {
    out.add(ref);
    const canonical = canonicalizeAnonymousRowRef(ref);
    out.add(canonical);
    const suffixMatch = SUFFIX_PAGE_ANON_ROW_REF_RE.exec(canonical);
    if (suffixMatch) {
      const [, fp, booked, occ, pageHash] = suffixMatch;
      out.add(`pg:${pageHash!}:fp:${fp!}:${booked!}:${occ!}`);
    }
  }
  return [...out];
}

async function resolvePageContext(params: {
  readonly pageRef?: string | null;
  readonly pageKey?: string | null;
  readonly activeSyncPassId?: Id | null;
}): Promise<{
  readonly normalizedPageRef: string | null;
  readonly normalizedPageKey: string | null;
  readonly activeSyncPassId: string | null;
  readonly pageTag: string | null;
}> {
  const rawPageRef =
    typeof params.pageRef === "string" && params.pageRef.trim().length > 0
      ? params.pageRef.trim()
      : null;
  const rawPageKey =
    typeof params.pageKey === "string" && params.pageKey.trim().length > 0
      ? params.pageKey.trim()
      : null;
  const rawPassId =
    typeof params.activeSyncPassId === "string" &&
    params.activeSyncPassId.trim().length > 0
      ? params.activeSyncPassId.trim().toLowerCase()
      : null;

  if (rawPassId !== null && !isUuid(rawPassId)) {
    throw new ValidationError("Invalid activeSyncPassId: expected UUID", {
      code: "INVALID_SYNC_PASS_ID",
    });
  }

  let parsedPassId: string | null = null;
  let parsedPageKey: string | null = null;
  if (rawPageRef !== null) {
    const passMatch = PASS_SCOPED_PAGE_REF_RE.exec(rawPageRef);
    if (passMatch) {
      parsedPassId = passMatch[1]!.toLowerCase();
      parsedPageKey = passMatch[2]!.trim();
    } else {
      parsedPageKey = rawPageRef;
    }
  }

  if (
    rawPassId !== null &&
    parsedPassId !== null &&
    rawPassId !== parsedPassId
  ) {
    throw new ValidationError(
      "activeSyncPassId does not match pass prefix in pageRef",
      { code: "INVALID_SYNC_PASS_ID" },
    );
  }

  const activeSyncPassId = rawPassId ?? parsedPassId;
  const effectiveRawPageKey = rawPageKey ?? parsedPageKey;
  if (effectiveRawPageKey === null) {
    return {
      normalizedPageRef: null,
      normalizedPageKey: null,
      activeSyncPassId,
      pageTag: null,
    };
  }

  // Hash the COMPLETE untruncated pageKey (NEVER the ephemeral passId!) so:
  // 1. >512-char cursors sharing a prefix never collide on page_ref or row_ref.
  // 2. Anonymous review row_refs stay deterministic across separate sync passes
  //    and export/restore!
  const pageTag = await sha256Hex(effectiveRawPageKey);
  const normalizedPageKey =
    effectiveRawPageKey.length <= 460
      ? effectiveRawPageKey
      : `cursor:${pageTag}`;

  let normalizedPageRef: string;
  if (activeSyncPassId !== null) {
    normalizedPageRef = `pass:${activeSyncPassId}:${normalizedPageKey}`;
  } else if (rawPageRef !== null) {
    normalizedPageRef =
      rawPageRef.length <= 512 ? rawPageRef : `cursor:${pageTag}`;
  } else {
    normalizedPageRef = normalizedPageKey;
  }

  return {
    normalizedPageRef,
    normalizedPageKey,
    activeSyncPassId,
    pageTag,
  };
}

async function normalizeIncomingRows(
  accountId: Id,
  accountCurrency: SupportedCurrency,
  rows: readonly BankRow[],
  pageParams: {
    readonly pageRef?: string | null;
    readonly pageKey?: string | null;
    readonly activeSyncPassId?: Id | null;
  } = {},
): Promise<{
  readonly normalizedRows: NormalizedIncomingRow[];
  readonly normalizedPageRef: string | null;
  readonly normalizedPageKey: string | null;
  readonly activeSyncPassId: string | null;
  readonly pageTag: string | null;
}> {
  if (!Array.isArray(rows)) {
    throw new ValidationError("rows must be an array of BankRow entries", {
      code: "INVALID_RECONCILE_ROWS",
    });
  }
  if (rows.length > MAX_RECONCILE_ROWS) {
    throw new ValidationError(
      `Cannot reconcile more than ${MAX_RECONCILE_ROWS} rows in a single batch`,
      { code: "TOO_MANY_RECONCILE_ROWS" },
    );
  }

  const {
    normalizedPageRef,
    normalizedPageKey,
    activeSyncPassId,
    pageTag,
  } = await resolvePageContext(pageParams);

  const normalized: NormalizedIncomingRow[] = [];
  const occCountByFpDay = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") {
      throw new ValidationError(`Row[${i}] must be a BankRow object`, {
        code: "INVALID_TRANSACTION_ROW",
      });
    }
    const bookedOn = assertIsoDay(row.booked);
    const occurredOn =
      row.occurred !== null && row.occurred !== undefined
        ? assertIsoDay(row.occurred)
        : null;
    if (!row.amount || typeof row.amount !== "object") {
      throw new ValidationError(`Row[${i}] amount must be a Money object`, {
        code: "INVALID_MONEY",
      });
    }
    const amountMinor = assertPgBigInt(row.amount.minor, `row[${i}].amount`);
    const currency = normalizeCurrency(row.amount.currency);
    if (currency !== accountCurrency) {
      throw new ValidationError(
        `Row[${i}] currency (${currency}) does not match account currency (${accountCurrency})`,
        {
          code: "CURRENCY_MISMATCH",
          details: {
            rowIndex: i,
            accountCurrency,
            rowCurrency: currency,
          },
        },
      );
    }
    if (typeof row.payee !== "string" || row.payee.length > 240) {
      throw new ValidationError(
        `Row[${i}] payee must be a string up to 240 characters`,
        { code: "INVALID_PAYEE" },
      );
    }
    if (typeof row.title !== "string" || row.title.length > 512) {
      throw new ValidationError(
        `Row[${i}] title must be a string up to 512 characters`,
        { code: "INVALID_TITLE" },
      );
    }
    const payee = row.payee.trim();
    const title = row.title.trim();

    let sourceId: string | null = null;
    if (row.sourceId !== null && row.sourceId !== undefined) {
      if (typeof row.sourceId !== "string") {
        throw new ValidationError(`Row[${i}] sourceId must be a string or null`, {
          code: "INVALID_SOURCE_ID",
        });
      }
      const trimmed = row.sourceId.trim();
      if (trimmed.length === 0 || trimmed.length > 256) {
        throw new ValidationError(
          `Row[${i}] sourceId must be 1..256 non-whitespace characters`,
          { code: "INVALID_SOURCE_ID" },
        );
      }
      sourceId = trimmed;
    }

    const fingerprint = await computeTransactionFingerprint({
      accountId,
      currency,
      amountMinor,
      payee,
      title,
    });

    let sourceRef: string;
    let rowRef: string;
    if (sourceId !== null) {
      sourceRef = sourceId.slice(0, 256);
      rowRef = sourceId.slice(0, 256);
    } else {
      const occKey = `${fingerprint}|${bookedOn}`;
      const occ = (occCountByFpDay.get(occKey) ?? 0) + 1;
      occCountByFpDay.set(occKey, occ);
      // When pageRef is present (e.g. paginated PSD2 sync), scope anonymous
      // null-sourceId row_ref/source_ref to that page hash so identical rows on
      // page 2 never collide with page 1, while re-syncing the same page stays
      // deterministic and idempotent (and raw cursor tokens never leak into DTOs).
      const fpRef = (
        pageTag !== null
          ? `fp:${fingerprint}:${bookedOn}:${occ}:pg:${pageTag}`
          : `fp:${fingerprint}:${bookedOn}:${occ}`
      ).slice(0, 256);
      sourceRef = fpRef;
      rowRef = fpRef;
    }

    normalized.push({
      rowIndex: i,
      row: {
        sourceId,
        booked: bookedOn,
        occurred: occurredOn,
        amount: { minor: amountMinor, currency },
        payee,
        title,
      },
      sourceId,
      sourceRef,
      rowRef,
      bookedOn,
      occurredOn,
      amountMinor,
      currency,
      payee,
      title,
      fingerprint,
    });
  }

  return {
    normalizedRows: normalized,
    normalizedPageRef,
    normalizedPageKey,
    activeSyncPassId,
    pageTag,
  };
}

async function acquireAccountReconcileLock(
  client: SqlQueryClient,
  accountId: Id,
): Promise<void> {
  await client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
     )`,
    [accountId.toLowerCase()],
  );
}

async function acquireScopeTransfersLock(
  client: SqlQueryClient,
  workspaceId: Id,
  scopeId: Id,
): Promise<void> {
  await client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:transfers:' || $1::text || ':' || $2::text, 0)
     )`,
    [workspaceId.toLowerCase(), scopeId.toLowerCase()],
  );
}

async function runReconcileInternal(
  tx: LedgerTx,
  account: Id,
  rows: readonly BankRow[],
  mode: "preview" | "commit",
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  if (!isUuid(account)) {
    throw new ValidationError("Invalid account id: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }

  const batchId = options.batchId ?? null;
  if (batchId !== null && !isUuid(batchId)) {
    throw new ValidationError("Invalid batchId: expected UUID", {
      code: "INVALID_IMPORT_BATCH",
    });
  }

  const source = (options.source ?? "import").trim();
  if (source.length === 0 || source.length > 64) {
    throw new ValidationError("Reconcile source must be 1..64 characters", {
      code: "INVALID_SOURCE",
    });
  }

  const client = getQueryClient(tx);

  // Strict lock hierarchy: acquire account advisory lock BEFORE row locks
  if (mode === "commit") {
    await acquireAccountReconcileLock(client, account);
  }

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
     LIMIT 1${mode === "commit" ? " FOR SHARE" : ""}`,
    [account],
  );
  const accRow = accRes.rows[0] as AccountRow | undefined;
  if (!accRow || typeof accRow.id !== "string") {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (accRow.archived_at !== null) {
    throw new ConflictError("Cannot reconcile transactions on an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const accountCurrency = normalizeCurrency(accRow.currency);

  // Strict global lock hierarchy:
  // tresorium:reconcile:<account> -> accounts FOR SHARE -> tresorium:transfers:<ws>:<scope>
  // -> import_batches FOR UPDATE -> transactions (UUID ASC) -> transfer_pairs (UUID ASC).
  // Acquiring the scope transfer lock BEFORE any transactions backfill/post mutation
  // eliminates AB-BA deadlocks against concurrent pairDetailed / confirmTransferPair calls.
  if (mode === "commit" && (options.detectTransfers !== false || batchId !== null)) {
    await acquireScopeTransfersLock(client, accRow.workspace_id, accRow.scope_id);
  }

  if (batchId !== null) {
    const batchRes = await client.query(
      `SELECT id, account_id, status, (expires_at <= now()) AS is_expired
       FROM public.import_batches
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR UPDATE`,
      [accRow.workspace_id, accRow.scope_id, batchId],
    );
    const batchRow = batchRes.rows[0] as
      | {
          id: string;
          account_id: string;
          status: string;
          is_expired: boolean;
        }
      | undefined;
    if (!batchRow) {
      throw new NotFoundError("Import batch not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (batchRow.account_id !== accRow.id) {
      throw new ValidationError(
        "Import batch belongs to a different account",
        { code: "IMPORT_BATCH_ACCOUNT_MISMATCH" },
      );
    }
    if (batchRow.status !== "preview") {
      if (batchRow.status === "committed") {
        throw new ConflictError("Cannot modify a committed import batch", {
          code: "IMPORT_BATCH_COMMITTED",
        });
      }
      if (
        batchRow.status === "reversed" ||
        batchRow.status === "partially_reversed"
      ) {
        throw new ConflictError("Cannot modify a reversed import batch", {
          code: "IMPORT_BATCH_REVERSED",
        });
      }
      if (batchRow.status === "expired") {
        throw new ConflictError("Cannot modify an expired import batch", {
          code: "IMPORT_BATCH_EXPIRED",
        });
      }
      if (batchRow.status === "failed") {
        throw new ConflictError("Cannot modify a failed import batch", {
          code: "IMPORT_BATCH_FAILED",
        });
      }
      throw new ConflictError("Import batch is not in preview state", {
        code: "IMPORT_BATCH_NOT_EDITABLE",
      });
    }
    if (batchRow.is_expired) {
      throw new ConflictError("Cannot modify an expired import batch", {
        code: "IMPORT_BATCH_EXPIRED",
      });
    }
  }

  const wsRes = await client.query(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [accRow.workspace_id],
  );
  const wsBaseCurrencyRaw = wsRes.rows[0]?.base_currency;
  if (typeof wsBaseCurrencyRaw !== "string") {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const baseCurrency = normalizeCurrency(wsBaseCurrencyRaw);

  if (
    (options.expectedAccountCurrency !== undefined &&
      accountCurrency !== normalizeCurrency(options.expectedAccountCurrency)) ||
    (options.expectedBaseCurrency !== undefined &&
      baseCurrency !== normalizeCurrency(options.expectedBaseCurrency))
  ) {
    throw new ConflictError(
      "Account or workspace currency changed concurrently; please retry",
      { code: "CURRENCY_CHANGED_CONCURRENTLY" },
    );
  }

  const {
    normalizedRows,
    normalizedPageRef,
    activeSyncPassId,
  } = await normalizeIncomingRows(accRow.id, accountCurrency, rows, {
    pageRef: options.pageRef,
    pageKey: options.pageKey,
    activeSyncPassId: options.activeSyncPassId,
  });

  // Validate explicit resolutions map upfront (including empty batches!)
  const resolutionsMap = new Map<number, ReconcileConflictResolution>();
  if (options.resolutions !== undefined) {
    for (const [rawIdx, action] of Object.entries(options.resolutions)) {
      const idx = Number(rawIdx);
      if (
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= normalizedRows.length
      ) {
        throw new ValidationError(
          `Resolution rowIndex "${rawIdx}" is out of range`,
          { code: "INVALID_RESOLUTION_INDEX" },
        );
      }
      if (action !== "import" && action !== "skip") {
        throw new ValidationError(
          `Resolution action for row ${idx} must be "import" or "skip"`,
          { code: "INVALID_RESOLUTION_ACTION" },
        );
      }
      resolutionsMap.set(idx, action);
    }
  }

  const extraTransferSeedIds: Id[] = [];
  if (options.extraTransferSeedIds !== undefined) {
    for (const seedId of options.extraTransferSeedIds) {
      if (!isUuid(seedId)) {
        throw new ValidationError(
          "Invalid extraTransferSeedIds entry: expected UUID",
          { code: "INVALID_TRANSACTION_ID" },
        );
      }
      if (!extraTransferSeedIds.includes(seedId)) {
        extraTransferSeedIds.push(seedId);
      }
    }
  }

  if (normalizedRows.length === 0) {
    if (batchId !== null) {
      await client.query(
        `DELETE FROM public.import_rows
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND batch_id = $3::uuid
           AND row_index >= 0`,
        [accRow.workspace_id, accRow.scope_id, batchId],
      );
      if (mode === "commit") {
        await client.query(
          `UPDATE public.import_batches
           SET status = 'committed',
               committed_at = now(),
               row_count = 0,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [accRow.workspace_id, accRow.scope_id, batchId],
        );
      } else {
        await client.query(
          `UPDATE public.import_batches
           SET row_count = 0,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [accRow.workspace_id, accRow.scope_id, batchId],
        );
      }
    }

    let emptyBatchTransferPairs: TransferPairRecord[] = [];
    const emptyBatchEffects: CommitEffect[] = [];
    if (
      mode === "commit" &&
      options.detectTransfers !== false &&
      extraTransferSeedIds.length > 0
    ) {
      emptyBatchTransferPairs = await detectTransfers(
        tx,
        { workspaceId: accRow.workspace_id, scopeId: accRow.scope_id },
        {
          seedTransactionIds: extraTransferSeedIds,
          ...(options.txLockGuard ? { txLockGuard: options.txLockGuard } : {}),
        },
      );
      const proposedPairs = emptyBatchTransferPairs
        .filter((pair) => pair.status === "proposed")
        .sort((a, b) => {
          const la = a.id.toLowerCase();
          const lb = b.id.toLowerCase();
          return la < lb ? -1 : la > lb ? 1 : 0;
        });
      for (const pair of proposedPairs) {
        emptyBatchEffects.push({
          kind: "proposal",
          rowIndex: null,
          transactionId: null,
          pairId: pair.id,
          beforeSource: null,
          beforeFingerprint: null,
          beforeOpening: null,
          afterRevision: pair.revision,
          digest: await computeProposalEffectDigest(pair),
        });
      }
    }

    const emptyResult: ReconcileResult = {
      accountId: accRow.id,
      batchId,
      decisions: [],
      postedIds: [],
      duplicateIds: [],
      conflicts: [],
      transferPairs: emptyBatchTransferPairs,
      effects: emptyBatchEffects,
      inboxMatches: [],
      inboxReviews: [],
    };
    if (mode === "commit" && batchId !== null && emptyBatchEffects.length > 0) {
      await recordEffects(tx, batchId, emptyResult);
    }
    return emptyResult;
  }

  // Load existing transactions on this account via indexed source_id and booked_on window queries
  const incomingSourceIds = [
    ...new Set(
      normalizedRows
        .map((r) => r.sourceId)
        .filter((s): s is string => s !== null),
    ),
  ];

  let minBooked = normalizedRows[0]!.bookedOn;
  let maxBooked = normalizedRows[0]!.bookedOn;
  for (let i = 1; i < normalizedRows.length; i++) {
    const d = normalizedRows[i]!.bookedOn;
    if (d < minBooked) minBooked = d;
    if (d > maxBooked) maxBooked = d;
  }
  const windowStart = shiftIsoDay(minBooked, -RECONCILE_DATE_WINDOW_DAYS);
  const windowEnd = shiftIsoDay(maxBooked, RECONCILE_DATE_WINDOW_DAYS);

  const existingById = new Map<Id, ExistingTxRow>();
  const orderedExistingIds: Id[] = [];

  const addExistingRow = (r: ExistingTxRow): void => {
    if (!existingById.has(r.id)) {
      existingById.set(r.id, r);
      orderedExistingIds.push(r.id);
    }
  };

  if (incomingSourceIds.length > 0) {
    const bySourceRes = await client.query(
      `SELECT
         id,
         account_id,
         booked_on::text AS booked_on,
         occurred_on::text AS occurred_on,
         amount_minor::text AS amount_minor,
         currency,
         payee,
         title,
         source_id,
         fingerprint,
         status,
         revision::text AS revision,
         created_at
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND account_id = $3::uuid
         AND posting_kind = 'ordinary'
         AND source_id = ANY($4::text[])
       ORDER BY booked_on ASC, created_at ASC, id ASC`,
      [accRow.workspace_id, accRow.scope_id, accRow.id, incomingSourceIds],
    );
    for (const row of bySourceRes.rows as unknown as ExistingTxRow[]) {
      addExistingRow(row);
    }
  }

  const windowRes = await client.query(
    `SELECT
       id,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       source_id,
       fingerprint,
       status,
       revision::text AS revision,
       created_at
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND account_id = $3::uuid
       AND status = 'posted'
       AND posting_kind = 'ordinary'
       AND booked_on >= $4::date
       AND booked_on <= $5::date
     ORDER BY booked_on ASC, created_at ASC, id ASC`,
    [
      accRow.workspace_id,
      accRow.scope_id,
      accRow.id,
      windowStart,
      windowEnd,
    ],
  );
  for (const row of windowRes.rows as unknown as ExistingTxRow[]) {
    addExistingRow(row);
  }

  // Normalize existing rows and preserve deterministic occurrence order (booked_on ASC, created_at ASC, id ASC)
  const rawExistingList = orderedExistingIds
    .map((id) => existingById.get(id)!)
    .sort((a, b) => {
      const ba = String(a.booked_on).slice(0, 10);
      const bb = String(b.booked_on).slice(0, 10);
      if (ba !== bb) return ba < bb ? -1 : 1;
      const ca = toIsoInstant(a.created_at);
      const cb = toIsoInstant(b.created_at);
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const existingList: NormalizedExistingTx[] = [];
  const existingNormById = new Map<Id, NormalizedExistingTx>();
  const existingBySourceId = new Map<string, NormalizedExistingTx>();
  const postedByFingerprint = new Map<string, NormalizedExistingTx[]>();

  for (const raw of rawExistingList) {
    const bookedOn = assertIsoDay(String(raw.booked_on).slice(0, 10));
    const occurredOn = raw.occurred_on
      ? assertIsoDay(String(raw.occurred_on).slice(0, 10))
      : null;
    const amountMinor = assertPgBigInt(
      BigInt(raw.amount_minor),
      "transactions.amount_minor",
    );
    const currency = normalizeCurrency(raw.currency);
    const computedFp = await computeTransactionFingerprint({
      accountId: accRow.id,
      currency,
      amountMinor,
      payee: raw.payee,
      title: raw.title,
    });
    const norm: NormalizedExistingTx = {
      id: raw.id,
      bookedOn,
      occurredOn,
      amountMinor,
      currency,
      sourceId: raw.source_id,
      fingerprint: computedFp,
      storedFingerprint: raw.fingerprint,
      hasStoredFingerprint: raw.fingerprint !== null,
      status: raw.status,
      revision: assertPgBigInt(BigInt(raw.revision), "transactions.revision"),
    };
    existingList.push(norm);
    existingNormById.set(norm.id, norm);
    if (norm.sourceId !== null) {
      existingBySourceId.set(norm.sourceId, norm);
    }
    if (norm.status === "posted") {
      const bucket = postedByFingerprint.get(norm.fingerprint) ?? [];
      bucket.push(norm);
      postedByFingerprint.set(norm.fingerprint, bucket);
      if (
        norm.storedFingerprint !== null &&
        norm.storedFingerprint !== norm.fingerprint
      ) {
        const storedBucket =
          postedByFingerprint.get(norm.storedFingerprint) ?? [];
        storedBucket.push(norm);
        postedByFingerprint.set(norm.storedFingerprint, storedBucket);
      }
    }
  }

  // Load prior booking_confirmations on this (account_id, source) so exact source
  // replays after bank_match / resolution are deduplicated and unresolved review_required
  // rows are idempotently skipped on overlap retries without duplicating or double-posting.
  // Also include raw 64-hex fingerprints for null-sourceId rows so prior confirmed
  // duplicates written by recordBookingConfirmations (source_ref = fp, row_ref = null)
  // are recognized in Pass 1 before Pass 1.5 can touch a newer awaiting_bank booking.
  const incomingSourceRefs = expandAnonymousRowRefVariants([
    ...new Set([
      ...normalizedRows.map((r) => r.sourceRef),
      ...normalizedRows
        .filter((r) => r.sourceId === null)
        .map((r) => r.fingerprint),
    ]),
  ]);
  const incomingRowRefs = expandAnonymousRowRefVariants([
    ...new Set(normalizedRows.map((r) => r.rowRef)),
  ]);
  const confirmedSourceRefTxId = new Map<string, Id>();
  const confirmedRowRefTxId = new Map<string, Id>();
  interface ConfirmedFingerprintCandidate {
    readonly transactionId: Id;
    readonly bookedOn: Day;
    readonly occurredOn: Day | null;
    readonly createdAt: string;
  }
  const confirmedFingerprintCandidates = new Map<
    string,
    ConfirmedFingerprintCandidate[]
  >();
  const dismissedRowRefs = new Set<string>();
  const unresolvedReviewRowRefs = new Set<string>();
  const seenReviewRowRefs = new Set<string>();
  const currentPageConfirmedTxIds = new Set<Id>();
  const otherPageConfirmedTxIds = new Set<Id>();

  const activePassPrefix =
    activeSyncPassId !== null ? `pass:${activeSyncPassId}:` : null;

  // Cross-page durable consumption is strictly scoped to the ACTIVE pagination
  // traversal (`pass:<activeSyncPassId>:` prefix AND page_ref !== normalizedPageRef).
  // Historical confirmations from older completed sync passes (different passId,
  // un-passed legacy page_ref, or restored page_ref IS NULL) are NEVER excluded!
  const classifyConfirmedPageOwnership = (row: {
    readonly source_ref: string;
    readonly row_ref: string | null;
    readonly page_ref: string | null;
    readonly payload_source_id: string | null;
    readonly direct_tx_source_id: string | null;
  }): {
    readonly isNamedConfirmation: boolean;
    readonly belongsToDifferentPage: boolean;
    readonly matchesCurrentPage: boolean;
  } => {
    const isNamedConfirmation =
      row.payload_source_id !== null ||
      (row.direct_tx_source_id !== null &&
        (row.source_ref === row.direct_tx_source_id ||
          row.row_ref === row.direct_tx_source_id));
    if (
      normalizedPageRef === null ||
      activePassPrefix === null ||
      row.page_ref === null
    ) {
      return {
        isNamedConfirmation,
        belongsToDifferentPage: false,
        matchesCurrentPage: false,
      };
    }
    const passMatch = PASS_SCOPED_PAGE_REF_RE.exec(row.page_ref);
    if (!passMatch) {
      return {
        isNamedConfirmation,
        belongsToDifferentPage: false,
        matchesCurrentPage: false,
      };
    }
    const normalizedRowPageRef = `pass:${passMatch[1]!.toLowerCase()}:${passMatch[2]!.trim()}`;
    if (!normalizedRowPageRef.startsWith(activePassPrefix)) {
      return {
        isNamedConfirmation,
        belongsToDifferentPage: false,
        matchesCurrentPage: false,
      };
    }
    const matchesCurrentPage = normalizedRowPageRef === normalizedPageRef;
    const belongsToDifferentPage = normalizedRowPageRef !== normalizedPageRef;
    return {
      isNamedConfirmation,
      belongsToDifferentPage,
      matchesCurrentPage,
    };
  };

  if (incomingSourceRefs.length > 0 || incomingRowRefs.length > 0) {
    const priorBcRes = await client.query(
      `SELECT
         bc.id,
         bc.state,
         bc.transaction_id,
         bc.source_ref,
         bc.row_ref,
         bc.page_ref,
         (bc.bank_row_payload->>'sourceId') AS payload_source_id,
         t_direct.source_id AS direct_tx_source_id,
         t_direct.status AS direct_tx_status,
         t_direct.booked_on::text AS direct_tx_booked_on,
         t_direct.occurred_on::text AS direct_tx_occurred_on,
         t_direct.created_at AS direct_tx_created_at,
         res.state AS resolution_state,
         res.transaction_id AS resolution_transaction_id,
         t_res.status AS res_tx_status,
         brd.id AS dismissal_id
       FROM public.booking_confirmations AS bc
       LEFT JOIN public.transactions AS t_direct
         ON t_direct.workspace_id = bc.workspace_id
        AND t_direct.scope_id = bc.scope_id
        AND t_direct.id = bc.transaction_id
       LEFT JOIN public.booking_confirmations AS res
         ON res.workspace_id = bc.workspace_id
        AND res.scope_id = bc.scope_id
        AND res.resolves_confirmation_id = bc.id
       LEFT JOIN public.transactions AS t_res
         ON t_res.workspace_id = res.workspace_id
        AND t_res.scope_id = res.scope_id
        AND t_res.id = res.transaction_id
       LEFT JOIN public.booking_review_dismissals AS brd
         ON brd.workspace_id = bc.workspace_id
        AND brd.scope_id = bc.scope_id
        AND brd.confirmation_id = bc.id
       WHERE bc.workspace_id = $1::uuid
         AND bc.scope_id = $2::uuid
         AND bc.account_id = $3::uuid
         AND bc.source = $4::text
         AND (bc.source_ref = ANY($5::text[]) OR bc.row_ref = ANY($6::text[]))
       ORDER BY bc.confirmed_at DESC, bc.id DESC`,
      [
        accRow.workspace_id,
        accRow.scope_id,
        accRow.id,
        source,
        incomingSourceRefs,
        incomingRowRefs,
      ],
    );
    for (const row of priorBcRes.rows as Array<{
      id: string;
      state: "confirmed" | "review_required" | "dismissed";
      transaction_id: string | null;
      source_ref: string;
      row_ref: string | null;
      page_ref: string | null;
      payload_source_id: string | null;
      direct_tx_source_id: string | null;
      direct_tx_status: string | null;
      direct_tx_booked_on: string | null;
      direct_tx_occurred_on: string | null;
      direct_tx_created_at: Date | string | null;
      resolution_state: "confirmed" | "review_required" | "dismissed" | null;
      resolution_transaction_id: string | null;
      res_tx_status: string | null;
      dismissal_id: string | null;
    }>) {
      if (
        row.state === "confirmed" &&
        row.transaction_id !== null &&
        row.direct_tx_status === "posted"
      ) {
        const {
          isNamedConfirmation,
          belongsToDifferentPage,
          matchesCurrentPage,
        } = classifyConfirmedPageOwnership(row);
        const canonicalSourceRef = isNamedConfirmation
          ? row.source_ref
          : canonicalizeAnonymousRowRef(row.source_ref);
        const canonicalRowRef =
          row.row_ref !== null
            ? isNamedConfirmation
              ? row.row_ref
              : canonicalizeAnonymousRowRef(row.row_ref)
            : null;
        if (belongsToDifferentPage) {
          otherPageConfirmedTxIds.add(row.transaction_id);
          continue;
        }
        if (matchesCurrentPage) {
          currentPageConfirmedTxIds.add(row.transaction_id);
        }
        if (!confirmedSourceRefTxId.has(canonicalSourceRef)) {
          confirmedSourceRefTxId.set(canonicalSourceRef, row.transaction_id);
        }
        if (
          canonicalRowRef !== null &&
          !confirmedRowRefTxId.has(canonicalRowRef)
        ) {
          confirmedRowRefTxId.set(canonicalRowRef, row.transaction_id);
        }
        if (
          !isNamedConfirmation &&
          /^[0-9a-f]{64}$/.test(row.source_ref) &&
          row.direct_tx_booked_on !== null
        ) {
          let list = confirmedFingerprintCandidates.get(row.source_ref);
          if (!list) {
            list = [];
            confirmedFingerprintCandidates.set(row.source_ref, list);
          }
          if (!list.some((c) => c.transactionId === row.transaction_id)) {
            list.push({
              transactionId: row.transaction_id,
              bookedOn: assertIsoDay(
                String(row.direct_tx_booked_on).slice(0, 10),
              ),
              occurredOn: row.direct_tx_occurred_on
                ? assertIsoDay(String(row.direct_tx_occurred_on).slice(0, 10))
                : null,
              createdAt: row.direct_tx_created_at
                ? toIsoInstant(row.direct_tx_created_at)
                : "",
            });
          }
        }
      } else if (row.state === "review_required" && row.row_ref !== null) {
        const isNamedReview = row.payload_source_id !== null;
        const canonicalSourceRef = isNamedReview
          ? row.source_ref
          : canonicalizeAnonymousRowRef(row.source_ref);
        const canonicalRowRef = isNamedReview
          ? row.row_ref
          : canonicalizeAnonymousRowRef(row.row_ref);
        if (seenReviewRowRefs.has(canonicalRowRef)) {
          continue;
        }
        seenReviewRowRefs.add(canonicalRowRef);
        if (row.dismissal_id !== null) {
          dismissedRowRefs.add(canonicalRowRef);
        } else if (row.resolution_state === null) {
          unresolvedReviewRowRefs.add(canonicalRowRef);
        } else if (
          row.resolution_state === "confirmed" &&
          row.resolution_transaction_id !== null &&
          row.res_tx_status === "posted"
        ) {
          if (!confirmedSourceRefTxId.has(canonicalSourceRef)) {
            confirmedSourceRefTxId.set(
              canonicalSourceRef,
              row.resolution_transaction_id,
            );
          }
          if (!confirmedRowRefTxId.has(canonicalRowRef)) {
            confirmedRowRefTxId.set(
              canonicalRowRef,
              row.resolution_transaction_id,
            );
          }
        } else if (row.resolution_state === "dismissed") {
          dismissedRowRefs.add(canonicalRowRef);
        }
      }
    }
    for (const list of confirmedFingerprintCandidates.values()) {
      list.sort((a, b) => {
        if (a.bookedOn !== b.bookedOn) return a.bookedOn < b.bookedOn ? -1 : 1;
        if (a.createdAt !== b.createdAt) {
          return a.createdAt < b.createdAt ? -1 : 1;
        }
        return a.transactionId < b.transactionId
          ? -1
          : a.transactionId > b.transactionId
            ? 1
            : 0;
      });
    }
  }

  // C2: When paginating within an active sync pass (`activePassPrefix !== null`),
  // load prior confirmed booking_confirmations recorded during THIS SAME active
  // traversal (named OR anonymous) on candidate window transactions so checkpoint
  // pause/resume on page 2 NEVER lets an identical anonymous purchase vanish via
  // Pass 2/3 FINGERPRINT_MATCH — while NEVER excluding historical confirmations
  // from older completed sync passes (different passId or NULL).
  if (
    normalizedPageRef !== null &&
    activePassPrefix !== null &&
    orderedExistingIds.length > 0
  ) {
    const pageConfRes = await client.query(
      `SELECT
         bc.transaction_id,
         bc.source_ref,
         bc.row_ref,
         bc.page_ref,
         (bc.bank_row_payload->>'sourceId') AS payload_source_id,
         t.source_id AS direct_tx_source_id
       FROM public.booking_confirmations AS bc
       JOIN public.transactions AS t
         ON t.workspace_id = bc.workspace_id
        AND t.scope_id = bc.scope_id
        AND t.id = bc.transaction_id
       WHERE bc.workspace_id = $1::uuid
         AND bc.scope_id = $2::uuid
         AND bc.account_id = $3::uuid
         AND bc.source = $4::text
         AND bc.state = 'confirmed'
         AND bc.transaction_id = ANY($5::uuid[])
         AND t.status = 'posted'
         AND bc.page_ref IS NOT NULL
         AND lower(left(bc.page_ref, length($6::text))) = $6::text`,
      [
        accRow.workspace_id,
        accRow.scope_id,
        accRow.id,
        source,
        orderedExistingIds,
        activePassPrefix,
      ],
    );
    for (const row of pageConfRes.rows as Array<{
      transaction_id: string;
      source_ref: string;
      row_ref: string | null;
      page_ref: string | null;
      payload_source_id: string | null;
      direct_tx_source_id: string | null;
    }>) {
      const { belongsToDifferentPage, matchesCurrentPage } =
        classifyConfirmedPageOwnership(row);
      if (matchesCurrentPage) {
        currentPageConfirmedTxIds.add(row.transaction_id);
      } else if (belongsToDifferentPage) {
        otherPageConfirmedTxIds.add(row.transaction_id);
      }
    }
  }

  const working: Array<WorkingDecision | null> = new Array(
    normalizedRows.length,
  ).fill(null);
  const consumedExistingIds = new Set<Id>(options.excludeConsumedTxIds ?? []);
  for (const txId of otherPageConfirmedTxIds) {
    if (!currentPageConfirmedTxIds.has(txId)) {
      consumedExistingIds.add(txId);
    }
  }
  const seenBatchSourceIds = new Map<string, NormalizedIncomingRow>();
  let inboxReviews: InboxReviewRecord[] = [];
  const sameScopeBookingsNeedingReview = new Set<Id>();

  // PRE-PASS: Apply explicit "skip" resolutions BEFORE Pass 1-3 so skipped rows
  // never consume DB candidates or shadow later rows sharing a sourceId.
  for (const [rowIndex, action] of resolutionsMap.entries()) {
    if (action !== "skip") continue;
    const item = normalizedRows[rowIndex]!;
    working[rowIndex] = {
      rowIndex,
      fingerprint: item.fingerprint,
      sourceId: item.sourceId,
      decision: "skip",
      transactionId: null,
      reason: "USER_SKIP",
      conflictCandidateIds: [],
      backfillSourceId: null,
      bankMatchBookingId: null,
      batchDuplicateOfRowIndex: null,
    };
  }

  // PASS 1: Exact source_id matching scoped to (workspace_id, scope_id, account_id)
  for (const item of normalizedRows) {
    if (working[item.rowIndex] !== null) {
      continue;
    }

    if (item.sourceId === null) {
      const confirmedTxId =
        confirmedSourceRefTxId.get(item.sourceRef) ??
        confirmedRowRefTxId.get(item.rowRef);
      if (
        confirmedTxId !== undefined &&
        !consumedExistingIds.has(confirmedTxId)
      ) {
        consumedExistingIds.add(confirmedTxId);
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: null,
          decision: "duplicate",
          transactionId: confirmedTxId,
          reason: "SOURCE_ID_MATCH",
          conflictCandidateIds: [],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
      } else if (dismissedRowRefs.has(item.rowRef)) {
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: null,
          decision: "skip",
          transactionId: null,
          reason: "PRIOR_REVIEW_DISMISSED",
          conflictCandidateIds: [],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
      } else if (unresolvedReviewRowRefs.has(item.rowRef)) {
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: null,
          decision: "conflict",
          transactionId: null,
          reason: "PRIOR_REVIEW_REQUIRED",
          conflictCandidateIds: [],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
        inboxReviews.push({
          rowIndex: item.rowIndex,
          sourceRef: item.sourceRef,
          rowRef: item.rowRef,
          bankRow: item.row,
          fingerprint: item.fingerprint,
          candidateBookingIds: [],
          reasons: ["AMBIGUOUS_MULTIPLICITY"],
          alreadyPersisted: true,
        });
      }
      continue;
    }

    const existing = existingBySourceId.get(item.sourceId);
    const priorInBatch = seenBatchSourceIds.get(item.sourceId);

    if (priorInBatch !== undefined) {
      const samePayloadAsPrior =
        priorInBatch.fingerprint === item.fingerprint &&
        evaluateDateWindow(item, priorInBatch, RECONCILE_DATE_WINDOW_DAYS) !==
          null;
      const priorDecision = working[priorInBatch.rowIndex];

      if (!samePayloadAsPrior) {
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: item.sourceId,
          decision: "conflict",
          transactionId: existing ? existing.id : null,
          reason: "BATCH_SOURCE_ID_CONFLICT",
          conflictCandidateIds: existing ? [existing.id] : [],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
      } else if (priorDecision?.decision === "conflict") {
        // Propagate DB/batch conflict rather than misclassifying a repeated conflicting row as duplicate
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: item.sourceId,
          decision: "conflict",
          transactionId: priorDecision.transactionId,
          reason: priorDecision.reason,
          conflictCandidateIds: [...priorDecision.conflictCandidateIds],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
      } else {
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: item.sourceId,
          decision: "duplicate",
          transactionId: priorDecision?.transactionId ?? null,
          reason: "BATCH_SOURCE_ID_DUPLICATE",
          conflictCandidateIds: [],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: priorInBatch.rowIndex,
        };
      }
      continue;
    }

    seenBatchSourceIds.set(item.sourceId, item);

    if (existing !== undefined) {
      consumedExistingIds.add(existing.id);
      if (existing.status === "voided") {
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: item.sourceId,
          decision: "conflict",
          transactionId: existing.id,
          reason: "VOIDED_SOURCE_ID_CONFLICT",
          conflictCandidateIds: [existing.id],
          backfillSourceId: null,
          bankMatchBookingId: null,
          batchDuplicateOfRowIndex: null,
        };
      } else {
        const windowScore = evaluateDateWindow(
          item,
          existing,
          RECONCILE_DATE_WINDOW_DAYS,
        );
        const matchesPayload =
          (existing.fingerprint === item.fingerprint ||
            existing.storedFingerprint === item.fingerprint) &&
          windowScore !== null;
        working[item.rowIndex] = matchesPayload
          ? {
              rowIndex: item.rowIndex,
              fingerprint: item.fingerprint,
              sourceId: item.sourceId,
              decision: "duplicate",
              transactionId: existing.id,
              reason: "SOURCE_ID_MATCH",
              conflictCandidateIds: [],
              backfillSourceId: null,
              bankMatchBookingId: null,
              batchDuplicateOfRowIndex: null,
            }
          : {
              rowIndex: item.rowIndex,
              fingerprint: item.fingerprint,
              sourceId: item.sourceId,
              decision: "conflict",
              transactionId: existing.id,
              reason: "SOURCE_ID_PAYLOAD_CONFLICT",
              conflictCandidateIds: [existing.id],
              backfillSourceId: null,
              bankMatchBookingId: null,
              batchDuplicateOfRowIndex: null,
            };
      }
      continue;
    }

    // Check prior confirmed or resolved booking_confirmations for this exact source_id
    const confirmedTxId =
      confirmedSourceRefTxId.get(item.sourceRef) ??
      confirmedRowRefTxId.get(item.rowRef);
    if (confirmedTxId !== undefined) {
      consumedExistingIds.add(confirmedTxId);
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "duplicate",
        transactionId: confirmedTxId,
        reason: "SOURCE_ID_MATCH",
        conflictCandidateIds: [],
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
      continue;
    }

    if (dismissedRowRefs.has(item.rowRef)) {
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "skip",
        transactionId: null,
        reason: "PRIOR_REVIEW_DISMISSED",
        conflictCandidateIds: [],
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
      continue;
    }

    if (unresolvedReviewRowRefs.has(item.rowRef)) {
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "conflict",
        transactionId: null,
        reason: "PRIOR_REVIEW_REQUIRED",
        conflictCandidateIds: [],
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
      inboxReviews.push({
        rowIndex: item.rowIndex,
        sourceRef: item.sourceRef,
        rowRef: item.rowRef,
        bankRow: item.row,
        fingerprint: item.fingerprint,
        candidateBookingIds: [],
        reasons: ["AMBIGUOUS_MULTIPLICITY"],
        alreadyPersisted: true,
      });
    }
  }

  // PASS 1.5: Bidirectional Inbox reconciliation BEFORE M1 multiset matching/posting
  interface InboxBookingCandidateDbRow {
    readonly booking_id: string;
    readonly scope_id: string;
    readonly visibility: Visibility;
    readonly transaction_id: string;
    readonly event_id: string | null;
    readonly reconciliation_state: "awaiting_bank" | "review_required";
    readonly booking_revision: string;
    readonly account_id: string;
    readonly booked_on: string;
    readonly occurred_on: string | null;
    readonly amount_minor: string;
    readonly currency: string;
    readonly payee: string;
    readonly title: string;
    readonly source_id: string | null;
    readonly fingerprint: string | null;
    readonly tx_revision: string;
  }

  const inboxWindowStart = shiftIsoDay(minBooked, -INBOX_PROPOSAL_WINDOW_DAYS);
  const inboxWindowEnd = shiftIsoDay(maxBooked, INBOX_PROPOSAL_WINDOW_DAYS);
  const inboxBookingsRes = await client.query(
    `SELECT
       ib.id AS booking_id,
       ib.scope_id,
       ib.visibility,
       ib.transaction_id,
       ib.event_id,
       ib.reconciliation_state,
       ib.revision::text AS booking_revision,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       t.title,
       t.source_id,
       t.fingerprint,
       t.revision::text AS tx_revision
     FROM public.inbox_bookings AS ib
     JOIN public.transactions AS t
       ON t.workspace_id = ib.workspace_id
      AND t.scope_id = ib.scope_id
      AND t.id = ib.transaction_id
     WHERE ib.workspace_id = $1::uuid
       AND ib.reconciliation_state IN ('awaiting_bank', 'review_required')
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND (
         (ib.scope_id = $2::uuid AND t.account_id = $3::uuid)
         OR (ib.scope_id <> $2::uuid)
       )
       AND t.booked_on >= $4::date
       AND t.booked_on <= $5::date
     ORDER BY t.booked_on ASC, ib.created_at ASC, ib.id ASC`,
    [
      accRow.workspace_id,
      accRow.scope_id,
      accRow.id,
      inboxWindowStart,
      inboxWindowEnd,
    ],
  );
  const inboxBookingRows =
    inboxBookingsRes.rows as unknown as InboxBookingCandidateDbRow[];
  const inboxBookingById = new Map<Id, InboxBookingCandidateDbRow>();
  const inboxBookingTxIdSet = new Set<Id>();

  for (const row of inboxBookingRows) {
    inboxBookingById.set(row.booking_id, row);
    if (row.scope_id === accRow.scope_id) {
      inboxBookingTxIdSet.add(row.transaction_id);
    }
  }

  // PASS 1 (continued): Confirmed raw-fingerprint replays for null-sourceId rows.
  // recordBookingConfirmations persists null-sourceId confirmed duplicates under raw
  // 64-hex source_ref (with row_ref = null). Match them BEFORE Pass 1.5 so replaying
  // an already-confirmed null-sourceId bank row recognizes the existing confirmed tx
  // and NEVER steals a newer awaiting_bank inbox booking — while strictly enforcing
  // multiplicity via consumedExistingIds so 1 confirmed tx consumes at most 1 row.
  if (confirmedFingerprintCandidates.size > 0) {
    const pickConfirmedFpCandidate = (
      item: NormalizedIncomingRow,
      predicate: (
        cand: ConfirmedFingerprintCandidate,
        score: { readonly anchorDiff: number; readonly bookedDiff: number },
      ) => boolean,
    ): ConfirmedFingerprintCandidate | null => {
      const list = confirmedFingerprintCandidates.get(item.fingerprint);
      if (!list || list.length === 0) return null;
      const scored: Array<{
        readonly cand: ConfirmedFingerprintCandidate;
        readonly anchorDiff: number;
        readonly bookedDiff: number;
      }> = [];
      let bestBooked = Number.POSITIVE_INFINITY;
      let bestAnchor = Number.POSITIVE_INFINITY;
      for (const cand of list) {
        if (consumedExistingIds.has(cand.transactionId)) continue;
        const score = evaluateDateWindow(item, cand, RECONCILE_DATE_WINDOW_DAYS);
        if (score === null || !predicate(cand, score)) continue;
        scored.push({
          cand,
          anchorDiff: score.anchorDiff,
          bookedDiff: score.bookedDiff,
        });
        if (
          score.bookedDiff < bestBooked ||
          (score.bookedDiff === bestBooked && score.anchorDiff < bestAnchor)
        ) {
          bestBooked = score.bookedDiff;
          bestAnchor = score.anchorDiff;
        }
      }
      if (scored.length === 0) return null;
      const bestTied = scored.filter(
        (s) => s.bookedDiff === bestBooked && s.anchorDiff === bestAnchor,
      );
      const distinctDates = new Set(
        bestTied.map((s) => `${s.cand.bookedOn}|${s.cand.occurredOn ?? ""}`),
      );
      // Never resolve equidistant cross-date ties silently as FINGERPRINT_MATCH;
      // defer to Pass 3 so AMBIGUOUS_DATE_MATCH reports all tied candidates.
      if (distinctDates.size > 1) return null;
      return bestTied[0]!.cand;
    };

    const markConfirmedFpMatch = (
      item: NormalizedIncomingRow,
      cand: ConfirmedFingerprintCandidate,
    ): void => {
      consumedExistingIds.add(cand.transactionId);
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: null,
        decision: "duplicate",
        transactionId: cand.transactionId,
        reason: "FINGERPRINT_MATCH",
        conflictCandidateIds: [],
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
    };

    // 1a: Exact booked_on AND anchor match (bookedDiff === 0 && anchorDiff === 0)
    for (const item of normalizedRows) {
      if (working[item.rowIndex] !== null || item.sourceId !== null) continue;
      const chosen = pickConfirmedFpCandidate(
        item,
        (_cand, score) => score.bookedDiff === 0 && score.anchorDiff === 0,
      );
      if (chosen !== null) {
        markConfirmedFpMatch(item, chosen);
      }
    }

    // 1b: Exact booked_on match within ±RECONCILE_DATE_WINDOW_DAYS anchor tolerance
    for (const item of normalizedRows) {
      if (working[item.rowIndex] !== null || item.sourceId !== null) continue;
      const chosen = pickConfirmedFpCandidate(
        item,
        (_cand, score) => score.bookedDiff === 0,
      );
      if (chosen !== null) {
        markConfirmedFpMatch(item, chosen);
      }
    }

    // 1c: ±RECONCILE_DATE_WINDOW_DAYS fallback when no unconsumed same-account
    // awaiting_bank booking shares this exact booked_on day & amount/currency
    for (const item of normalizedRows) {
      if (working[item.rowIndex] !== null || item.sourceId !== null) continue;
      const hasSameDayAwaitingBooking = inboxBookingRows.some(
        (bk) =>
          bk.scope_id === accRow.scope_id &&
          bk.account_id === accRow.id &&
          bk.reconciliation_state === "awaiting_bank" &&
          !consumedExistingIds.has(bk.transaction_id) &&
          String(bk.booked_on).slice(0, 10) === item.bookedOn &&
          normalizeCurrency(bk.currency) === item.currency &&
          BigInt(bk.amount_minor) === item.amountMinor,
      );
      if (hasSameDayAwaitingBooking) continue;
      const chosen = pickConfirmedFpCandidate(item, () => true);
      if (chosen !== null) {
        markConfirmedFpMatch(item, chosen);
      }
    }
  }

  const unresolvedAfterPass1 = normalizedRows.filter(
    (item) => working[item.rowIndex] === null,
  );
  if (inboxBookingRows.length > 0 && unresolvedAfterPass1.length > 0) {
    const eventCandidates: InboxCandidate[] = [];
    for (const row of inboxBookingRows) {
      if (
        row.scope_id === accRow.scope_id &&
        consumedExistingIds.has(row.transaction_id)
      ) {
        continue;
      }
      eventCandidates.push({
        id: row.booking_id,
        accountId: row.account_id,
        scopeId: row.scope_id,
        reference: row.source_id,
        uncertain: row.reconciliation_state === "review_required",
        row: {
          booked: assertIsoDay(String(row.booked_on).slice(0, 10)),
          occurred: row.occurred_on
            ? assertIsoDay(String(row.occurred_on).slice(0, 10))
            : null,
          amount: {
            minor: assertPgBigInt(
              BigInt(row.amount_minor),
              "transactions.amount_minor",
            ),
            currency: normalizeCurrency(row.currency),
          },
          payee: row.payee,
          title: row.title,
          sourceId: row.source_id,
        },
      });
    }

    const bankCandidates: InboxCandidate[] = unresolvedAfterPass1.map(
      (item) => ({
        id: String(item.rowIndex),
        accountId: accRow.id,
        scopeId: accRow.scope_id,
        reference: item.sourceId,
        uncertain: false,
        row: item.row,
      }),
    );

    if (eventCandidates.length > 0) {
      const inboxMatchRes = matchInboxDetailed(eventCandidates, bankCandidates);
      const reservedBookingIds = new Set<Id>();
      const reservedTxIds = new Set<Id>();

      for (const item of unresolvedAfterPass1) {
        const bankKey = String(item.rowIndex);
        const outcome = inboxMatchRes.bankMatches.get(bankKey);
        if (outcome === undefined) {
          continue;
        }

        if (outcome === "review_required") {
          const detail = inboxMatchRes.bankReviews.get(bankKey);
          const sameScopeCandidateBookingIds: Id[] = [];
          const sameScopeCandidateTxIds: Id[] = [];
          for (const candBookingId of detail?.candidateIds ?? []) {
            const bk = inboxBookingById.get(candBookingId);
            if (bk && bk.scope_id === accRow.scope_id) {
              sameScopeCandidateBookingIds.push(bk.booking_id);
              sameScopeCandidateTxIds.push(bk.transaction_id);
              sameScopeBookingsNeedingReview.add(bk.booking_id);
            }
          }
          working[item.rowIndex] = {
            rowIndex: item.rowIndex,
            fingerprint: item.fingerprint,
            sourceId: item.sourceId,
            decision: "conflict",
            transactionId: null,
            reason: "INBOX_REVIEW_REQUIRED",
            conflictCandidateIds: sameScopeCandidateTxIds,
            backfillSourceId: null,
            bankMatchBookingId: null,
            batchDuplicateOfRowIndex: null,
          };
          inboxReviews.push({
            rowIndex: item.rowIndex,
            sourceRef: item.sourceRef,
            rowRef: item.rowRef,
            bankRow: item.row,
            fingerprint: item.fingerprint,
            candidateBookingIds: sameScopeCandidateBookingIds,
            reasons: detail?.reasons ?? ["AMBIGUOUS_MULTIPLICITY"],
          });
          continue;
        }

        const matchedBooking = inboxBookingById.get(outcome);
        if (
          !matchedBooking ||
          matchedBooking.scope_id !== accRow.scope_id ||
          matchedBooking.reconciliation_state !== "awaiting_bank" ||
          reservedBookingIds.has(matchedBooking.booking_id) ||
          reservedTxIds.has(matchedBooking.transaction_id) ||
          consumedExistingIds.has(matchedBooking.transaction_id)
        ) {
          if (matchedBooking && matchedBooking.scope_id === accRow.scope_id) {
            sameScopeBookingsNeedingReview.add(matchedBooking.booking_id);
          }
          working[item.rowIndex] = {
            rowIndex: item.rowIndex,
            fingerprint: item.fingerprint,
            sourceId: item.sourceId,
            decision: "conflict",
            transactionId: null,
            reason: "INBOX_REVIEW_REQUIRED",
            conflictCandidateIds:
              matchedBooking && matchedBooking.scope_id === accRow.scope_id
                ? [matchedBooking.transaction_id]
                : [],
            backfillSourceId: null,
            bankMatchBookingId: null,
            batchDuplicateOfRowIndex: null,
          };
          inboxReviews.push({
            rowIndex: item.rowIndex,
            sourceRef: item.sourceRef,
            rowRef: item.rowRef,
            bankRow: item.row,
            fingerprint: item.fingerprint,
            candidateBookingIds:
              matchedBooking && matchedBooking.scope_id === accRow.scope_id
                ? [matchedBooking.booking_id]
                : [],
            reasons: ["AMBIGUOUS_MULTIPLICITY"],
          });
          continue;
        }

        reservedBookingIds.add(matchedBooking.booking_id);
        reservedTxIds.add(matchedBooking.transaction_id);
        consumedExistingIds.add(matchedBooking.transaction_id);
        working[item.rowIndex] = {
          rowIndex: item.rowIndex,
          fingerprint: item.fingerprint,
          sourceId: item.sourceId,
          decision: "duplicate",
          transactionId: matchedBooking.transaction_id,
          reason: "INBOX_BANK_MATCH",
          conflictCandidateIds: [],
          backfillSourceId: null,
          bankMatchBookingId: matchedBooking.booking_id,
          batchDuplicateOfRowIndex: null,
        };
      }
    }
  }

  const getEligibleCandidates = (
    item: NormalizedIncomingRow,
  ): Array<{
    readonly existing: NormalizedExistingTx;
    readonly anchorDiff: number;
    readonly bookedDiff: number;
  }> => {
    const bucket = postedByFingerprint.get(item.fingerprint);
    if (!bucket || bucket.length === 0) {
      return [];
    }
    const candidates: Array<{
      readonly existing: NormalizedExistingTx;
      readonly anchorDiff: number;
      readonly bookedDiff: number;
    }> = [];
    for (const existing of bucket) {
      if (consumedExistingIds.has(existing.id)) continue;
      // Unreconciled inbox_bookings MUST be matched or flagged via Pass 1.5 matchInbox, never M1 fallback
      if (inboxBookingTxIdSet.has(existing.id)) continue;
      // When both sides carry distinct non-null sourceIds, they are distinct bank transactions
      if (item.sourceId !== null && existing.sourceId !== null) continue;
      const score = evaluateDateWindow(
        item,
        existing,
        RECONCILE_DATE_WINDOW_DAYS,
      );
      if (score !== null) {
        candidates.push({
          existing,
          anchorDiff: score.anchorDiff,
          bookedDiff: score.bookedDiff,
        });
      }
    }
    return candidates;
  };

  // PASS 2: Exact-date SHA-256 multiset matching (anchorDiff === 0 && bookedDiff === 0)
  for (const item of normalizedRows) {
    if (working[item.rowIndex] !== null) continue;
    const exactCandidates = getEligibleCandidates(item).filter(
      (c) => c.anchorDiff === 0 && c.bookedDiff === 0,
    );
    if (exactCandidates.length > 0) {
      const chosen = exactCandidates[0]!.existing;
      consumedExistingIds.add(chosen.id);
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "duplicate",
        transactionId: chosen.id,
        reason: "FINGERPRINT_MATCH",
        conflictCandidateIds: [],
        backfillSourceId:
          item.sourceId !== null && chosen.sourceId === null
            ? item.sourceId
            : null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
    }
  }

  // PASS 3: Windowed ±3-day SHA-256 multiset matching, prioritizing closest date matches first
  const remainingWithScore = normalizedRows
    .filter((item) => working[item.rowIndex] === null)
    .map((item) => {
      const candidates = getEligibleCandidates(item);
      let minAnchor = Number.POSITIVE_INFINITY;
      let minBooked = Number.POSITIVE_INFINITY;
      for (const c of candidates) {
        if (
          c.anchorDiff < minAnchor ||
          (c.anchorDiff === minAnchor && c.bookedDiff < minBooked)
        ) {
          minAnchor = c.anchorDiff;
          minBooked = c.bookedDiff;
        }
      }
      return { item, minAnchor, minBooked };
    })
    .sort((a, b) => {
      if (a.minAnchor !== b.minAnchor) return a.minAnchor - b.minAnchor;
      if (a.minBooked !== b.minBooked) return a.minBooked - b.minBooked;
      return a.item.rowIndex - b.item.rowIndex;
    });

  for (const { item } of remainingWithScore) {
    const candidates = getEligibleCandidates(item);
    if (candidates.length === 0) {
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "import",
        transactionId: null,
        reason: null,
        conflictCandidateIds: [],
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
      continue;
    }

    let bestAnchor = Number.POSITIVE_INFINITY;
    let bestBooked = Number.POSITIVE_INFINITY;
    for (const c of candidates) {
      if (
        c.anchorDiff < bestAnchor ||
        (c.anchorDiff === bestAnchor && c.bookedDiff < bestBooked)
      ) {
        bestAnchor = c.anchorDiff;
        bestBooked = c.bookedDiff;
      }
    }

    const bestTied = candidates.filter(
      (c) => c.anchorDiff === bestAnchor && c.bookedDiff === bestBooked,
    );
    const distinctDates = new Set(
      bestTied.map(
        (c) => `${c.existing.bookedOn}|${c.existing.occurredOn ?? ""}`,
      ),
    );

    if (distinctDates.size > 1) {
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "conflict",
        transactionId: bestTied[0]!.existing.id,
        reason: "AMBIGUOUS_DATE_MATCH",
        conflictCandidateIds: bestTied.map((c) => c.existing.id),
        backfillSourceId: null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
    } else {
      const chosen = bestTied[0]!.existing;
      consumedExistingIds.add(chosen.id);
      working[item.rowIndex] = {
        rowIndex: item.rowIndex,
        fingerprint: item.fingerprint,
        sourceId: item.sourceId,
        decision: "duplicate",
        transactionId: chosen.id,
        reason: "FINGERPRINT_MATCH",
        conflictCandidateIds: [],
        backfillSourceId:
          item.sourceId !== null && chosen.sourceId === null
            ? item.sourceId
            : null,
        bankMatchBookingId: null,
        batchDuplicateOfRowIndex: null,
      };
    }
  }

  // Apply explicit "import" resolutions (fail closed on ANY DB-unique or non-skipped in-batch source_id collision)
  for (const [rowIndex, action] of resolutionsMap.entries()) {
    if (action !== "import") continue;
    const entry = working[rowIndex]!;
    if (entry.sourceId !== null) {
      const existsInDb = existingBySourceId.has(entry.sourceId);
      const primaryForSourceId = seenBatchSourceIds.get(entry.sourceId);
      const duplicatedInBatch =
        primaryForSourceId !== undefined &&
        primaryForSourceId.rowIndex !== rowIndex;
      if (existsInDb || duplicatedInBatch) {
        const conflictCode =
          entry.reason ??
          (existsInDb ? "SOURCE_ID_MATCH" : "BATCH_SOURCE_ID_DUPLICATE");
        throw new ConflictError(
          `Row ${rowIndex} has a unique source_id collision (${conflictCode}) and cannot be imported as a duplicate; choose "skip" or edit the existing transaction`,
          {
            code: "UNRESOLVABLE_SOURCE_ID_CONFLICT",
            details: { rowIndex, reason: conflictCode },
          },
        );
      }
    }
    entry.decision = "import";
    entry.reason = "USER_OVERRIDE_IMPORT";
    entry.transactionId = null;
    entry.conflictCandidateIds = [];
    entry.backfillSourceId = null;
    entry.bankMatchBookingId = null;
    entry.batchDuplicateOfRowIndex = null;
    inboxReviews = inboxReviews.filter((r) => r.rowIndex !== rowIndex);
  }

  // Propagate final primary row outcomes to within-batch duplicate sourceId entries
  // AFTER explicit "import" resolutions so overriding a primary FINGERPRINT_MATCH or
  // AMBIGUOUS_DATE_MATCH row keeps identical followers linked to the newly posted tx.
  for (const entry of working) {
    if (!entry || entry.batchDuplicateOfRowIndex === null) continue;
    const primary = working[entry.batchDuplicateOfRowIndex];
    if (!primary) continue;
    if (primary.decision === "conflict") {
      entry.decision = "conflict";
      entry.reason = primary.reason;
      entry.transactionId = primary.transactionId;
      entry.conflictCandidateIds = [...primary.conflictCandidateIds];
      entry.batchDuplicateOfRowIndex = null;
    } else if (primary.decision === "duplicate" && primary.transactionId !== null) {
      entry.transactionId = primary.transactionId;
    }
  }

  const finalWorking = working.map((w) => w!);

  if (mode === "commit" && options.onConflict === "throw") {
    const unresolved = finalWorking.filter((w) => {
      if (w.decision !== "conflict") return false;
      if (
        options.holdInboxReviews === true &&
        (w.reason === "INBOX_REVIEW_REQUIRED" ||
          w.reason === "PRIOR_REVIEW_REQUIRED")
      ) {
        return false;
      }
      return true;
    });
    if (unresolved.length > 0) {
      const hasVoidedConflict = unresolved.some(
        (u) => u.reason === "VOIDED_SOURCE_ID_CONFLICT",
      );
      throw new ConflictError(
        hasVoidedConflict
          ? `Reconciliation paused: ${unresolved.length} conflicting row(s) include voided source_id(s) requiring explicit restore confirmation or skip`
          : `Reconciliation paused: ${unresolved.length} conflicting row(s) require decision`,
        {
          code: hasVoidedConflict
            ? "VOIDED_SOURCE_RESTORE_REQUIRED"
            : "RECONCILE_CONFLICT",
          details: {
            conflicts: unresolved.map((u) => ({
              rowIndex: u.rowIndex,
              reason: u.reason,
              transactionId: u.transactionId,
              conflictCandidateIds: u.conflictCandidateIds,
            })),
          },
        },
      );
    }
  }

  const postedIds: Id[] = [];
  const createdEntries: Array<{
    readonly rowIndex: number;
    readonly transactionId: Id;
  }> = [];
  const backfilledEntries: Array<{
    readonly rowIndex: number;
    readonly transactionId: Id;
    readonly beforeSource: string | null;
    readonly beforeFingerprint: string | null;
    readonly afterRevision: bigint;
  }> = [];
  const bankMatchedEntries: Array<{
    readonly rowIndex: number;
    readonly bookingId: Id;
    readonly transactionId: Id;
    readonly beforeSource: string | null;
    readonly beforeFingerprint: string | null;
    readonly afterRevision: bigint;
  }> = [];
  const inboxMatches: InboxBankMatchRecord[] = [];

  const effectiveLockGuard: TxLockOrderGuard | null =
    mode === "commit"
      ? (options.txLockGuard ?? createTxLockOrderGuard())
      : null;

  if (mode === "commit") {
    const lockGuard = effectiveLockGuard!;
    const compareUuidAsc = (a: string, b: string): number => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    };

    // Backfill source_id & fingerprint onto previously source_id-less matched rows (e.g. CSV -> PSD2)
    // Sorted by transactionId ASC (case-insensitive UUID order) for deterministic row-lock ordering
    const backfillEntries = finalWorking
      .filter(
        (entry) =>
          entry.decision === "duplicate" &&
          entry.transactionId !== null &&
          entry.backfillSourceId !== null,
      )
      .sort((a, b) => compareUuidAsc(a.transactionId!, b.transactionId!));

    const bankMatchEntries = finalWorking
      .filter(
        (entry) =>
          entry.decision === "duplicate" &&
          entry.reason === "INBOX_BANK_MATCH" &&
          entry.transactionId !== null &&
          entry.bankMatchBookingId !== null,
      )
      .sort((a, b) => compareUuidAsc(a.transactionId!, b.transactionId!));

    // Separate REQUIRED commit targets (duplicates, backfills, bank_matches, import_rows refs,
    // extraTransferSeedIds) from advisory cross-account transfer candidates so:
    // - Any unheld REQUIRED target with id < lockGuard.maxLockedId aborts immediately
    //   with 409 IMPORT_COMMIT_RETRY_REQUIRED BEFORE issuing any lock query.
    // - Any unheld advisory transfer candidate with id < lockGuard.maxLockedId is
    //   safely skipped without inverting global UUID ASC lock order.
    const requiredTxIdSet = new Set<Id>();
    for (const entry of finalWorking) {
      if (entry.transactionId === null) continue;
      if (entry.decision === "duplicate") {
        requiredTxIdSet.add(entry.transactionId);
      } else if (
        batchId !== null &&
        existingNormById.get(entry.transactionId)?.status !== "voided"
      ) {
        requiredTxIdSet.add(entry.transactionId);
      }
    }
    for (const seedId of extraTransferSeedIds) {
      requiredTxIdSet.add(seedId);
    }

    const needsTxUpdateLock =
      backfillEntries.length > 0 || bankMatchEntries.length > 0;
    const requiredLockMode: TxLockMode = needsTxUpdateLock ? "update" : "share";
    const sortedRequiredTxIds = [...requiredTxIdSet].sort(compareUuidAsc);
    for (const reqTxId of sortedRequiredTxIds) {
      if (wouldInvertTxLockOrder(lockGuard, reqTxId, requiredLockMode)) {
        throw new ConflictError(
          "Concurrent transaction changed commit lock order; retry import commit",
          {
            code: "IMPORT_COMMIT_RETRY_REQUIRED",
            details: { transactionId: reqTxId },
          },
        );
      }
    }

    const preLockTxIdSet = new Set<Id>(sortedRequiredTxIds);

    if (options.detectTransfers !== false) {
      let transferMinDay: Day | null = null;
      let transferMaxDay: Day | null = null;
      for (const entry of finalWorking) {
        if (entry.decision !== "import") continue;
        const d = normalizedRows[entry.rowIndex]!.bookedOn;
        if (transferMinDay === null || d < transferMinDay) transferMinDay = d;
        if (transferMaxDay === null || d > transferMaxDay) transferMaxDay = d;
      }
      if (extraTransferSeedIds.length > 0) {
        const extraRangeRes = await client.query(
          `SELECT MIN(booked_on)::text AS min_day, MAX(booked_on)::text AS max_day
           FROM public.transactions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
             AND status = 'posted'
             AND posting_kind = 'ordinary'`,
          [accRow.workspace_id, accRow.scope_id, extraTransferSeedIds],
        );
        const minRaw = extraRangeRes.rows[0]?.min_day;
        const maxRaw = extraRangeRes.rows[0]?.max_day;
        if (typeof minRaw === "string") {
          const d = assertIsoDay(minRaw.slice(0, 10));
          if (transferMinDay === null || d < transferMinDay) transferMinDay = d;
        }
        if (typeof maxRaw === "string") {
          const d = assertIsoDay(maxRaw.slice(0, 10));
          if (transferMaxDay === null || d > transferMaxDay) transferMaxDay = d;
        }
      }
      if (transferMinDay !== null && transferMaxDay !== null) {
        const tfStart = shiftIsoDay(transferMinDay, -(TRANSFER_DATE_WINDOW_DAYS * 2));
        const tfEnd = shiftIsoDay(transferMaxDay, TRANSFER_DATE_WINDOW_DAYS * 2);
        const tfCandRes = await client.query(
          `SELECT t.id
           FROM public.transactions AS t
           JOIN public.accounts AS a
             ON a.workspace_id = t.workspace_id
            AND a.scope_id = t.scope_id
            AND a.id = t.account_id
            AND a.archived_at IS NULL
           WHERE t.workspace_id = $1::uuid
             AND t.scope_id = $2::uuid
             AND t.status = 'posted'
             AND t.posting_kind = 'ordinary'
             AND t.amount_minor <> 0
             AND t.booked_on >= $3::date
             AND t.booked_on <= $4::date
             AND NOT EXISTS (
               SELECT 1
               FROM public.transfer_pairs AS tp
               WHERE tp.workspace_id = t.workspace_id
                 AND tp.scope_id = t.scope_id
                 AND tp.status = 'confirmed'
                 AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
             )`,
          [accRow.workspace_id, accRow.scope_id, tfStart, tfEnd],
        );
        for (const r of tfCandRes.rows as Array<{ id: string }>) {
          if (!wouldInvertTxLockOrder(lockGuard, r.id, requiredLockMode)) {
            preLockTxIdSet.add(r.id);
          }
        }
      }
    }

    const sortedPreLockTxIds = [...preLockTxIdSet].sort(compareUuidAsc);
    const unheldLockTxIds = sortedPreLockTxIds.filter(
      (id) => !hasTxLockMode(lockGuard, id, requiredLockMode),
    );

    interface LockedBackfillTxRow {
      readonly id: string;
      readonly account_id: string;
      readonly booked_on: string;
      readonly occurred_on: string | null;
      readonly amount_minor: string;
      readonly currency: string;
      readonly base_amount_minor: string | null;
      readonly base_currency: string | null;
      readonly fx_snapshot_id: string | null;
      readonly payee: string;
      readonly title: string;
      readonly source_id: string | null;
      readonly fingerprint: string | null;
      readonly status: string;
      readonly posting_kind: string;
      readonly revision: string;
    }

    if (bankMatchEntries.length > 0 && options.onBeforeLockBankMatches) {
      await options.onBeforeLockBankMatches();
    }

    const lockedTxById = new Map<Id, LockedBackfillTxRow>();
    if (needsTxUpdateLock) {
      if (unheldLockTxIds.length > 0) {
        const lockedRes = await client.query(
          `SELECT
             id,
             account_id,
             booked_on::text AS booked_on,
             occurred_on::text AS occurred_on,
             amount_minor::text AS amount_minor,
             currency,
             base_amount_minor::text AS base_amount_minor,
             base_currency,
             fx_snapshot_id,
             payee,
             title,
             source_id,
             fingerprint,
             status,
             posting_kind,
             revision::text AS revision
           FROM public.transactions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
          [accRow.workspace_id, accRow.scope_id, unheldLockTxIds],
        );
        const lockedRows = lockedRes.rows as unknown as LockedBackfillTxRow[];
        for (const row of lockedRows) {
          lockedTxById.set(row.id, row);
        }
        recordLockedTransactionIds(lockGuard, unheldLockTxIds, "update");
      }

      // Re-read any backfill / bank_match targets already locked FOR UPDATE by an earlier pass
      // without touching the lock manager again (preserving C3 revalidation!).
      const alreadyHeldUpdateIds = [
        ...new Set([
          ...backfillEntries.map((e) => e.transactionId!),
          ...bankMatchEntries.map((e) => e.transactionId!),
        ].filter((id) => !lockedTxById.has(id))),
      ].sort(compareUuidAsc);
      if (alreadyHeldUpdateIds.length > 0) {
        const heldRes = await client.query(
          `SELECT
             id,
             account_id,
             booked_on::text AS booked_on,
             occurred_on::text AS occurred_on,
             amount_minor::text AS amount_minor,
             currency,
             base_amount_minor::text AS base_amount_minor,
             base_currency,
             fx_snapshot_id,
             payee,
             title,
             source_id,
             fingerprint,
             status,
             posting_kind,
             revision::text AS revision
           FROM public.transactions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
           ORDER BY id ASC`,
          [accRow.workspace_id, accRow.scope_id, alreadyHeldUpdateIds],
        );
        for (const row of heldRes.rows as unknown as LockedBackfillTxRow[]) {
          lockedTxById.set(row.id, row);
        }
      }
    } else if (unheldLockTxIds.length > 0) {
      await client.query(
        `SELECT id
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
         ORDER BY id ASC
         FOR SHARE`,
        [accRow.workspace_id, accRow.scope_id, unheldLockTxIds],
      );
      recordLockedTransactionIds(lockGuard, unheldLockTxIds, "share");
    }

    for (const entry of backfillEntries) {
      const targetId = entry.transactionId!;
      const preExisting = existingNormById.get(targetId);
      const normRow = normalizedRows[entry.rowIndex]!;
      const lockedRow = lockedTxById.get(targetId);

      if (!lockedRow || !preExisting) {
        throw new ConflictError(
          "Backfill candidate transaction was modified or removed concurrently; retry reconciliation",
          {
            code: "BACKFILL_TARGET_MODIFIED",
            details: { rowIndex: entry.rowIndex, transactionId: targetId },
          },
        );
      }

      const lockedBookedOn = assertIsoDay(String(lockedRow.booked_on).slice(0, 10));
      const lockedOccurredOn = lockedRow.occurred_on
        ? assertIsoDay(String(lockedRow.occurred_on).slice(0, 10))
        : null;
      const lockedAmountMinor = assertPgBigInt(
        BigInt(lockedRow.amount_minor),
        "transactions.amount_minor",
      );
      const lockedCurrency = normalizeCurrency(lockedRow.currency);
      const lockedRevision = assertPgBigInt(
        BigInt(lockedRow.revision),
        "transactions.revision",
      );
      const lockedComputedFp = await computeTransactionFingerprint({
        accountId: accRow.id,
        currency: lockedCurrency,
        amountMinor: lockedAmountMinor,
        payee: lockedRow.payee,
        title: lockedRow.title,
      });

      const windowStillValid =
        evaluateDateWindow(
          normRow,
          { bookedOn: lockedBookedOn, occurredOn: lockedOccurredOn },
          RECONCILE_DATE_WINDOW_DAYS,
        ) !== null;

      if (
        lockedRow.account_id !== accRow.id ||
        lockedRow.status !== "posted" ||
        lockedRow.posting_kind !== "ordinary" ||
        lockedRow.source_id !== null ||
        lockedBookedOn !== preExisting.bookedOn ||
        lockedOccurredOn !== preExisting.occurredOn ||
        lockedAmountMinor !== normRow.amountMinor ||
        lockedCurrency !== normRow.currency ||
        lockedRevision !== preExisting.revision ||
        lockedRow.fingerprint !== preExisting.storedFingerprint ||
        (lockedComputedFp !== normRow.fingerprint &&
          lockedRow.fingerprint !== normRow.fingerprint) ||
        !windowStillValid
      ) {
        throw new ConflictError(
          "Backfill candidate transaction was modified concurrently; retry reconciliation",
          {
            code: "BACKFILL_TARGET_MODIFIED",
            details: { rowIndex: entry.rowIndex, transactionId: targetId },
          },
        );
      }

      try {
        const updRes = await client.query(
          `UPDATE public.transactions
           SET source_id = $4::text,
               fingerprint = COALESCE(fingerprint, $5::text),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
             AND status = 'posted'
             AND posting_kind = 'ordinary'
             AND source_id IS NULL
             AND revision = $6::bigint
           RETURNING id, revision::text AS revision`,
          [
            accRow.workspace_id,
            accRow.scope_id,
            targetId,
            entry.backfillSourceId,
            entry.fingerprint,
            lockedRevision.toString(10),
          ],
        );
        const updatedRow = updRes.rows[0] as
          | { id: string; revision: string }
          | undefined;
        if (!updatedRow) {
          throw new ConflictError(
            "Backfill candidate transaction was modified concurrently; retry reconciliation",
            {
              code: "BACKFILL_TARGET_MODIFIED",
              details: { rowIndex: entry.rowIndex, transactionId: targetId },
            },
          );
        }
        backfilledEntries.push({
          rowIndex: entry.rowIndex,
          transactionId: updatedRow.id,
          beforeSource: preExisting.sourceId,
          beforeFingerprint: preExisting.storedFingerprint,
          afterRevision: assertPgBigInt(
            BigInt(updatedRow.revision),
            "transactions.revision",
          ),
        });
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          "code" in err &&
          (err as { code?: unknown }).code === "23505"
        ) {
          throw new ConflictError(
            `Duplicate transaction source_id "${entry.backfillSourceId}" during backfill`,
            { code: "DUPLICATE_SOURCE_ID", cause: err },
          );
        }
        throw err;
      }
    }

    // Lock affected same-scope inbox_bookings in strict UUID ASC order AFTER transactions
    const finalReviewBookingIds = [
      ...new Set(
        inboxReviews
          .flatMap((r) => r.candidateBookingIds)
          .filter((id) => sameScopeBookingsNeedingReview.has(id)),
      ),
    ];
    const allInboxBookingLockIds = [
      ...new Set([
        ...bankMatchEntries.map((e) => e.bankMatchBookingId!),
        ...finalReviewBookingIds,
      ]),
    ].sort(compareUuidAsc);

    interface LockedInboxBookingRow {
      readonly id: string;
      readonly transaction_id: string;
      readonly event_id: string | null;
      readonly reconciliation_state: "awaiting_bank" | "matched" | "review_required";
      readonly revision: string;
    }
    const lockedBookingsById = new Map<Id, LockedInboxBookingRow>();
    if (allInboxBookingLockIds.length > 0) {
      const bkLockRes = await client.query(
        `SELECT id, transaction_id, event_id, reconciliation_state, revision::text AS revision
         FROM public.inbox_bookings
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [accRow.workspace_id, accRow.scope_id, allInboxBookingLockIds],
      );
      for (const row of bkLockRes.rows as unknown as LockedInboxBookingRow[]) {
        lockedBookingsById.set(row.id, row);
      }
    }

    // Apply unambiguous inbox bank_match updates while preserving ALL user decisions
    // (category, tags, splits, documents, and M2 shared_settlements / published_source_revision).
    const matchedPrivateEventIds: Id[] = [];
    for (const entry of bankMatchEntries) {
      const targetId = entry.transactionId!;
      const bookingId = entry.bankMatchBookingId!;
      const normRow = normalizedRows[entry.rowIndex]!;
      const lockedRow = lockedTxById.get(targetId);
      const lockedBooking = lockedBookingsById.get(bookingId);
      const observedBooking = inboxBookingById.get(bookingId);

      if (
        !lockedRow ||
        !lockedBooking ||
        !observedBooking ||
        lockedBooking.transaction_id !== targetId ||
        lockedBooking.reconciliation_state !== "awaiting_bank" ||
        lockedRow.account_id !== accRow.id ||
        lockedRow.status !== "posted" ||
        lockedRow.posting_kind !== "ordinary"
      ) {
        throw new ConflictError(
          "Inbox booking was modified concurrently; retry reconciliation",
          {
            code: "CONCURRENT_MODIFICATION",
            details: { rowIndex: entry.rowIndex, bookingId, transactionId: targetId },
          },
        );
      }

      const lockedBookedOn = assertIsoDay(String(lockedRow.booked_on).slice(0, 10));
      const lockedOccurredOn = lockedRow.occurred_on
        ? assertIsoDay(String(lockedRow.occurred_on).slice(0, 10))
        : null;
      const lockedAmountMinor = assertPgBigInt(
        BigInt(lockedRow.amount_minor),
        "transactions.amount_minor",
      );
      const lockedCurrency = normalizeCurrency(lockedRow.currency);
      const lockedRevision = assertPgBigInt(
        BigInt(lockedRow.revision),
        "transactions.revision",
      );
      const lockedBookingRevision = assertPgBigInt(
        BigInt(lockedBooking.revision),
        "inbox_bookings.revision",
      );
      const observedTxRevision = assertPgBigInt(
        BigInt(observedBooking.tx_revision),
        "transactions.revision",
      );
      const observedBookingRevision = assertPgBigInt(
        BigInt(observedBooking.booking_revision),
        "inbox_bookings.revision",
      );

      if (
        lockedRevision !== observedTxRevision ||
        lockedBookingRevision !== observedBookingRevision
      ) {
        throw new ConflictError(
          "Inbox booking transaction was modified concurrently; retry reconciliation",
          {
            code: "CONCURRENT_MODIFICATION",
            details: { rowIndex: entry.rowIndex, bookingId, transactionId: targetId },
          },
        );
      }

      // Re-verify the FULL match predicate (amount, currency, merchant/title, date window,
      // reference compatibility, non-uncertain, non-reversal) against locked row state.
      const lockedMatchCheck = matchInboxDetailed(
        [
          {
            id: bookingId,
            accountId: lockedRow.account_id,
            scopeId: accRow.scope_id,
            reference: lockedRow.source_id,
            uncertain: false,
            row: {
              booked: lockedBookedOn,
              occurred: lockedOccurredOn,
              amount: { minor: lockedAmountMinor, currency: lockedCurrency },
              payee: lockedRow.payee,
              title: lockedRow.title,
              sourceId: lockedRow.source_id,
            },
          },
        ],
        [
          {
            id: String(entry.rowIndex),
            accountId: accRow.id,
            scopeId: accRow.scope_id,
            reference: normRow.sourceId,
            uncertain: false,
            row: normRow.row,
          },
        ],
      );
      if (
        lockedAmountMinor !== normRow.amountMinor ||
        lockedCurrency !== normRow.currency ||
        lockedMatchCheck.matches.get(bookingId) !== String(entry.rowIndex)
      ) {
        throw new ConflictError(
          "Inbox booking transaction no longer satisfies automatic match predicate after concurrent edit",
          {
            code: "CONCURRENT_MODIFICATION",
            details: { rowIndex: entry.rowIndex, bookingId, transactionId: targetId },
          },
        );
      }

      const newBookedOn = normRow.bookedOn;
      let nextBaseAmountMinor: bigint | null =
        lockedRow.base_amount_minor !== null
          ? BigInt(lockedRow.base_amount_minor)
          : null;
      let nextBaseCurrency: SupportedCurrency | null =
        lockedRow.base_currency !== null
          ? normalizeCurrency(lockedRow.base_currency)
          : null;
      let nextFxSnapshotId: Id | null = lockedRow.fx_snapshot_id;
      let fxUpdated = false;

      if (
        normRow.currency !== baseCurrency &&
        (newBookedOn !== lockedBookedOn || lockedRow.fx_snapshot_id === null)
      ) {
        const fx = resolveRowQuote(normRow, baseCurrency, options);
        const fxSource = typeof fx.source === "string" ? fx.source.trim() : "";
        if (fxSource.length === 0 || fxSource.length > 64) {
          throw new ValidationError("FX quote source must be 1..64 characters", {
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
          { minor: normRow.amountMinor, currency: normRow.currency },
          fx,
        );
        const reducedRate = reducePositiveRatio(fx.value.n, fx.value.d);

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
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::text, $6::text, $7::date, $8::date,
             'ledger', $9::text, $10::text, $11::text,
             $12::numeric(78,0), $13::numeric(78,0),
             $14::bigint, $15::bigint, $16::timestamptz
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
            newBookedOn,
            fx.basis,
            normRow.currency,
            baseMoney.currency,
            reducedRate.n.toString(10),
            reducedRate.d.toString(10),
            normRow.amountMinor.toString(10),
            baseMoney.minor.toString(10),
            fx.at,
          ],
        );
        nextFxSnapshotId = String(snapRes.rows[0]?.id ?? "");
        nextBaseAmountMinor = baseMoney.minor;
        nextBaseCurrency = normalizeCurrency(baseMoney.currency);
        fxUpdated = true;
      }

      try {
        const updTxRes = await client.query(
          `UPDATE public.transactions
           SET booked_on = $4::date,
               occurred_on = COALESCE(occurred_on, $5::date),
               source_id = COALESCE(source_id, $6::text),
               fingerprint = $7::text,
               base_amount_minor = CASE WHEN $8::boolean THEN $9::bigint ELSE base_amount_minor END,
               base_currency = CASE WHEN $8::boolean THEN $10::text ELSE base_currency END,
               fx_snapshot_id = CASE WHEN $8::boolean THEN $11::uuid ELSE fx_snapshot_id END,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
             AND status = 'posted'
             AND posting_kind = 'ordinary'
             AND revision = $12::bigint
           RETURNING id, revision::text AS revision`,
          [
            accRow.workspace_id,
            accRow.scope_id,
            targetId,
            newBookedOn,
            normRow.occurredOn,
            normRow.sourceId,
            normRow.fingerprint,
            fxUpdated,
            nextBaseAmountMinor !== null ? nextBaseAmountMinor.toString(10) : null,
            nextBaseCurrency,
            nextFxSnapshotId,
            lockedRevision.toString(10),
          ],
        );
        const updatedTx = updTxRes.rows[0] as
          | { id: string; revision: string }
          | undefined;
        if (!updatedTx) {
          throw new ConflictError(
            "Inbox booking transaction was modified concurrently; retry reconciliation",
            {
              code: "INBOX_BOOKING_MODIFIED",
              details: { rowIndex: entry.rowIndex, bookingId, transactionId: targetId },
            },
          );
        }

        // Reallocate split base_amount_minor proportionally if FX snapshot updated while preserving
        // split categories, original-currency amounts, notes, and order.
        if (fxUpdated && nextBaseAmountMinor !== null) {
          const splitsRes = await client.query(
            `SELECT id, amount_minor::text AS amount_minor
             FROM public.splits
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND transaction_id = $3::uuid
             ORDER BY position ASC, id ASC
             FOR UPDATE`,
            [accRow.workspace_id, accRow.scope_id, targetId],
          );
          const existingSplits = splitsRes.rows as Array<{
            id: string;
            amount_minor: string;
          }>;
          if (existingSplits.length > 0) {
            const splitAllocations = allocateLargestRemainder(
              nextBaseAmountMinor,
              existingSplits.map((s) =>
                assertPgBigInt(BigInt(s.amount_minor), "splits.amount_minor"),
              ),
            );
            for (let si = 0; si < existingSplits.length; si++) {
              await client.query(
                `UPDATE public.splits
                 SET base_amount_minor = $4::bigint,
                     revision = revision + 1
                 WHERE workspace_id = $1::uuid
                   AND scope_id = $2::uuid
                   AND id = $3::uuid`,
                [
                  accRow.workspace_id,
                  accRow.scope_id,
                  existingSplits[si]!.id,
                  splitAllocations[si]!.toString(10),
                ],
              );
            }
          }
        }

        await client.query(
          `UPDATE public.inbox_bookings
           SET reconciliation_state = 'matched',
               settled_on = $4::date,
               updated_at = now(),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [accRow.workspace_id, accRow.scope_id, bookingId, newBookedOn],
        );

        if (accRow.visibility === "private" && lockedBooking.event_id !== null) {
          matchedPrivateEventIds.push(lockedBooking.event_id);
        }

        bankMatchedEntries.push({
          rowIndex: entry.rowIndex,
          bookingId,
          transactionId: targetId,
          beforeSource: lockedRow.source_id,
          beforeFingerprint: lockedRow.fingerprint,
          afterRevision: assertPgBigInt(
            BigInt(updatedTx.revision),
            "transactions.revision",
          ),
        });
        inboxMatches.push({
          rowIndex: entry.rowIndex,
          bookingId,
          transactionId: targetId,
          oldBookedOn: lockedBookedOn,
          newBookedOn,
          fxUpdated,
        });
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          "code" in err &&
          (err as { code?: unknown }).code === "23505"
        ) {
          throw new ConflictError(
            `Duplicate transaction source_id "${normRow.sourceId ?? ""}" during inbox bank_match`,
            { code: "DUPLICATE_SOURCE_ID", cause: err },
          );
        }
        throw err;
      }
    }

    // Update same-scope private inbox_events for matched bookings in strict UUID ASC order
    if (accRow.visibility === "private" && matchedPrivateEventIds.length > 0) {
      const sortedMatchedEvtIds = [...new Set(matchedPrivateEventIds)].sort(
        compareUuidAsc,
      );
      await client.query(
        `UPDATE public.inbox_events
         SET state = 'matched',
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
           AND state IN ('accepted', 'review_required')`,
        [accRow.workspace_id, accRow.scope_id, sortedMatchedEvtIds],
      );
    }

    // Mark conflicted same-scope inbox_bookings (and same-scope private inbox_events)
    // as review_required (NEVER mutating cross-scope bookings or private from shared!).
    if (finalReviewBookingIds.length > 0) {
      const sortedReviewBookingIds = [...finalReviewBookingIds].sort(
        compareUuidAsc,
      );
      await client.query(
        `UPDATE public.inbox_bookings
         SET reconciliation_state = 'review_required',
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
           AND reconciliation_state = 'awaiting_bank'`,
        [accRow.workspace_id, accRow.scope_id, sortedReviewBookingIds],
      );
      if (accRow.visibility === "private") {
        const reviewPrivateEventIds = sortedReviewBookingIds
          .map((id) => lockedBookingsById.get(id)?.event_id ?? null)
          .filter((id): id is Id => id !== null)
          .sort(compareUuidAsc);
        if (reviewPrivateEventIds.length > 0) {
          await client.query(
            `UPDATE public.inbox_events
             SET state = 'review_required',
                 updated_at = now(),
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = ANY($3::uuid[])
               AND state = 'accepted'`,
            [accRow.workspace_id, accRow.scope_id, reviewPrivateEventIds],
          );
        }
      }
    }

    // Post all approved 'import' rows via M1-11 post()
    for (const entry of finalWorking) {
      if (entry.decision !== "import") continue;
      const normRow = normalizedRows[entry.rowIndex]!;
      const quote = resolveRowQuote(normRow, baseCurrency, options);
      const classifiedRaw = options.classifyRow
        ? options.classifyRow(normRow.row, accRow.id)
        : null;
      const classified: ReconcileClassification | null =
        typeof classifiedRaw === "string"
          ? { categoryId: classifiedRaw }
          : classifiedRaw;
      const classifiedCategoryId = classified?.categoryId ?? null;
      const postedId = await post(tx, accRow.id, normRow.row, quote, {
        source,
        fingerprint: normRow.fingerprint,
        ...(classifiedCategoryId !== null
          ? { categoryId: classifiedCategoryId }
          : {}),
      });
      if (
        classified !== null &&
        classified.ruleId !== undefined &&
        classified.ruleId !== null
      ) {
        await client.query(
          `INSERT INTO public.category_origins (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             transaction_id,
             rule_id,
             pack_id,
             pack_version,
             assigned_revision,
             previous_category_id,
             category_id
           )
           SELECT
             t.workspace_id,
             t.scope_id,
             t.owner_user_id,
             t.visibility,
             t.id,
             $4::uuid,
             COALESCE($5::text, rpe.pack_id),
             COALESCE($6::text, rpe.pack_version),
             t.revision,
             NULL::uuid,
             $7::uuid
           FROM public.transactions AS t
           LEFT JOIN public.rule_pack_entries AS rpe
             ON rpe.workspace_id = t.workspace_id
            AND rpe.scope_id = t.scope_id
            AND rpe.rule_id = $4::uuid
            AND rpe.state = 'active'
           WHERE t.workspace_id = $1::uuid
             AND t.scope_id = $2::uuid
             AND t.id = $3::uuid
           ON CONFLICT (workspace_id, scope_id, transaction_id)
           DO UPDATE SET
             rule_id = EXCLUDED.rule_id,
             pack_id = EXCLUDED.pack_id,
             pack_version = EXCLUDED.pack_version,
             assigned_revision = EXCLUDED.assigned_revision,
             previous_category_id = EXCLUDED.previous_category_id,
             category_id = EXCLUDED.category_id,
             revision = public.category_origins.revision + 1`,
          [
            accRow.workspace_id,
            accRow.scope_id,
            postedId,
            classified.ruleId,
            classified.packId ?? null,
            classified.packVersion ?? null,
            classified.categoryId,
          ],
        );
      }
      entry.transactionId = postedId;
      postedIds.push(postedId);
      // Newly inserted uncommitted rows belong exclusively to this transaction and
      // cannot conflict with any other transaction's wait graph; record in lockedIds
      // with "update" strength without advancing maxLockedId so detectTransfers can pair them safely.
      const normPostedId = postedId.toLowerCase();
      lockGuard.lockedIds.add(normPostedId);
      lockGuard.lockedModes.set(normPostedId, "update");
      createdEntries.push({
        rowIndex: entry.rowIndex,
        transactionId: postedId,
      });
    }

    // Link within-batch duplicate sourceId rows to the resolved primary row's transactionId
    for (const entry of finalWorking) {
      if (
        entry.batchDuplicateOfRowIndex !== null &&
        entry.transactionId === null
      ) {
        entry.transactionId =
          finalWorking[entry.batchDuplicateOfRowIndex]?.transactionId ?? null;
      }
    }
  }

  // Persist import lineage map into public.import_rows / public.import_batches when batchId is provided
  if (batchId !== null) {
    // Pre-lock all referenced posted transaction_ids in strict UUID ASC order before
    // inserting/updating import_rows (whose 034 trigger acquires FOR SHARE in row order).
    if (mode === "preview") {
      const previewRowTxIds = [
        ...new Set(
          finalWorking
            .map((entry) => {
              if (entry.transactionId === null) return null;
              const existingRef = existingNormById.get(entry.transactionId);
              return existingRef?.status === "voided" ? null : entry.transactionId;
            })
            .filter((id): id is Id => id !== null),
        ),
      ].sort((a, b) => {
        const la = a.toLowerCase();
        const lb = b.toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : 0;
      });
      if (previewRowTxIds.length > 0) {
        await client.query(
          `SELECT id
           FROM public.transactions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
           ORDER BY id ASC
           FOR SHARE`,
          [accRow.workspace_id, accRow.scope_id, previewRowTxIds],
        );
      }
    }

    for (const entry of finalWorking) {
      const normRow = normalizedRows[entry.rowIndex]!;
      const errorCode = entry.decision === "conflict" ? entry.reason : null;
      const existingRef =
        entry.transactionId !== null
          ? existingNormById.get(entry.transactionId)
          : undefined;
      // Never persist a foreign-key link in import_rows to a voided transaction (034 posted guard)
      const persistedTransactionId =
        existingRef?.status === "voided" ? null : entry.transactionId;
      await client.query(
        `INSERT INTO public.import_rows (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           batch_id,
           row_index,
           booked_on,
           occurred_on,
           amount_minor,
           currency,
           payee,
           title,
           source_id,
           fingerprint,
           decision,
           error_code,
           transaction_id
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::integer,
           $7::date,
           $8::date,
           $9::bigint,
           $10::text,
           $11::text,
           $12::text,
           $13::text,
           $14::text,
           $15::text,
           $16::text,
           $17::uuid
         )
         ON CONFLICT (workspace_id, scope_id, batch_id, row_index)
         DO UPDATE SET
           booked_on = EXCLUDED.booked_on,
           occurred_on = EXCLUDED.occurred_on,
           amount_minor = EXCLUDED.amount_minor,
           currency = EXCLUDED.currency,
           payee = EXCLUDED.payee,
           title = EXCLUDED.title,
           source_id = EXCLUDED.source_id,
           fingerprint = EXCLUDED.fingerprint,
           decision = EXCLUDED.decision,
           error_code = EXCLUDED.error_code,
           transaction_id = EXCLUDED.transaction_id,
           revision = public.import_rows.revision + 1`,
        [
          accRow.workspace_id,
          accRow.scope_id,
          accRow.owner_user_id,
          accRow.visibility,
          batchId,
          entry.rowIndex,
          normRow.bookedOn,
          normRow.occurredOn,
          normRow.amountMinor.toString(10),
          normRow.currency,
          normRow.payee,
          normRow.title,
          normRow.sourceId,
          normRow.fingerprint,
          entry.decision,
          errorCode,
          persistedTransactionId,
        ],
      );
    }

    // Trim any orphaned rows from an earlier wider preview on this preview batch
    await client.query(
      `DELETE FROM public.import_rows
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND batch_id = $3::uuid
         AND row_index >= $4::integer`,
      [accRow.workspace_id, accRow.scope_id, batchId, finalWorking.length],
    );

    const hasRemainingConflicts = finalWorking.some(
      (w) => w.decision === "conflict",
    );
    if (mode === "commit" && !hasRemainingConflicts) {
      await client.query(
        `UPDATE public.import_batches
         SET status = 'committed',
             committed_at = now(),
             row_count = $4::integer,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [accRow.workspace_id, accRow.scope_id, batchId, finalWorking.length],
      );
    } else {
      await client.query(
        `UPDATE public.import_batches
         SET row_count = $4::integer,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [accRow.workspace_id, accRow.scope_id, batchId, finalWorking.length],
      );
    }
  }

  let transferPairs: TransferPairRecord[] = [];
  const transferSeedIds = [
    ...new Set([...postedIds, ...extraTransferSeedIds]),
  ];
  if (
    mode === "commit" &&
    options.detectTransfers !== false &&
    transferSeedIds.length > 0
  ) {
    transferPairs = await detectTransfers(
      tx,
      { workspaceId: accRow.workspace_id, scopeId: accRow.scope_id },
      {
        seedTransactionIds: transferSeedIds,
        ...(effectiveLockGuard ? { txLockGuard: effectiveLockGuard } : {}),
      },
    );
  }

  const decisions: ReconcileRowDecision[] = finalWorking.map((entry) => ({
    rowIndex: entry.rowIndex,
    fingerprint: entry.fingerprint,
    sourceId: entry.sourceId,
    decision: entry.decision,
    transactionId: entry.transactionId,
    reason: entry.reason,
    conflictCandidateIds: [...entry.conflictCandidateIds],
  }));

  const duplicateIds = decisions
    .filter((d) => d.decision === "duplicate" && d.transactionId !== null)
    .map((d) => d.transactionId!);
  const conflicts = decisions.filter((d) => d.decision === "conflict");

  const effects: CommitEffect[] = [];
  if (mode === "commit") {
    const effectiveConfirmationBatchId =
      options.confirmationBatchId !== undefined
        ? options.confirmationBatchId
        : batchId;
    const mutatedTxIds = [
      ...createdEntries.map((c) => c.transactionId),
      ...backfilledEntries.map((b) => b.transactionId),
      ...bankMatchedEntries.map((m) => m.transactionId),
    ];
    const snapshots = await loadTransactionSnapshotsWithDigests(
      tx,
      { workspace_id: accRow.workspace_id, scope_id: accRow.scope_id },
      mutatedTxIds,
      effectiveConfirmationBatchId,
    );

    const seenTxTargets = new Set<string>();
    const sortedCreated = [...createdEntries].sort((a, b) => {
      const la = a.transactionId.toLowerCase();
      const lb = b.transactionId.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : a.rowIndex - b.rowIndex;
    });
    for (const created of sortedCreated) {
      const key = created.transactionId.toLowerCase();
      if (seenTxTargets.has(key)) continue;
      const snap = snapshots.get(created.transactionId);
      if (!snap) {
        throw new Error(
          `Newly posted transaction ${created.transactionId} not found when capturing commit effects`,
        );
      }
      seenTxTargets.add(key);
      effects.push({
        kind: "created",
        rowIndex: created.rowIndex,
        transactionId: created.transactionId,
        pairId: null,
        beforeSource: null,
        beforeFingerprint: null,
        beforeOpening: null,
        afterRevision: snap.revision,
        digest: snap.digest,
      });
    }

    const sortedBackfilled = [...backfilledEntries].sort((a, b) => {
      const la = a.transactionId.toLowerCase();
      const lb = b.transactionId.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : a.rowIndex - b.rowIndex;
    });
    for (const bf of sortedBackfilled) {
      const key = bf.transactionId.toLowerCase();
      if (seenTxTargets.has(key)) continue;
      const snap = snapshots.get(bf.transactionId);
      if (!snap) {
        throw new Error(
          `Backfilled transaction ${bf.transactionId} not found when capturing commit effects`,
        );
      }
      seenTxTargets.add(key);
      effects.push({
        kind: "source_backfill",
        rowIndex: bf.rowIndex,
        transactionId: bf.transactionId,
        pairId: null,
        beforeSource: bf.beforeSource,
        beforeFingerprint: bf.beforeFingerprint,
        beforeOpening: null,
        afterRevision: snap.revision,
        digest: snap.digest,
      });
    }

    const sortedBankMatched = [...bankMatchedEntries].sort((a, b) => {
      const la = a.transactionId.toLowerCase();
      const lb = b.transactionId.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : a.rowIndex - b.rowIndex;
    });
    for (const bm of sortedBankMatched) {
      const key = bm.transactionId.toLowerCase();
      if (seenTxTargets.has(key)) continue;
      const snap = snapshots.get(bm.transactionId);
      if (!snap) {
        throw new Error(
          `Bank-matched transaction ${bm.transactionId} not found when capturing commit effects`,
        );
      }
      seenTxTargets.add(key);
      effects.push({
        kind: "bank_match",
        rowIndex: bm.rowIndex,
        transactionId: bm.transactionId,
        pairId: null,
        beforeSource: bm.beforeSource,
        beforeFingerprint: bm.beforeFingerprint,
        beforeOpening: null,
        afterRevision: snap.revision,
        digest: snap.digest,
      });
    }

    const proposedPairs = transferPairs
      .filter((pair) => pair.status === "proposed")
      .sort((a, b) => {
        const la = a.id.toLowerCase();
        const lb = b.id.toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : 0;
      });
    for (const pair of proposedPairs) {
      effects.push({
        kind: "proposal",
        rowIndex: null,
        transactionId: null,
        pairId: pair.id,
        beforeSource: null,
        beforeFingerprint: null,
        beforeOpening: null,
        afterRevision: pair.revision,
        digest: await computeProposalEffectDigest(pair),
      });
    }
  }

  const confirmedAnonymousMeta: ConfirmedAnonymousMeta[] = [];
  for (const entry of finalWorking) {
    if (
      (entry.decision === "duplicate" || entry.decision === "import") &&
      entry.sourceId === null &&
      entry.transactionId !== null
    ) {
      const normRow = normalizedRows[entry.rowIndex]!;
      confirmedAnonymousMeta.push({
        rowIndex: entry.rowIndex,
        transactionId: entry.transactionId,
        rowRef: normalizedPageRef !== null ? normRow.rowRef : null,
        bankRow: normRow.row,
        fingerprint: normRow.fingerprint,
      });
    }
  }

  const result: ReconcileResult = {
    accountId: accRow.id,
    batchId,
    decisions,
    postedIds,
    duplicateIds,
    conflicts,
    transferPairs,
    effects,
    inboxMatches,
    inboxReviews,
    confirmedAnonymousMeta,
  };

  if (mode === "commit" && batchId !== null) {
    await recordEffects(tx, batchId, result);
    await recordBookingConfirmations(tx, {
      accountId: accRow.id,
      batchId,
      source,
      result,
      ...(normalizedPageRef !== null ? { pageRef: normalizedPageRef } : {}),
      ...(options.confirmedAt !== undefined
        ? { confirmedAt: options.confirmedAt }
        : {}),
    });
  } else if (
    mode === "commit" &&
    batchId === null &&
    options.deferConfirmations !== true &&
    (inboxReviews.length > 0 ||
      inboxMatches.length > 0 ||
      confirmedAnonymousMeta.length > 0 ||
      (normalizedPageRef !== null &&
        (postedIds.length > 0 || duplicateIds.length > 0)))
  ) {
    await recordBookingConfirmations(tx, {
      accountId: accRow.id,
      batchId: null,
      source,
      result,
      ...(normalizedPageRef !== null ? { pageRef: normalizedPageRef } : {}),
      ...(options.confirmedAt !== undefined
        ? { confirmedAt: options.confirmedAt }
        : {}),
    });
  }

  return result;
}

/**
 * Dry-run reconciliation preview: classifies every row (`import`, `duplicate`,
 * `conflict`, `skip`) using `source_id` priority and ±3-day SHA-256 multiset
 * matching without posting any ledger transactions. Persists preview rows when
 * `batchId` is provided.
 */
export async function previewReconcile(
  tx: LedgerTx,
  account: Id,
  rows: readonly BankRow[],
  options: PreviewReconcileOptions = {},
): Promise<ReconcileResult> {
  return runReconcileInternal(tx, account, rows, "preview", options);
}

/**
 * Reconciles a batch of `BankRow` entries onto `account` under an account-scoped
 * advisory xact lock, returning full row decisions, conflicts, posted IDs, and
 * auto-detected transfer pairs.
 */
export async function reconcileDetailed(
  tx: LedgerTx,
  account: Id,
  rows: readonly BankRow[],
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  return runReconcileInternal(tx, account, rows, "commit", options);
}

export interface ReconcilePreLockCandidatesInput {
  readonly accountId: Id;
  readonly incomingSourceIds?: readonly string[];
  readonly reconcileBookedDays?: readonly Day[];
  readonly transferSeedDays?: readonly Day[];
}

/**
 * Collects the complete set of existing transaction IDs that a subsequent
 * reconciliation (source_id match, ±3-day fingerprint/backfill window) and
 * cross-account transfer detection (±6-day 2-hop window) may lock or reference,
 * sorted strictly in ascending UUID order.
 *
 * Used by mixed restore + reconcile commits and standalone `restoreSource` so
 * ALL existing transaction locks across restoration, backfill, duplicate
 * confirmation, and transfer detection are acquired in ONE global `ORDER BY id ASC`
 * pass before any transaction row is locked or mutated.
 */
export async function collectReconcilePreLockTransactionIds(
  tx: LedgerTx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  input: ReconcilePreLockCandidatesInput,
): Promise<Id[]> {
  if (
    !isUuid(scope.workspaceId) ||
    !isUuid(scope.scopeId) ||
    !isUuid(input.accountId)
  ) {
    throw new ValidationError("Invalid scope or account identifier", {
      code: "INVALID_SCOPE",
    });
  }

  const client = getQueryClient(tx);
  const candidateIds = new Set<Id>();

  const sourceIds = [
    ...new Set(
      (input.incomingSourceIds ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  ];
  if (sourceIds.length > 0) {
    const bySourceRes = await client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND account_id = $3::uuid
         AND posting_kind = 'ordinary'
         AND source_id = ANY($4::text[])`,
      [scope.workspaceId, scope.scopeId, input.accountId, sourceIds],
    );
    for (const row of bySourceRes.rows as Array<{ id: string }>) {
      candidateIds.add(row.id);
    }
  }

  const reconcileDays = (input.reconcileBookedDays ?? []).map((d) =>
    assertIsoDay(d),
  );
  if (reconcileDays.length > 0) {
    let minBooked = reconcileDays[0]!;
    let maxBooked = reconcileDays[0]!;
    for (let i = 1; i < reconcileDays.length; i += 1) {
      const d = reconcileDays[i]!;
      if (d < minBooked) minBooked = d;
      if (d > maxBooked) maxBooked = d;
    }
    const windowStart = shiftIsoDay(minBooked, -INBOX_PROPOSAL_WINDOW_DAYS);
    const windowEnd = shiftIsoDay(maxBooked, INBOX_PROPOSAL_WINDOW_DAYS);
    const windowRes = await client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND account_id = $3::uuid
         AND status = 'posted'
         AND posting_kind = 'ordinary'
         AND booked_on >= $4::date
         AND booked_on <= $5::date`,
      [
        scope.workspaceId,
        scope.scopeId,
        input.accountId,
        windowStart,
        windowEnd,
      ],
    );
    for (const row of windowRes.rows as Array<{ id: string }>) {
      candidateIds.add(row.id);
    }
  }

  const transferDays = (input.transferSeedDays ?? []).map((d) =>
    assertIsoDay(d),
  );
  if (transferDays.length > 0) {
    let transferMinDay = transferDays[0]!;
    let transferMaxDay = transferDays[0]!;
    for (let i = 1; i < transferDays.length; i += 1) {
      const d = transferDays[i]!;
      if (d < transferMinDay) transferMinDay = d;
      if (d > transferMaxDay) transferMaxDay = d;
    }
    const tfStart = shiftIsoDay(
      transferMinDay,
      -(TRANSFER_DATE_WINDOW_DAYS * 2),
    );
    const tfEnd = shiftIsoDay(transferMaxDay, TRANSFER_DATE_WINDOW_DAYS * 2);
    const tfCandRes = await client.query(
      `SELECT t.id
       FROM public.transactions AS t
       JOIN public.accounts AS a
         ON a.workspace_id = t.workspace_id
        AND a.scope_id = t.scope_id
        AND a.id = t.account_id
        AND a.archived_at IS NULL
       WHERE t.workspace_id = $1::uuid
         AND t.scope_id = $2::uuid
         AND t.status = 'posted'
         AND t.posting_kind = 'ordinary'
         AND t.amount_minor <> 0
         AND t.booked_on >= $3::date
         AND t.booked_on <= $4::date
         AND NOT EXISTS (
           SELECT 1
           FROM public.transfer_pairs AS tp
           WHERE tp.workspace_id = t.workspace_id
             AND tp.scope_id = t.scope_id
             AND tp.status = 'confirmed'
             AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
         )`,
      [scope.workspaceId, scope.scopeId, tfStart, tfEnd],
    );
    for (const row of tfCandRes.rows as Array<{ id: string }>) {
      candidateIds.add(row.id);
    }
  }

  return [...candidateIds].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  });
}

/**
 * Reconciles `rows` onto `account` inside an active RLS-scoped transaction,
 * preserving repeated identical purchases, deduplicating re-imports and ±3-day
 * PSD2 bookings, holding conflicts for decision preview, and auto-detecting
 * same-scope internal transfers. Returns newly posted transaction IDs.
 */
export async function reconcile(
  tx: LedgerTx,
  account: Id,
  rows: readonly BankRow[],
  options: ReconcileOptions = {},
): Promise<Id[]> {
  const result = await reconcileDetailed(tx, account, rows, options);
  return [...result.postedIds];
}

/**
 * Detects internal transfer pairs strictly within a single `(workspaceId, scopeId)`
 * across distinct active (non-archived) own accounts within ±3 calendar days.
 *
 * - Exact same-currency opposite-sign pairs with unique 1-to-1 degree in the full
 *   2-hop candidate graph are auto-confirmed (`status = 'confirmed'`).
 * - Ambiguous exact pairs, same-currency transfers with fees, and cross-currency
 *   FX transfers are persisted as `status = 'proposed'` for explicit user approval.
 * - Previously `rejected` pairs are never automatically re-proposed.
 */
export async function detectTransfers(
  tx: LedgerTx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  options: DetectTransfersOptions = {},
): Promise<TransferPairRecord[]> {
  if (!isUuid(scope.workspaceId) || !isUuid(scope.scopeId)) {
    throw new ValidationError("Invalid workspaceId or scopeId: expected UUID", {
      code: "INVALID_SCOPE",
    });
  }

  const client = getQueryClient(tx);
  await acquireScopeTransfersLock(client, scope.workspaceId, scope.scopeId);

  const wsRes = await client.query(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [scope.workspaceId],
  );
  const wsBaseRaw = wsRes.rows[0]?.base_currency;
  if (typeof wsBaseRaw !== "string") {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const workspaceBaseCurrency = normalizeCurrency(wsBaseRaw);

  const seedSet =
    options.seedTransactionIds && options.seedTransactionIds.length > 0
      ? new Set(options.seedTransactionIds)
      : null;

  let windowStart: Day | null = null;
  let windowEnd: Day | null = null;

  if (seedSet !== null) {
    const seedIds = [...seedSet];
    for (const sid of seedIds) {
      if (!isUuid(sid)) {
        throw new ValidationError("Invalid seed transaction id: expected UUID", {
          code: "INVALID_TRANSACTION_ID",
        });
      }
    }
    const seedRangeRes = await client.query(
      `SELECT
         MIN(booked_on)::text AS min_day,
         MAX(booked_on)::text AS max_day
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
         AND status = 'posted'
         AND posting_kind = 'ordinary'`,
      [scope.workspaceId, scope.scopeId, seedIds],
    );
    const minRaw = seedRangeRes.rows[0]?.min_day;
    const maxRaw = seedRangeRes.rows[0]?.max_day;
    if (typeof minRaw !== "string" || typeof maxRaw !== "string") {
      return [];
    }
    // 2-hop window (±6 days) ensures every competing leg of every neighbor is visible
    windowStart = shiftIsoDay(
      assertIsoDay(minRaw.slice(0, 10)),
      -(TRANSFER_DATE_WINDOW_DAYS * 2),
    );
    windowEnd = shiftIsoDay(
      assertIsoDay(maxRaw.slice(0, 10)),
      TRANSFER_DATE_WINDOW_DAYS * 2,
    );
  }

  // Exclude only CONFIRMED transfer legs so PROPOSED transfer legs still contribute
  // to ambiguity degrees for sequentially arriving legs (e.g. 2-vs-2 staggered batches).
  const candidatesRes = await client.query(
    `SELECT
       t.id,
       t.workspace_id,
       t.scope_id,
       t.owner_user_id,
       t.visibility,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.base_amount_minor::text AS base_amount_minor,
       t.base_currency,
       fx.from_currency AS fx_from_currency,
       fx.to_currency AS fx_to_currency,
       fx.rate_n::text AS fx_rate_n,
       fx.rate_d::text AS fx_rate_d,
       EXISTS (
         SELECT 1
         FROM public.transfer_pairs AS tp
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'proposed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       ) AS in_proposed_pair,
       t.created_at
     FROM public.transactions AS t
     JOIN public.accounts AS a
       ON a.workspace_id = t.workspace_id
      AND a.scope_id = t.scope_id
      AND a.id = t.account_id
      AND a.archived_at IS NULL
     LEFT JOIN public.fx_snapshots AS fx
       ON fx.workspace_id = t.workspace_id
      AND fx.scope_id = t.scope_id
      AND fx.id = t.fx_snapshot_id
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND t.owner_transfer = false
       AND t.amount_minor <> 0
       AND ($3::date IS NULL OR t.booked_on >= $3::date)
       AND ($4::date IS NULL OR t.booked_on <= $4::date)
       AND NOT EXISTS (
         SELECT 1
         FROM public.transfer_pairs AS tp
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.reserve_payments AS rp
         WHERE rp.workspace_id = t.workspace_id
           AND rp.scope_id = t.scope_id
           AND rp.transaction_id = t.id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.business_cost_allocations AS bca
         WHERE bca.workspace_id = t.workspace_id
           AND bca.scope_id = t.scope_id
           AND bca.transaction_id = t.id
       )
     ORDER BY t.booked_on ASC, t.created_at ASC, t.id ASC`,
    [scope.workspaceId, scope.scopeId, windowStart, windowEnd],
  );

  const epochDate = getTemporalPlainDate().from(EPOCH_ISO_DAY);
  const candidates: TransferCandidateTx[] = (
    candidatesRes.rows as unknown as TransferCandidateTxRow[]
  ).map((r) => {
    const bookedOn = assertIsoDay(String(r.booked_on).slice(0, 10));
    let fxSnapshot: FrozenFxSnapshotRate | null = null;
    if (
      r.fx_from_currency !== null &&
      r.fx_to_currency !== null &&
      r.fx_rate_n !== null &&
      r.fx_rate_d !== null
    ) {
      fxSnapshot = {
        fromCurrency: normalizeCurrency(r.fx_from_currency),
        toCurrency: normalizeCurrency(r.fx_to_currency),
        rateN: BigInt(r.fx_rate_n),
        rateD: BigInt(r.fx_rate_d),
      };
    }
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      scopeId: r.scope_id,
      ownerUserId: r.owner_user_id,
      visibility: r.visibility,
      accountId: r.account_id,
      bookedOn,
      dayIndex: toEpochDayIndex(bookedOn, epochDate),
      amountMinor: assertPgBigInt(BigInt(r.amount_minor), "amount_minor"),
      currency: normalizeCurrency(r.currency),
      baseAmountMinor:
        r.base_amount_minor !== null
          ? assertPgBigInt(BigInt(r.base_amount_minor), "base_amount_minor")
          : null,
      baseCurrency: r.base_currency ? normalizeCurrency(r.base_currency) : null,
      fxSnapshot,
      inProposedPair: Boolean(r.in_proposed_pair),
    };
  });

  const outflows = candidates.filter((c) => c.amountMinor < 0n);
  const inflows = candidates.filter((c) => c.amountMinor > 0n);

  if (outflows.length === 0 || inflows.length === 0) {
    return [];
  }

  // Load previously user-rejected pairs in this scope so explicit user rejections
  // (as well as any ambiguous historical pre-provenance rejections with revision = 1)
  // remain suppressed fail-closed, while explicitly rollback-rejected batch proposals
  // (recorded with reversal_effects.revision = 2 AND void_revision = tp.revision > after_revision)
  // can be rediscovered on re-import.
  const candidateIds = candidates.map((c) => c.id);
  const rejectedRes = await client.query(
    `SELECT tp.left_transaction_id, tp.right_transaction_id
     FROM public.transfer_pairs AS tp
     WHERE tp.workspace_id = $1::uuid
       AND tp.scope_id = $2::uuid
       AND tp.status = 'rejected'
       AND tp.left_transaction_id = ANY($3::uuid[])
       AND tp.right_transaction_id = ANY($3::uuid[])
       AND NOT EXISTS (
         SELECT 1
         FROM public.import_effects AS ie
         JOIN public.reversal_effects AS re
           ON re.workspace_id = ie.workspace_id
          AND re.scope_id = ie.scope_id
          AND re.effect_id = ie.id
         WHERE ie.workspace_id = tp.workspace_id
           AND ie.scope_id = tp.scope_id
           AND ie.kind = 'proposal'
           AND ie.pair_id = tp.id
           AND re.revision = $4::bigint
           AND re.void_revision = tp.revision
           AND re.void_revision > ie.after_revision
       )`,
    [
      scope.workspaceId,
      scope.scopeId,
      candidateIds,
      ROLLBACK_REJECTED_PROPOSAL_REVERSAL_REVISION.toString(10),
    ],
  );
  const rejectedKeys = new Set<string>();
  for (const row of rejectedRes.rows) {
    const l = String(row.left_transaction_id);
    const r = String(row.right_transaction_id);
    rejectedKeys.add(`${l}|${r}`);
    rejectedKeys.add(`${r}|${l}`);
  }

  const touchesSeed = (l: TransferCandidateTx, r: TransferCandidateTx): boolean =>
    seedSet === null || seedSet.has(l.id) || seedSet.has(r.id);

  // Build full exact-amount same-currency bipartite graph via O(N + M + K) two-pointer
  // sliding window over precomputed epoch-day indices BEFORE claiming any pair.
  // Legs already in a `proposed` pair still participate in degree calculation so
  // sequentially arriving 2-vs-2 legs never falsely auto-confirm.
  interface ExactEdge {
    readonly left: TransferCandidateTx;
    readonly right: TransferCandidateTx;
    readonly diffDays: number;
  }

  const outExactNeighbors = new Map<Id, Id[]>();
  const inExactNeighbors = new Map<Id, Id[]>();
  const exactEdges: ExactEdge[] = [];

  let exactWinStart = 0;
  for (let li = 0; li < outflows.length; li++) {
    const left = outflows[li]!;
    const minRightDay = left.dayIndex - TRANSFER_DATE_WINDOW_DAYS;
    const maxRightDay = left.dayIndex + TRANSFER_DATE_WINDOW_DAYS;
    while (
      exactWinStart < inflows.length &&
      inflows[exactWinStart]!.dayIndex < minRightDay
    ) {
      exactWinStart += 1;
    }

    for (let ri = exactWinStart; ri < inflows.length; ri++) {
      const right = inflows[ri]!;
      if (right.dayIndex > maxRightDay) break;
      if (left.accountId === right.accountId) continue;
      if (left.currency !== right.currency) continue;
      if (-left.amountMinor !== right.amountMinor) continue;
      if (rejectedKeys.has(`${left.id}|${right.id}`)) continue;
      const diffDays = Math.abs(left.dayIndex - right.dayIndex);

      const lList = outExactNeighbors.get(left.id) ?? [];
      lList.push(right.id);
      outExactNeighbors.set(left.id, lList);

      const rList = inExactNeighbors.get(right.id) ?? [];
      rList.push(left.id);
      inExactNeighbors.set(right.id, rList);

      if (
        !left.inProposedPair &&
        !right.inProposedPair &&
        touchesSeed(left, right)
      ) {
        exactEdges.push({ left, right, diffDays });
      }
    }
  }

  exactEdges.sort((a, b) => {
    if (a.diffDays !== b.diffDays) return a.diffDays - b.diffDays;
    if (a.left.bookedOn !== b.left.bookedOn) {
      return a.left.bookedOn < b.left.bookedOn ? -1 : 1;
    }
    if (a.left.id !== b.left.id) return a.left.id < b.left.id ? -1 : 1;
    return a.right.id < b.right.id ? -1 : a.right.id > b.right.id ? 1 : 0;
  });

  // Pre-seed claimed with legs already in a `proposed` pair so we never violate active uniqueness
  const claimed = new Set<Id>();
  for (const c of candidates) {
    if (c.inProposedPair) {
      claimed.add(c.id);
    }
  }
  interface PlannedTransferPair {
    readonly left: TransferCandidateTx;
    readonly right: TransferCandidateTx;
    readonly status: "confirmed" | "proposed";
    readonly feeMinor: bigint | null;
  }
  const plannedPairs: PlannedTransferPair[] = [];

  const insertPairRow = async (
    left: TransferCandidateTx,
    right: TransferCandidateTx,
    status: "confirmed" | "proposed",
    feeMinor: bigint | null,
  ): Promise<TransferPairRecord> => {
    const res = await client.query(
      `INSERT INTO public.transfer_pairs (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         left_transaction_id,
         right_transaction_id,
         status,
         fee_minor
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::uuid,
         $7::text,
         $8::bigint
       )
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         left_transaction_id,
         right_transaction_id,
         status,
         fee_minor::text AS fee_minor,
         created_at,
         revision::text AS revision`,
      [
        left.workspaceId,
        left.scopeId,
        left.ownerUserId,
        left.visibility,
        left.id,
        right.id,
        status,
        feeMinor !== null ? feeMinor.toString(10) : null,
      ],
    );
    return mapTransferPairRow(res.rows[0] as unknown as TransferPairDbRow);
  };

  // Never auto-confirm a transfer pair if either leg already carries asset_cost_parts,
  // rent_receipts, or rental_deposits (confirming an internal transfer must not silently
  // conflict with asset operating costs, rent revenue, or refundable deposit liabilities).
  const exactLegIds = [
    ...new Set(exactEdges.flatMap((e) => [e.left.id, e.right.id])),
  ];
  const nonTransferLinkedTxIds = new Set<Id>();
  if (exactLegIds.length > 0) {
    const linkedRes = await client.query(
      `SELECT transaction_id
       FROM public.asset_cost_parts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.rent_receipts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.rental_deposits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])`,
      [scope.workspaceId, scope.scopeId, exactLegIds],
    );
    for (const row of linkedRes.rows as Array<{ transaction_id: string }>) {
      nonTransferLinkedTxIds.add(row.transaction_id);
    }
  }

  // Phase 1: Exact same-currency pairs (unambiguous -> confirmed unless linked in asset_cost_parts/rental; ambiguous -> proposed)
  for (const edge of exactEdges) {
    if (claimed.has(edge.left.id) || claimed.has(edge.right.id)) continue;
    const leftDegree = outExactNeighbors.get(edge.left.id)?.length ?? 0;
    const rightDegree = inExactNeighbors.get(edge.right.id)?.length ?? 0;
    const hasProtectedLink =
      nonTransferLinkedTxIds.has(edge.left.id) ||
      nonTransferLinkedTxIds.has(edge.right.id);
    const status: "confirmed" | "proposed" =
      leftDegree === 1 && rightDegree === 1 && !hasProtectedLink
        ? "confirmed"
        : "proposed";

    claimed.add(edge.left.id);
    claimed.add(edge.right.id);
    plannedPairs.push({
      left: edge.left,
      right: edge.right,
      status,
      feeMinor: null,
    });
  }

  // Phase 2: Same-currency fee-bearing pairs (ALWAYS proposed, fee up to 10% of outflow,
  // converted to workspace base currency minor units via outflow's frozen fx_snapshots rate)
  interface FeeEdge {
    readonly left: TransferCandidateTx;
    readonly right: TransferCandidateTx;
    readonly diffDays: number;
    readonly feeBaseMinor: bigint;
  }

  const feeEdges: FeeEdge[] = [];
  let feeWinStart = 0;
  for (let li = 0; li < outflows.length; li++) {
    const left = outflows[li]!;
    const minRightDay = left.dayIndex - TRANSFER_DATE_WINDOW_DAYS;
    const maxRightDay = left.dayIndex + TRANSFER_DATE_WINDOW_DAYS;
    while (
      feeWinStart < inflows.length &&
      inflows[feeWinStart]!.dayIndex < minRightDay
    ) {
      feeWinStart += 1;
    }
    if (claimed.has(left.id)) continue;
    const outflowAbs = -left.amountMinor;

    for (let ri = feeWinStart; ri < inflows.length; ri++) {
      const right = inflows[ri]!;
      if (right.dayIndex > maxRightDay) break;
      if (claimed.has(right.id)) continue;
      if (!touchesSeed(left, right)) continue;
      if (left.accountId === right.accountId) continue;
      if (left.currency !== right.currency) continue;
      if (outflowAbs <= right.amountMinor) continue;
      const feeAccountMinor = outflowAbs - right.amountMinor;
      if (feeAccountMinor * 10n > outflowAbs) continue;
      if (rejectedKeys.has(`${left.id}|${right.id}`)) continue;

      // Convert fee to workspace base currency minor units; fail closed if frozen FX is missing
      const feeBaseMinor = convertAccountFeeToBaseMinor({
        feeAccountMinor,
        accountCurrency: left.currency,
        workspaceBaseCurrency,
        fxSnapshot: left.fxSnapshot,
      });
      if (feeBaseMinor === null) continue;

      const diffDays = Math.abs(left.dayIndex - right.dayIndex);
      feeEdges.push({ left, right, diffDays, feeBaseMinor });
    }
  }

  feeEdges.sort((a, b) => {
    if (a.diffDays !== b.diffDays) return a.diffDays - b.diffDays;
    if (a.feeBaseMinor !== b.feeBaseMinor) {
      return a.feeBaseMinor < b.feeBaseMinor ? -1 : 1;
    }
    if (a.left.id !== b.left.id) return a.left.id < b.left.id ? -1 : 1;
    return a.right.id < b.right.id ? -1 : a.right.id > b.right.id ? 1 : 0;
  });

  for (const edge of feeEdges) {
    if (claimed.has(edge.left.id) || claimed.has(edge.right.id)) continue;
    claimed.add(edge.left.id);
    claimed.add(edge.right.id);
    plannedPairs.push({
      left: edge.left,
      right: edge.right,
      status: "proposed",
      feeMinor: edge.feeBaseMinor,
    });
  }

  // Phase 3: Cross-currency FX pairs (ALWAYS proposed, workspace base currency amounts within 10%)
  interface FxEdge {
    readonly left: TransferCandidateTx;
    readonly right: TransferCandidateTx;
    readonly diffDays: number;
    readonly baseDiff: bigint;
    readonly feeMinor: bigint | null;
  }

  const fxEdges: FxEdge[] = [];
  let fxWinStart = 0;
  for (let li = 0; li < outflows.length; li++) {
    const left = outflows[li]!;
    const minRightDay = left.dayIndex - TRANSFER_DATE_WINDOW_DAYS;
    const maxRightDay = left.dayIndex + TRANSFER_DATE_WINDOW_DAYS;
    while (
      fxWinStart < inflows.length &&
      inflows[fxWinStart]!.dayIndex < minRightDay
    ) {
      fxWinStart += 1;
    }
    if (claimed.has(left.id)) continue;
    if (
      left.baseAmountMinor === null ||
      left.baseCurrency !== workspaceBaseCurrency
    ) {
      continue;
    }
    const outflowBaseAbs = -left.baseAmountMinor;
    if (outflowBaseAbs <= 0n) continue;

    for (let ri = fxWinStart; ri < inflows.length; ri++) {
      const right = inflows[ri]!;
      if (right.dayIndex > maxRightDay) break;
      if (claimed.has(right.id)) continue;
      if (!touchesSeed(left, right)) continue;
      if (left.accountId === right.accountId) continue;
      if (left.currency === right.currency) continue;
      if (
        right.baseAmountMinor === null ||
        right.baseCurrency !== workspaceBaseCurrency
      ) {
        continue;
      }
      const inflowBase = right.baseAmountMinor;
      if (inflowBase <= 0n) continue;
      const baseDiff =
        outflowBaseAbs >= inflowBase
          ? outflowBaseAbs - inflowBase
          : inflowBase - outflowBaseAbs;
      const maxBase = outflowBaseAbs >= inflowBase ? outflowBaseAbs : inflowBase;
      if (baseDiff * 10n > maxBase) continue;
      if (rejectedKeys.has(`${left.id}|${right.id}`)) continue;
      const diffDays = Math.abs(left.dayIndex - right.dayIndex);

      const feeMinor =
        outflowBaseAbs > inflowBase ? outflowBaseAbs - inflowBase : null;
      fxEdges.push({ left, right, diffDays, baseDiff, feeMinor });
    }
  }

  fxEdges.sort((a, b) => {
    if (a.diffDays !== b.diffDays) return a.diffDays - b.diffDays;
    if (a.baseDiff !== b.baseDiff) return a.baseDiff < b.baseDiff ? -1 : 1;
    if (a.left.id !== b.left.id) return a.left.id < b.left.id ? -1 : 1;
    return a.right.id < b.right.id ? -1 : a.right.id > b.right.id ? 1 : 0;
  });

  for (const edge of fxEdges) {
    if (claimed.has(edge.left.id) || claimed.has(edge.right.id)) continue;
    claimed.add(edge.left.id);
    claimed.add(edge.right.id);
    plannedPairs.push({
      left: edge.left,
      right: edge.right,
      status: "proposed",
      feeMinor: edge.feeMinor,
    });
  }

  if (plannedPairs.length === 0) {
    return [];
  }

  // When a monotonic txLockGuard is active (e.g. mixed restore + reconcile commit),
  // skip any advisory planned pair referencing an unheld pre-existing transaction
  // with id < maxLockedId so we NEVER invert UUID-ASC lock order via FOR SHARE or
  // the transfer_pairs FK trigger.
  const txLockGuard = options.txLockGuard;
  const safePlannedPairs = txLockGuard
    ? plannedPairs.filter(
        (p) =>
          !wouldInvertTxLockOrder(txLockGuard, p.left.id, "share") &&
          !wouldInvertTxLockOrder(txLockGuard, p.right.id, "share"),
      )
    : plannedPairs;

  if (safePlannedPairs.length === 0) {
    return [];
  }

  // Acquire FK-compatible transaction locks in strict UUID ASC order BEFORE inserting
  // any transfer_pairs rows so concurrent UUID-ordered writers (e.g. rulePacks / splits)
  // can never hit an AB-BA lock-order inversion.
  const referencedTxIds = [
    ...new Set(safePlannedPairs.flatMap((p) => [p.left.id, p.right.id])),
  ].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  });
  const unheldRefTxIds = txLockGuard
    ? referencedTxIds.filter(
        (id) => !hasTxLockMode(txLockGuard, id, "share"),
      )
    : referencedTxIds;
  if (unheldRefTxIds.length > 0) {
    await client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
       ORDER BY id ASC
       FOR SHARE`,
      [scope.workspaceId, scope.scopeId, unheldRefTxIds],
    );
    if (txLockGuard) {
      recordLockedTransactionIds(txLockGuard, unheldRefTxIds, "share");
    }
  }

  // Re-check protected allocations and owner_transfer flags AFTER acquiring transaction row locks
  // so a concurrent commit can NEVER result in an auto-confirmed transfer pair carrying protected links.
  const confirmedLegIds = [
    ...new Set(
      safePlannedPairs
        .filter((p) => p.status === "confirmed")
        .flatMap((p) => [p.left.id, p.right.id]),
    ),
  ];
  const postLockProtectedTxIds = new Set<Id>();
  if (confirmedLegIds.length > 0) {
    const postLockLinkedRes = await client.query(
      `SELECT id AS transaction_id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
         AND owner_transfer = true
       UNION
       SELECT transaction_id
       FROM public.asset_cost_parts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.rent_receipts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.rental_deposits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.reserve_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
       UNION
       SELECT transaction_id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])`,
      [scope.workspaceId, scope.scopeId, confirmedLegIds],
    );
    for (const row of postLockLinkedRes.rows as Array<{
      transaction_id: string;
    }>) {
      postLockProtectedTxIds.add(row.transaction_id);
    }
  }

  const createdPairs: TransferPairRecord[] = [];
  for (const planned of safePlannedPairs) {
    const effectiveStatus: "confirmed" | "proposed" =
      planned.status === "confirmed" &&
      (postLockProtectedTxIds.has(planned.left.id) ||
        postLockProtectedTxIds.has(planned.right.id))
        ? "proposed"
        : planned.status;
    createdPairs.push(
      await insertPairRow(
        planned.left,
        planned.right,
        effectiveStatus,
        planned.feeMinor,
      ),
    );
  }

  return createdPairs;
}

/**
 * Explicitly pairs two opposite-sign posted transactions in the exact same
 * `(workspace_id, scope_id)` on distinct accounts as a `confirmed` internal
 * transfer pair, returning the persisted `TransferPairRecord`.
 *
 * Cross-scope or invisible transactions ALWAYS fail uniformly with `NotFoundError`
 * (`404 NOT_FOUND`) so no cross-scope existence oracle is ever exposed.
 */
export async function pairDetailed(
  tx: LedgerTx,
  left: Id,
  right: Id,
  options: PairTransferOptions = {},
): Promise<TransferPairRecord> {
  if (!isUuid(left) || !isUuid(right)) {
    throw new ValidationError("Invalid transaction id: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  if (left === right) {
    throw new ValidationError("Cannot pair a transaction with itself", {
      code: "INVALID_TRANSFER_PAIR",
    });
  }

  let explicitFeeMinor: bigint | null | undefined = undefined;
  if (options.feeMinor !== undefined) {
    if (options.feeMinor === null) {
      explicitFeeMinor = null;
    } else {
      const checked = assertPgBigInt(options.feeMinor, "transfer feeMinor");
      if (checked < 0n) {
        throw new ValidationError("Transfer feeMinor cannot be negative", {
          code: "INVALID_FEE_MINOR",
        });
      }
      explicitFeeMinor = checked;
    }
  }

  const client = getQueryClient(tx);

  // Pre-read scope ids without row locks so advisory lock is ALWAYS acquired before FOR UPDATE
  const preRes = await client.query(
    `SELECT id, workspace_id, scope_id
     FROM public.transactions
     WHERE id = ANY($1::uuid[])`,
    [[left, right]],
  );
  if (preRes.rows.length !== 2) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const preA = preRes.rows[0] as {
    id: string;
    workspace_id: string;
    scope_id: string;
  };
  const preB = preRes.rows[1] as {
    id: string;
    workspace_id: string;
    scope_id: string;
  };
  if (
    preA.workspace_id !== preB.workspace_id ||
    preA.scope_id !== preB.scope_id
  ) {
    // Uniform 404 prevents leaking whether a transaction exists in another scope
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeTransfersLock(client, preA.workspace_id, preA.scope_id);

  // Lock both transaction rows in deterministic UUID order (deadlock-free)
  const lockedRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       amount_minor::text AS amount_minor,
       currency,
       base_amount_minor::text AS base_amount_minor,
       base_currency,
       fx_snapshot_id,
       status,
       posting_kind,
       owner_transfer
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [preA.workspace_id, preA.scope_id, [left, right]],
  );
  if (lockedRes.rows.length !== 2) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  type LockedLeg = {
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    account_id: string;
    amount_minor: string;
    currency: string;
    base_amount_minor: string | null;
    base_currency: string | null;
    fx_snapshot_id: string | null;
    status: "posted" | "voided";
    posting_kind: "ordinary" | "balance_adjustment";
    owner_transfer: boolean;
  };

  const legA = lockedRes.rows[0] as unknown as LockedLeg;
  const legB = lockedRes.rows[1] as unknown as LockedLeg;

  if (
    legA.posting_kind === "balance_adjustment" ||
    legB.posting_kind === "balance_adjustment"
  ) {
    throw new ValidationError(
      "Balance adjustment transactions cannot be paired as transfers",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }

  if (legA.owner_transfer || legB.owner_transfer) {
    throw new ConflictError(
      "Transactions marked as owner transfers cannot be paired as internal transfers",
      { code: "OWNER_TRANSFER_CONFLICT" },
    );
  }

  if (legA.status === "voided" || legB.status === "voided") {
    throw new ConflictError("Cannot pair a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  if (legA.account_id === legB.account_id) {
    throw new ValidationError(
      "Internal transfers must connect two distinct accounts",
      { code: "SAME_ACCOUNT_TRANSFER" },
    );
  }

  const amountA = assertPgBigInt(BigInt(legA.amount_minor), "amount_minor");
  const amountB = assertPgBigInt(BigInt(legB.amount_minor), "amount_minor");

  if (
    amountA === 0n ||
    amountB === 0n ||
    (amountA < 0n && amountB < 0n) ||
    (amountA > 0n && amountB > 0n)
  ) {
    throw new ValidationError(
      "Transfer legs must have strictly opposite non-zero signs",
      { code: "INVALID_TRANSFER_PAIR" },
    );
  }

  // Canonical orientation: outflow (< 0n) is ALWAYS left_transaction_id, inflow (> 0n) is right_transaction_id
  const outflow = amountA < 0n ? legA : legB;
  const inflow = amountA > 0n ? legA : legB;
  const outflowMinor = amountA < 0n ? amountA : amountB;
  const inflowMinor = amountA > 0n ? amountA : amountB;

  const activePairsRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status IN ('proposed', 'confirmed')
       AND (
         left_transaction_id IN ($3::uuid, $4::uuid)
         OR right_transaction_id IN ($3::uuid, $4::uuid)
       )
     ORDER BY id ASC
     FOR UPDATE`,
    [outflow.workspace_id, outflow.scope_id, outflow.id, inflow.id],
  );
  const activePairs = activePairsRes.rows as unknown as TransferPairDbRow[];

  let exactMatchRow: TransferPairDbRow | null = null;
  const competingProposedIds: Id[] = [];

  for (const existing of activePairs) {
    const isSameExactPair =
      (existing.left_transaction_id === outflow.id &&
        existing.right_transaction_id === inflow.id) ||
      (existing.left_transaction_id === inflow.id &&
        existing.right_transaction_id === outflow.id);
    if (isSameExactPair) {
      exactMatchRow = existing;
      continue;
    }
    if (existing.status === "confirmed") {
      throw new ConflictError(
        "One or both transactions are already confirmed in another transfer pair",
        { code: "TRANSFER_ALREADY_PAIRED" },
      );
    }
    if (existing.status === "proposed") {
      competingProposedIds.push(existing.id);
    }
  }

  // Reject pairing into a confirmed transfer if either leg is allocated in asset_cost_parts
  const linkedAssetPartsRes = await client.query(
    `SELECT transaction_id
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [outflow.workspace_id, outflow.scope_id, [outflow.id, inflow.id]],
  );
  if (linkedAssetPartsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg has asset cost allocations; unlink asset costs first",
      {
        code: "LINKED_ASSET_COST_PART",
        details: {
          transactionId: (
            linkedAssetPartsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedRentReceiptsRes = await client.query(
    `SELECT transaction_id
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [outflow.workspace_id, outflow.scope_id, [outflow.id, inflow.id]],
  );
  if (linkedRentReceiptsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is linked to a rent receipt",
      {
        code: "LINKED_RENT_RECEIPT",
        details: {
          transactionId: (
            linkedRentReceiptsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedRentalDepositsRes = await client.query(
    `SELECT transaction_id
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [outflow.workspace_id, outflow.scope_id, [outflow.id, inflow.id]],
  );
  if (linkedRentalDepositsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is linked to a rental deposit",
      {
        code: "LINKED_RENTAL_DEPOSIT",
        details: {
          transactionId: (
            linkedRentalDepositsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedReservePaymentsRes = await client.query(
    `SELECT transaction_id
     FROM public.reserve_payments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [outflow.workspace_id, outflow.scope_id, [outflow.id, inflow.id]],
  );
  if (linkedReservePaymentsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is allocated to a business reserve payment",
      {
        code: "LINKED_RESERVE_PAYMENT",
        details: {
          transactionId: (
            linkedReservePaymentsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedBusinessCostsRes = await client.query(
    `SELECT transaction_id
     FROM public.business_cost_allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [outflow.workspace_id, outflow.scope_id, [outflow.id, inflow.id]],
  );
  if (linkedBusinessCostsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is allocated to a business cost",
      {
        code: "LINKED_BUSINESS_COST_ALLOCATION",
        details: {
          transactionId: (
            linkedBusinessCostsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  // Dismiss any competing proposals involving either leg before confirming explicit user choice
  if (competingProposedIds.length > 0) {
    await client.query(
      `UPDATE public.transfer_pairs
       SET status = 'rejected',
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])`,
      [outflow.workspace_id, outflow.scope_id, competingProposedIds],
    );
  }

  const inferFeeMinorInBaseCurrency = async (): Promise<bigint | null> => {
    const wsRes = await client.query(
      `SELECT base_currency
       FROM public.workspaces
       WHERE id = $1::uuid
       LIMIT 1`,
      [outflow.workspace_id],
    );
    const wsBaseRaw = wsRes.rows[0]?.base_currency;
    if (typeof wsBaseRaw !== "string") {
      throw new NotFoundError("Workspace not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    const workspaceBaseCurrency = normalizeCurrency(wsBaseRaw);
    const outCcy = normalizeCurrency(outflow.currency);
    const inCcy = normalizeCurrency(inflow.currency);

    if (outCcy === inCcy) {
      const feeAccountMinor = -outflowMinor - inflowMinor;
      if (feeAccountMinor <= 0n) {
        return null;
      }
      if (outCcy === workspaceBaseCurrency) {
        return assertPgBigInt(feeAccountMinor, "transfer fee_minor");
      }
      let fxSnapshot: FrozenFxSnapshotRate | null = null;
      if (outflow.fx_snapshot_id !== null) {
        const snapRes = await client.query(
          `SELECT
             from_currency,
             to_currency,
             rate_n::text AS rate_n,
             rate_d::text AS rate_d
           FROM public.fx_snapshots
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [outflow.workspace_id, outflow.scope_id, outflow.fx_snapshot_id],
        );
        const snap = snapRes.rows[0] as
          | {
              from_currency: string;
              to_currency: string;
              rate_n: string;
              rate_d: string;
            }
          | undefined;
        if (snap) {
          fxSnapshot = {
            fromCurrency: normalizeCurrency(snap.from_currency),
            toCurrency: normalizeCurrency(snap.to_currency),
            rateN: BigInt(snap.rate_n),
            rateD: BigInt(snap.rate_d),
          };
        }
      }
      const feeBaseMinor = convertAccountFeeToBaseMinor({
        feeAccountMinor,
        accountCurrency: outCcy,
        workspaceBaseCurrency,
        fxSnapshot,
      });
      if (feeBaseMinor === null) {
        throw new ValidationError(
          `Cannot infer workspace base currency (${workspaceBaseCurrency}) transfer fee for ${outCcy} transfer without a frozen FX snapshot on the outflow transaction`,
          { code: "MISSING_BASE_FX" },
        );
      }
      return feeBaseMinor;
    }

    if (
      outflow.base_amount_minor !== null &&
      inflow.base_amount_minor !== null &&
      outflow.base_currency !== null &&
      inflow.base_currency !== null &&
      normalizeCurrency(outflow.base_currency) === workspaceBaseCurrency &&
      normalizeCurrency(inflow.base_currency) === workspaceBaseCurrency
    ) {
      const outBaseAbs = -BigInt(outflow.base_amount_minor);
      const inBase = BigInt(inflow.base_amount_minor);
      return outBaseAbs > inBase ? outBaseAbs - inBase : null;
    }
    throw new ValidationError(
      `Cannot infer workspace base currency (${workspaceBaseCurrency}) fee for cross-currency transfer without frozen base amounts on both legs`,
      { code: "MISSING_BASE_FX" },
    );
  };

  if (exactMatchRow !== null) {
    const currentFee =
      exactMatchRow.fee_minor !== null ? BigInt(exactMatchRow.fee_minor) : null;
    const nextFee =
      explicitFeeMinor !== undefined ? explicitFeeMinor : currentFee;

    if (exactMatchRow.status === "confirmed" && nextFee === currentFee) {
      return mapTransferPairRow(exactMatchRow);
    }

    const updatedRes = await client.query(
      `UPDATE public.transfer_pairs
       SET status = 'confirmed',
           fee_minor = $4::bigint,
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
         left_transaction_id,
         right_transaction_id,
         status,
         fee_minor::text AS fee_minor,
         created_at,
         revision::text AS revision`,
      [
        outflow.workspace_id,
        outflow.scope_id,
        exactMatchRow.id,
        nextFee !== null ? nextFee.toString(10) : null,
      ],
    );
    return mapTransferPairRow(updatedRes.rows[0] as unknown as TransferPairDbRow);
  }

  const finalFee =
    explicitFeeMinor !== undefined
      ? explicitFeeMinor
      : await inferFeeMinorInBaseCurrency();

  const insertedRes = await client.query(
    `INSERT INTO public.transfer_pairs (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       'confirmed',
       $7::bigint
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision`,
    [
      outflow.workspace_id,
      outflow.scope_id,
      outflow.owner_user_id,
      outflow.visibility,
      outflow.id,
      inflow.id,
      finalFee !== null ? finalFee.toString(10) : null,
    ],
  );
  return mapTransferPairRow(insertedRes.rows[0] as unknown as TransferPairDbRow);
}

/**
 * Explicitly pairs two opposite-sign transactions in the same scope as a
 * confirmed internal transfer.
 */
export async function pair(
  tx: LedgerTx,
  left: Id,
  right: Id,
  options: PairTransferOptions = {},
): Promise<void> {
  await pairDetailed(tx, left, right, options);
}

/**
 * Confirms an existing `proposed` transfer pair (e.g., ambiguous, FX, or fee-bearing).
 */
export async function confirmTransferPair(
  tx: LedgerTx,
  pairId: Id,
  options: ConfirmTransferPairOptions = {},
): Promise<TransferPairRecord> {
  if (!isUuid(pairId)) {
    throw new ValidationError("Invalid transfer pair id: expected UUID", {
      code: "INVALID_TRANSFER_PAIR_ID",
    });
  }

  let explicitFeeMinor: bigint | null | undefined = undefined;
  if (options.feeMinor !== undefined) {
    if (options.feeMinor === null) {
      explicitFeeMinor = null;
    } else {
      const checked = assertPgBigInt(options.feeMinor, "transfer feeMinor");
      if (checked < 0n) {
        throw new ValidationError("Transfer feeMinor cannot be negative", {
          code: "INVALID_FEE_MINOR",
        });
      }
      explicitFeeMinor = checked;
    }
  }

  const client = getQueryClient(tx);

  const preRes = await client.query(
    `SELECT id, workspace_id, scope_id, left_transaction_id, right_transaction_id
     FROM public.transfer_pairs
     WHERE id = $1::uuid
     LIMIT 1`,
    [pairId],
  );
  const pre = preRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        left_transaction_id: string;
        right_transaction_id: string;
      }
    | undefined;
  if (!pre) {
    throw new NotFoundError("Transfer pair not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeTransfersLock(client, pre.workspace_id, pre.scope_id);

  // Strict global lock hierarchy: acquire transactions (UUID ASC) BEFORE transfer_pairs FOR UPDATE
  const legsRes = await client.query(
    `SELECT id, status, posting_kind, owner_transfer
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC
     FOR SHARE`,
    [
      pre.workspace_id,
      pre.scope_id,
      [pre.left_transaction_id, pre.right_transaction_id],
    ],
  );
  if (legsRes.rows.length !== 2) {
    throw new NotFoundError(
      "Transfer leg transaction not found in active scope",
      {
        code: "NOT_FOUND",
      },
    );
  }

  const lockedRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [pre.workspace_id, pre.scope_id, pairId],
  );
  const current = lockedRes.rows[0] as unknown as TransferPairDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Transfer pair not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    options.expectedRevision !== undefined &&
    BigInt(current.revision) !== options.expectedRevision
  ) {
    throw new ConflictError("Transfer pair was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: options.expectedRevision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  if (current.status === "rejected") {
    throw new ConflictError(
      "Cannot confirm a rejected transfer pair; pair the transactions again",
      { code: "TRANSFER_PAIR_REJECTED" },
    );
  }

  // Verify both underlying transactions remain posted, ordinary, and not owner transfers
  for (const leg of legsRes.rows as Array<{
    id: string;
    status: string;
    posting_kind: "ordinary" | "balance_adjustment";
    owner_transfer: boolean;
  }>) {
    if (leg.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Balance adjustment transactions cannot participate in transfer pairs",
        { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
      );
    }
    if (leg.owner_transfer) {
      throw new ConflictError(
        "Transactions marked as owner transfers cannot be paired as internal transfers",
        { code: "OWNER_TRANSFER_CONFLICT" },
      );
    }
    if (leg.status === "voided") {
      throw new ConflictError(
        "Cannot confirm a transfer pair with a voided transaction",
        {
          code: "TRANSACTION_VOIDED",
        },
      );
    }
  }

  // Reject confirming a transfer pair if either leg is referenced in asset_cost_parts
  const linkedAssetPartsRes = await client.query(
    `SELECT transaction_id
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [
      current.workspace_id,
      current.scope_id,
      [current.left_transaction_id, current.right_transaction_id],
    ],
  );
  if (linkedAssetPartsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg has asset cost allocations; unlink asset costs first",
      {
        code: "LINKED_ASSET_COST_PART",
        details: {
          transactionId: (
            linkedAssetPartsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedRentReceiptsRes = await client.query(
    `SELECT transaction_id
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [
      current.workspace_id,
      current.scope_id,
      [current.left_transaction_id, current.right_transaction_id],
    ],
  );
  if (linkedRentReceiptsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is linked to a rent receipt",
      {
        code: "LINKED_RENT_RECEIPT",
        details: {
          transactionId: (
            linkedRentReceiptsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedRentalDepositsRes = await client.query(
    `SELECT transaction_id
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [
      current.workspace_id,
      current.scope_id,
      [current.left_transaction_id, current.right_transaction_id],
    ],
  );
  if (linkedRentalDepositsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is linked to a rental deposit",
      {
        code: "LINKED_RENTAL_DEPOSIT",
        details: {
          transactionId: (
            linkedRentalDepositsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedReservePaymentsRes = await client.query(
    `SELECT transaction_id
     FROM public.reserve_payments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [
      current.workspace_id,
      current.scope_id,
      [current.left_transaction_id, current.right_transaction_id],
    ],
  );
  if (linkedReservePaymentsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is allocated to a business reserve payment",
      {
        code: "LINKED_RESERVE_PAYMENT",
        details: {
          transactionId: (
            linkedReservePaymentsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const linkedBusinessCostsRes = await client.query(
    `SELECT transaction_id
     FROM public.business_cost_allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = ANY($3::uuid[])
     LIMIT 1`,
    [
      current.workspace_id,
      current.scope_id,
      [current.left_transaction_id, current.right_transaction_id],
    ],
  );
  if (linkedBusinessCostsRes.rows.length > 0) {
    throw new ConflictError(
      "Cannot confirm a transfer pair while a transaction leg is allocated to a business cost",
      {
        code: "LINKED_BUSINESS_COST_ALLOCATION",
        details: {
          transactionId: (
            linkedBusinessCostsRes.rows[0] as { transaction_id: string }
          ).transaction_id,
        },
      },
    );
  }

  const currentFee =
    current.fee_minor !== null ? BigInt(current.fee_minor) : null;
  const nextFee =
    explicitFeeMinor !== undefined ? explicitFeeMinor : currentFee;

  if (current.status === "confirmed" && nextFee === currentFee) {
    return mapTransferPairRow(current);
  }

  const updatedRes = await client.query(
    `UPDATE public.transfer_pairs
     SET status = 'confirmed',
         fee_minor = $4::bigint,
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
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision`,
    [
      current.workspace_id,
      current.scope_id,
      current.id,
      nextFee !== null ? nextFee.toString(10) : null,
    ],
  );
  return mapTransferPairRow(updatedRes.rows[0] as unknown as TransferPairDbRow);
}

/**
 * Unpairs a `confirmed` transfer or rejects a `proposed` transfer by setting
 * `status = 'rejected'`. Immediately restores spending/income statistics for
 * both legs and prevents automatic re-proposal of the exact same pair.
 */
export async function unpairTransfer(
  tx: LedgerTx,
  pairId: Id,
  options: UnpairTransferOptions = {},
): Promise<TransferPairRecord> {
  if (!isUuid(pairId)) {
    throw new ValidationError("Invalid transfer pair id: expected UUID", {
      code: "INVALID_TRANSFER_PAIR_ID",
    });
  }

  const client = getQueryClient(tx);

  const preRes = await client.query(
    `SELECT id, workspace_id, scope_id, left_transaction_id, right_transaction_id
     FROM public.transfer_pairs
     WHERE id = $1::uuid
     LIMIT 1`,
    [pairId],
  );
  const pre = preRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        left_transaction_id: string;
        right_transaction_id: string;
      }
    | undefined;
  if (!pre) {
    throw new NotFoundError("Transfer pair not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeTransfersLock(client, pre.workspace_id, pre.scope_id);

  // Strict global lock hierarchy: acquire transactions (UUID ASC) BEFORE transfer_pairs FOR UPDATE
  await client.query(
    `SELECT id
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])
     ORDER BY id ASC
     FOR SHARE`,
    [
      pre.workspace_id,
      pre.scope_id,
      [pre.left_transaction_id, pre.right_transaction_id],
    ],
  );

  const lockedRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [pre.workspace_id, pre.scope_id, pairId],
  );
  const current = lockedRes.rows[0] as unknown as TransferPairDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Transfer pair not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    options.expectedRevision !== undefined &&
    BigInt(current.revision) !== options.expectedRevision
  ) {
    throw new ConflictError("Transfer pair was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: options.expectedRevision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  if (current.status === "rejected") {
    return mapTransferPairRow(current);
  }

  const updatedRes = await client.query(
    `UPDATE public.transfer_pairs
     SET status = 'rejected',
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
       left_transaction_id,
       right_transaction_id,
       status,
       fee_minor::text AS fee_minor,
       created_at,
       revision::text AS revision`,
    [current.workspace_id, current.scope_id, current.id],
  );
  return mapTransferPairRow(updatedRes.rows[0] as unknown as TransferPairDbRow);
}

/**
 * Computes exact `bigint` cashflow statistics (in base currency minor units)
 * over visible `posted` transactions, excluding legs of `confirmed` internal
 * transfers (while accounting for any confirmed `fee_minor`). Unpaired or
 * `proposed` pairs remain included in spending/income statistics until confirmed.
 */
export async function summarizeCashflow(
  tx: LedgerTx,
  options: CashflowSummaryOptions = {},
): Promise<CashflowSummary> {
  if (options.scopeId !== undefined && !isUuid(options.scopeId)) {
    throw new ValidationError("Invalid scopeId: expected UUID", {
      code: "INVALID_SCOPE",
    });
  }
  if (options.accountId !== undefined && !isUuid(options.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const fromDay = options.from ? assertIsoDay(options.from) : null;
  const toDay = options.to ? assertIsoDay(options.to) : null;
  if (fromDay !== null && toDay !== null && fromDay > toDay) {
    throw new ValidationError("Invalid date range: from must be <= to", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const client = getQueryClient(tx);

  const flowRes = await client.query(
    `SELECT
       COALESCE(
         SUM(
           CASE
             WHEN COALESCE(t.base_amount_minor, t.amount_minor) < 0
             THEN -COALESCE(t.base_amount_minor, t.amount_minor)
             ELSE 0
           END
         ),
         0
       )::text AS raw_spending,
       COALESCE(
         SUM(
           CASE
             WHEN COALESCE(t.base_amount_minor, t.amount_minor) > 0
             THEN COALESCE(t.base_amount_minor, t.amount_minor)
             ELSE 0
           END
         ),
         0
       )::text AS income
     FROM public.transactions AS t
     WHERE t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND ($1::uuid IS NULL OR t.scope_id = $1::uuid)
       AND ($2::uuid IS NULL OR t.account_id = $2::uuid)
       AND ($3::date IS NULL OR t.booked_on >= $3::date)
       AND ($4::date IS NULL OR t.booked_on <= $4::date)
       AND NOT EXISTS (
         SELECT 1
         FROM public.transfer_pairs AS tp
         JOIN public.transactions AS lt
           ON lt.workspace_id = tp.workspace_id
          AND lt.scope_id = tp.scope_id
          AND lt.id = tp.left_transaction_id
          AND lt.status = 'posted'
         JOIN public.transactions AS rt
           ON rt.workspace_id = tp.workspace_id
          AND rt.scope_id = tp.scope_id
          AND rt.id = tp.right_transaction_id
          AND rt.status = 'posted'
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )`,
    [
      options.scopeId ?? null,
      options.accountId ?? null,
      fromDay,
      toDay,
    ],
  );

  const transferRes = await client.query(
    `SELECT
       COALESCE(SUM(COALESCE(tp.fee_minor, 0)), 0)::text AS transfer_fees,
       COALESCE(
         SUM(ABS(COALESCE(lt.base_amount_minor, lt.amount_minor))),
         0
       )::text AS transfer_volume
     FROM public.transfer_pairs AS tp
     JOIN public.transactions AS lt
       ON lt.workspace_id = tp.workspace_id
      AND lt.scope_id = tp.scope_id
      AND lt.id = tp.left_transaction_id
      AND lt.status = 'posted'
     JOIN public.transactions AS rt
       ON rt.workspace_id = tp.workspace_id
      AND rt.scope_id = tp.scope_id
      AND rt.id = tp.right_transaction_id
      AND rt.status = 'posted'
     WHERE tp.status = 'confirmed'
       AND ($1::uuid IS NULL OR tp.scope_id = $1::uuid)
       AND ($2::uuid IS NULL OR lt.account_id = $2::uuid)
       AND ($3::date IS NULL OR lt.booked_on >= $3::date)
       AND ($4::date IS NULL OR lt.booked_on <= $4::date)`,
    [
      options.scopeId ?? null,
      options.accountId ?? null,
      fromDay,
      toDay,
    ],
  );

  const rawSpending = assertPgBigInt(
    BigInt(String(flowRes.rows[0]?.raw_spending ?? "0")),
    "cashflow rawSpending",
  );
  const income = assertPgBigInt(
    BigInt(String(flowRes.rows[0]?.income ?? "0")),
    "cashflow income",
  );
  const transferFees = assertPgBigInt(
    BigInt(String(transferRes.rows[0]?.transfer_fees ?? "0")),
    "cashflow transferFees",
  );
  const transferVolume = assertPgBigInt(
    BigInt(String(transferRes.rows[0]?.transfer_volume ?? "0")),
    "cashflow transferVolume",
  );
  const spending = assertPgBigInt(
    rawSpending + transferFees,
    "cashflow spending",
  );
  const net = assertPgBigInt(income - spending, "cashflow net");

  return {
    spending,
    income,
    net,
    transferFees,
    transferVolume,
  };
}
