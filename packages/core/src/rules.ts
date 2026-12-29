import RE2 from "re2";
import {
  type CategoryKind,
  isCategoryKind,
  type LedgerTx,
} from "./ledger.js";
import type { SqlQueryClient } from "./modules.js";
import { assertPgBigInt } from "./money.js";
import type { BankRow } from "./ports.js";
import { normalizeFingerprintText } from "./reconcile.js";
import {
  type CategoryRecord,
  type LearnOptions,
  type LearnPreview,
  type LearnResult,
  MAX_RULE_REGEX_LENGTH,
  MAX_TAGS_PER_TRANSACTION,
  type PackExpenseExclusionReason,
  type PackRule,
  type PreviewLearnOptions,
  RULE_REGEX_FIELDS,
  type Rule,
  type RuleClassificationOrigin,
  type RuleFilters,
  type RulePack,
  type RulePackEntryState,
  type RulePackOrigin,
  type RuleRecord,
  type RuleRegexField,
  type SerializedRuleFilters,
  type TagRecord,
  type TransactionTagSummary,
  type TrialPackResult,
} from "./rules-types.js";
import {
  ConflictError,
  type Id,
  isUuid,
  NotFoundError,
  type Scope,
  ValidationError,
  type Visibility,
} from "./types.js";

export * from "./rules-types.js";

const RULE_REGEX_FIELD_SET: ReadonlySet<string> = new Set(RULE_REGEX_FIELDS);
const TEXT_ENCODER = new TextEncoder();
const PG_INT32_MIN = -2_147_483_648;
const PG_INT32_MAX = 2_147_483_647;
const DEFAULT_RULE_PRIORITY = 100;
const MAX_RE2_CACHE_SIZE = 512;
const LEARN_PREVIEW_DEFAULT_BATCH_SIZE = 1000;
const LEARN_PREVIEW_DEFAULT_MAX_SCAN_ROWS = 20_000;
const compiledRe2Cache = new Map<string, RE2>();

interface CategoryDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parent_category_id: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface TagDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly color: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface RuleDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly priority: number;
  readonly name: string;
  readonly filters: unknown;
  readonly category_id: string;
  readonly enabled: boolean;
  readonly source_fingerprint: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
  readonly rpe_pack_id?: string | null;
  readonly rpe_pack_version?: string | null;
  readonly rpe_rule_key?: string | null;
  readonly rpe_category_key?: string | null;
  readonly rpe_state?: RulePackEntryState | null;
}

interface LearnTxRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly category_id: string | null;
  readonly status: "posted" | "voided";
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

async function acquireScopeAdvisoryLock(
  client: SqlQueryClient,
  domain: "categories" | "tags" | "rules" | "budgets",
  workspaceId: Id,
  scopeId: Id,
): Promise<void> {
  await client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:' || $1::text || ':' || $2::text || ':' || $3::text, 0)
     )`,
    [domain, workspaceId.toLowerCase(), scopeId.toLowerCase()],
  );
}

function mapCategoryRow(row: CategoryDbRow): CategoryRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    kind: row.kind,
    parentCategoryId: row.parent_category_id,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function mapTagRow(row: TagDbRow): TagRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    color: row.color,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function mapRuleRow(row: RuleDbRow): RuleRecord {
  const pack: RulePackOrigin | null =
    typeof row.rpe_pack_id === "string" &&
    typeof row.rpe_pack_version === "string" &&
    typeof row.rpe_rule_key === "string" &&
    typeof row.rpe_category_key === "string" &&
    (row.rpe_state === "active" ||
      row.rpe_state === "disabled" ||
      row.rpe_state === "detached")
      ? {
          packId: row.rpe_pack_id,
          packVersion: row.rpe_pack_version,
          ruleKey: row.rpe_rule_key,
          categoryKey: row.rpe_category_key,
          state: row.rpe_state,
        }
      : null;
  const origin: "user" | "pack" =
    pack !== null && pack.state === "active" ? "pack" : "user";
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    priority: Number(row.priority),
    name: row.name,
    filters: deserializeRuleFilters(row.filters),
    category: row.category_id,
    enabled: Boolean(row.enabled),
    sourceFingerprint: row.source_fingerprint,
    origin,
    pack,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

/**
 * Compiles a regular expression using the linear-time Google RE2 engine.
 * Rejects patterns exceeding `MAX_RULE_REGEX_LENGTH` (256 chars), empty patterns,
 * NUL bytes, and unsupported PCRE constructs (lookarounds, backreferences, etc.)
 * with HTTP 422 `ValidationError` (`code: "INVALID_RULE_REGEX"`).
 */
export function compileRuleRegex(pattern: string): RE2 {
  if (typeof pattern !== "string") {
    throw new ValidationError("Rule regex must be a string", {
      code: "INVALID_RULE_REGEX",
    });
  }
  if (pattern.length === 0) {
    throw new ValidationError("Rule regex must not be empty", {
      code: "INVALID_RULE_REGEX",
    });
  }
  if (pattern.length > MAX_RULE_REGEX_LENGTH) {
    throw new ValidationError(
      `Rule regex must be at most ${MAX_RULE_REGEX_LENGTH} characters`,
      {
        code: "INVALID_RULE_REGEX",
        details: {
          maxLength: MAX_RULE_REGEX_LENGTH,
          actualLength: pattern.length,
        },
      },
    );
  }
  if (pattern.includes("\0")) {
    throw new ValidationError("Rule regex must not contain NUL bytes", {
      code: "INVALID_RULE_REGEX",
    });
  }
  const cached = compiledRe2Cache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  try {
    // Compiled strictly with "iu" (no "g"/"y"), so `.test()` is completely stateless and safe to cache
    const compiled = new RE2(pattern, "iu");
    if (compiledRe2Cache.size >= MAX_RE2_CACHE_SIZE) {
      const oldestKey = compiledRe2Cache.keys().next().value;
      if (oldestKey !== undefined) {
        compiledRe2Cache.delete(oldestKey);
      }
    }
    compiledRe2Cache.set(pattern, compiled);
    return compiled;
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Invalid RE2 syntax";
    throw new ValidationError(
      `Unsupported or invalid RE2 regular expression: ${reason}`,
      {
        code: "INVALID_RULE_REGEX",
        details: { reason },
        cause: err,
      },
    );
  }
}

export function validateRuleFilters(
  filters: RuleFilters,
  options: { readonly allowEmpty?: boolean } = {},
): RuleFilters {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) {
    throw new ValidationError("Rule filters must be an object", {
      code: "INVALID_RULE_FILTERS",
    });
  }

  let payee: string | undefined;
  if (filters.payee !== undefined && filters.payee !== null) {
    if (typeof filters.payee !== "string") {
      throw new ValidationError("Rule filter payee must be a string", {
        code: "INVALID_RULE_FILTERS",
      });
    }
    const trimmed = filters.payee.trim();
    if (trimmed.length === 0 || trimmed.length > 240) {
      throw new ValidationError(
        "Rule filter payee must be between 1 and 240 characters",
        { code: "INVALID_RULE_FILTERS" },
      );
    }
    if (normalizeFingerprintText(trimmed).length === 0) {
      throw new ValidationError(
        "Rule filter payee must contain at least one alphanumeric character",
        { code: "INVALID_RULE_FILTERS" },
      );
    }
    payee = trimmed;
  }

  let title: string | undefined;
  if (filters.title !== undefined && filters.title !== null) {
    if (typeof filters.title !== "string") {
      throw new ValidationError("Rule filter title must be a string", {
        code: "INVALID_RULE_FILTERS",
      });
    }
    const trimmed = filters.title.trim();
    if (trimmed.length === 0 || trimmed.length > 512) {
      throw new ValidationError(
        "Rule filter title must be between 1 and 512 characters",
        { code: "INVALID_RULE_FILTERS" },
      );
    }
    if (normalizeFingerprintText(trimmed).length === 0) {
      throw new ValidationError(
        "Rule filter title must contain at least one alphanumeric character",
        { code: "INVALID_RULE_FILTERS" },
      );
    }
    title = trimmed;
  }

  let accountId: Id | undefined;
  if (filters.accountId !== undefined && filters.accountId !== null) {
    if (!isUuid(filters.accountId)) {
      throw new ValidationError("Rule filter accountId must be a valid UUID", {
        code: "INVALID_ACCOUNT_ID",
      });
    }
    accountId = filters.accountId.toLowerCase();
  }

  let minAmountMinor: bigint | undefined;
  if (filters.minAmountMinor !== undefined && filters.minAmountMinor !== null) {
    minAmountMinor = assertPgBigInt(
      filters.minAmountMinor,
      "rules.filters.minAmountMinor",
    );
  }

  let maxAmountMinor: bigint | undefined;
  if (filters.maxAmountMinor !== undefined && filters.maxAmountMinor !== null) {
    maxAmountMinor = assertPgBigInt(
      filters.maxAmountMinor,
      "rules.filters.maxAmountMinor",
    );
  }

  if (
    minAmountMinor !== undefined &&
    maxAmountMinor !== undefined &&
    minAmountMinor > maxAmountMinor
  ) {
    throw new ValidationError(
      "Rule filter minAmountMinor must be <= maxAmountMinor",
      { code: "INVALID_AMOUNT_RANGE" },
    );
  }

  let regex: string | undefined;
  if (filters.regex !== undefined && filters.regex !== null) {
    compileRuleRegex(filters.regex);
    regex = filters.regex;
  }

  let regexField: RuleRegexField | undefined;
  if (filters.regexField !== undefined && filters.regexField !== null) {
    if (!RULE_REGEX_FIELD_SET.has(filters.regexField)) {
      throw new ValidationError(
        `Invalid regexField: expected one of ${RULE_REGEX_FIELDS.join(", ")}`,
        { code: "INVALID_RULE_FILTERS" },
      );
    }
    if (regex !== undefined) {
      regexField = filters.regexField;
    }
  } else if (regex !== undefined) {
    regexField = "both";
  }

  const hasAnyCriterion =
    payee !== undefined ||
    title !== undefined ||
    accountId !== undefined ||
    minAmountMinor !== undefined ||
    maxAmountMinor !== undefined ||
    regex !== undefined;

  if (!hasAnyCriterion && !options.allowEmpty) {
    throw new ValidationError(
      "Rule filters must specify at least one condition",
      { code: "EMPTY_RULE_FILTERS" },
    );
  }

  return {
    ...(payee !== undefined ? { payee } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(minAmountMinor !== undefined ? { minAmountMinor } : {}),
    ...(maxAmountMinor !== undefined ? { maxAmountMinor } : {}),
    ...(regex !== undefined ? { regex } : {}),
    ...(regexField !== undefined ? { regexField } : {}),
  };
}

export function serializeRuleFilters(
  filters: RuleFilters,
): SerializedRuleFilters {
  const normalized = validateRuleFilters(filters);
  return {
    ...(normalized.payee !== undefined && normalized.payee !== null
      ? { payee: normalized.payee }
      : {}),
    ...(normalized.title !== undefined && normalized.title !== null
      ? { title: normalized.title }
      : {}),
    ...(normalized.accountId !== undefined && normalized.accountId !== null
      ? { accountId: normalized.accountId }
      : {}),
    ...(normalized.minAmountMinor !== undefined &&
    normalized.minAmountMinor !== null
      ? { minAmountMinor: normalized.minAmountMinor.toString(10) }
      : {}),
    ...(normalized.maxAmountMinor !== undefined &&
    normalized.maxAmountMinor !== null
      ? { maxAmountMinor: normalized.maxAmountMinor.toString(10) }
      : {}),
    ...(normalized.regex !== undefined && normalized.regex !== null
      ? { regex: normalized.regex }
      : {}),
    ...(normalized.regexField !== undefined && normalized.regexField !== null
      ? { regexField: normalized.regexField }
      : {}),
  };
}

export function deserializeRuleFilters(raw: unknown): RuleFilters {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const filters: {
    payee?: string;
    title?: string;
    accountId?: Id;
    minAmountMinor?: bigint;
    maxAmountMinor?: bigint;
    regex?: string;
    regexField?: RuleRegexField;
  } = {};

  if (typeof obj.payee === "string" && obj.payee.trim().length > 0) {
    filters.payee = obj.payee.trim();
  }
  if (typeof obj.title === "string" && obj.title.trim().length > 0) {
    filters.title = obj.title.trim();
  }
  if (typeof obj.accountId === "string" && isUuid(obj.accountId)) {
    filters.accountId = obj.accountId.toLowerCase();
  }
  if (typeof obj.minAmountMinor === "string" && /^-?\d+$/.test(obj.minAmountMinor)) {
    filters.minAmountMinor = assertPgBigInt(
      BigInt(obj.minAmountMinor),
      "rules.filters.minAmountMinor",
    );
  } else if (typeof obj.minAmountMinor === "bigint") {
    filters.minAmountMinor = assertPgBigInt(
      obj.minAmountMinor,
      "rules.filters.minAmountMinor",
    );
  }
  if (typeof obj.maxAmountMinor === "string" && /^-?\d+$/.test(obj.maxAmountMinor)) {
    filters.maxAmountMinor = assertPgBigInt(
      BigInt(obj.maxAmountMinor),
      "rules.filters.maxAmountMinor",
    );
  } else if (typeof obj.maxAmountMinor === "bigint") {
    filters.maxAmountMinor = assertPgBigInt(
      obj.maxAmountMinor,
      "rules.filters.maxAmountMinor",
    );
  }
  if (typeof obj.regex === "string" && obj.regex.length > 0) {
    filters.regex = obj.regex;
  }
  if (
    typeof obj.regexField === "string" &&
    RULE_REGEX_FIELD_SET.has(obj.regexField)
  ) {
    filters.regexField = obj.regexField as RuleRegexField;
  }

  return filters;
}

interface PrecomputedRowMatchContext {
  readonly accountLower: string | null;
  readonly amountMinor: bigint;
  readonly normPayee: string;
  readonly normTitle: string;
  readonly regexPayee: string;
  readonly regexTitle: string;
  readonly regexBoth: string;
  readonly normalizeFilterText: (value: string) => string;
}

const PACK_BANK_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:zakup\s+przy\s+uzyciu\s+karty|zakup\s+w\s+terminalu|zakup\s+w\s+internecie|zakup\s+internetowy|zakup\s+karta|zakup\s+blik)\b\s*/,
  /^(?:platnosc\s+karta\s+(?:platnicza|debetowa|kredytowa)|platnosc\s+karta|platnosc\s+zblizeniowa|platnosc\s+mobilna|platnosc\s+w\s+internecie|platnosc\s+internetowa|platnosc\s+blik\s+w\s+internecie|platnosc\s+blik|platnosc)\b\s*/,
  /^(?:transakcja\s+karta\s+(?:platnicza|debetowa|kredytowa)|transakcja\s+karta|transakcja\s+blik|operacja\s+karta|rozliczenie\s+transakcji|obciazenie\s+rachunku)\b\s*/,
  /^(?:przelew\s+(?:zewnetrzny\s+wychodzacy|zewnetrzny\s+przychodzacy|zewnetrzny|wychodzacy|krajowy|na\s+rachunek|express\s+elixir|express|elixir|natychmiastowy|internetowy|standardowy|zwykly|blik|z\s+konta))\b\s*/,
  /^(?:polecenie\s+zaplaty|zlecenie\s+stale)\b\s*/,
  /^(?:blik\s+platnosc|blik\s+zakup|blik)\b\s*/,
  /^(?:card\s+payment|card\s+purchase|pos\s+purchase)\b\s*/,
  /^(?:nazwa\s+odbiorcy|nazwa\s+nadawcy|dane\s+kontrahenta|tytul\s+transakcji|tytul|opis\s+operacji|opis\s+transakcji|lokalizacja|adres|nr\s+karty|numer\s+karty|nr\s+transakcji)\b\s*/,
];

const PACK_REFUND_RE =
  /\b(?:zwrot|zwroty|refund|refunds|reimbursement|chargeback|storno|anulowanie\s+(?:transakcji|zamowienia|platnosci)|korekta\s+(?:transakcji|rozliczenia|platnosci)|cofniecie\s+(?:transakcji|platnosci))\b/;

const PACK_OWN_TRANSFER_RE =
  /\b(?:przelew\s+wlasny|przelewy\s+wlasne|przelew\s+wewnetrzny|przelewy\s+wewnetrzne|transakcja\s+wlasna|transfer\s+wlasny|own\s+transfer|internal\s+transfer|self\s+transfer|konto\s+wlasne|rachunek\s+wlasny|na\s+rachunek\s+wlasny|z\s+rachunku\s+wlasnego|na\s+konto\s+wlasne|z\s+konta\s+wlasnego|miedzy\s+wlasnymi|miedzy\s+kontami|miedzy\s+rachunkami|konto\s+oszczednosciowe|rachunek\s+oszczednosciowy|cel\s+oszczednosciowy|zalozenie\s+lokaty|otwarcie\s+lokaty|zamkniecie\s+lokaty|przelew\s+na\s+lokate|splata\s+karty\s+kredytowej|splata\s+zadluzenia\s+karty|top\s*up|doladowanie\s+(?:revolut|wise|zen|portfela))\b/;

const PACK_TECHNICAL_OP_RE =
  /\b(?:operacja\s+techniczna|operacje\s+techniczne|zapis\s+techniczny|ksiegowanie\s+techniczne|transakcja\s+techniczna|blokada|zwolnienie\s+blokady|preautoryzacja|preauth|rezerwacja\s+srodkow|zablokowanie\s+srodkow|odblokowanie\s+srodkow|przewalutowanie|wymiana\s+walut|roznice\s+kursowe|roznic\s+kursowych|przeksiegowanie|kapitalizacja\s+odsetek|naliczenie\s+odsetek|saldo\s+poczatkowe|saldo\s+koncowe|wyrownanie\s+salda|operacja\s+odrzucona|transakcja\s+odrzucona|transakcja\s+anulowana|anulacja\s+transakcji|exchanged\s+to|currency\s+exchange|reverted|anulowana|odrzucona)\b/;

/**
 * Normalizes payee/title text exclusively for country rule-pack matching:
 * folds Polish diacritics (including `ł`/`Ł`) and separators via
 * `normalizeFingerprintText`, then strips common bank transaction prefixes.
 * Never alters existing user-rule matching in `classify()`.
 */
export function normalizePackText(value: string): string {
  let current = normalizeFingerprintText(value);
  if (current.length === 0) {
    return "";
  }
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    for (const prefixRe of PACK_BANK_PREFIX_PATTERNS) {
      const next = current.replace(prefixRe, "").trimStart();
      if (next.length < current.length) {
        current = next;
        changed = true;
      }
    }
  }
  return current.trim();
}

function assertValidBankRow(row: BankRow): {
  readonly rawPayee: string;
  readonly rawTitle: string;
  readonly amountMinor: bigint;
} {
  if (!row || typeof row !== "object" || !row.amount) {
    throw new ValidationError("BankRow with valid amount is required", {
      code: "INVALID_TRANSACTION_ROW",
    });
  }
  return {
    rawPayee: typeof row.payee === "string" ? row.payee.trim() : "",
    rawTitle: typeof row.title === "string" ? row.title.trim() : "",
    amountMinor: assertPgBigInt(row.amount.minor, "row.amount.minor"),
  };
}

/**
 * Classifies why a `BankRow` is ineligible for expense rule-pack classification
 * (positive/zero non-expense amount, refund, own transfer, or technical bank
 * operation), or returns `null` if the row is an eligible expense.
 */
export function getPackExpenseExclusionReason(
  row: BankRow,
): PackExpenseExclusionReason | null {
  const { rawPayee, rawTitle, amountMinor } = assertValidBankRow(row);
  if (amountMinor >= 0n) {
    return "non_expense_amount";
  }
  // Evaluate exclusions prior to prefix stripping so bank markers like
  // "BLOKADA" or "Przelew własny" are always preserved and excluded.
  const combinedRawNorm = [
    normalizeFingerprintText(rawPayee),
    normalizeFingerprintText(rawTitle),
  ]
    .filter((part) => part.length > 0)
    .join(" ");

  if (combinedRawNorm.length > 0) {
    if (PACK_REFUND_RE.test(combinedRawNorm)) {
      return "refund";
    }
    if (PACK_OWN_TRANSFER_RE.test(combinedRawNorm)) {
      return "own_transfer";
    }
    if (PACK_TECHNICAL_OP_RE.test(combinedRawNorm)) {
      return "technical";
    }
  }

  return null;
}

/**
 * Returns `true` when `row` represents a genuine expense eligible for
 * country rule-pack categorization (denominator for `trialPack` and live pack runs).
 */
export function isEligiblePackExpenseRow(row: BankRow): boolean {
  return getPackExpenseExclusionReason(row) === null;
}

function buildRowMatchContext(
  row: BankRow,
  account: Id,
): PrecomputedRowMatchContext {
  const { rawPayee, rawTitle, amountMinor } = assertValidBankRow(row);
  const rawBoth =
    rawPayee && rawTitle ? `${rawPayee} ${rawTitle}` : rawPayee || rawTitle;
  return {
    accountLower: account.toLowerCase(),
    amountMinor,
    normPayee: normalizeFingerprintText(rawPayee),
    normTitle: normalizeFingerprintText(rawTitle),
    regexPayee: rawPayee,
    regexTitle: rawTitle,
    regexBoth: rawBoth,
    normalizeFilterText: normalizeFingerprintText,
  };
}

function buildPackRowMatchContext(
  row: BankRow,
  account: Id | null = null,
): PrecomputedRowMatchContext & { readonly eligible: boolean } {
  const { rawPayee, rawTitle, amountMinor } = assertValidBankRow(row);
  const eligible = getPackExpenseExclusionReason(row) === null;
  const normPayee = normalizePackText(rawPayee);
  const normTitle = normalizePackText(rawTitle);
  const normBoth =
    normPayee && normTitle
      ? `${normPayee} ${normTitle}`
      : normPayee || normTitle;
  return {
    eligible,
    accountLower: account ? account.toLowerCase() : null,
    amountMinor,
    normPayee,
    normTitle,
    regexPayee: normPayee,
    regexTitle: normTitle,
    regexBoth: normBoth,
    normalizeFilterText: normalizePackText,
  };
}

function matchesCompiledRule(
  filters: RuleFilters,
  compiledRegex: RE2 | null,
  ctx: PrecomputedRowMatchContext,
): boolean {
  let hasCondition = false;

  if (filters.payee !== undefined && filters.payee !== null) {
    hasCondition = true;
    const expected = ctx.normalizeFilterText(filters.payee);
    if (expected.length === 0 || !ctx.normPayee.includes(expected)) {
      return false;
    }
  }

  if (filters.title !== undefined && filters.title !== null) {
    hasCondition = true;
    const expected = ctx.normalizeFilterText(filters.title);
    if (expected.length === 0 || !ctx.normTitle.includes(expected)) {
      return false;
    }
  }

  if (filters.accountId !== undefined && filters.accountId !== null) {
    hasCondition = true;
    if (
      ctx.accountLower === null ||
      filters.accountId.toLowerCase() !== ctx.accountLower
    ) {
      return false;
    }
  }

  if (filters.minAmountMinor !== undefined && filters.minAmountMinor !== null) {
    hasCondition = true;
    if (ctx.amountMinor < filters.minAmountMinor) {
      return false;
    }
  }

  if (filters.maxAmountMinor !== undefined && filters.maxAmountMinor !== null) {
    hasCondition = true;
    if (ctx.amountMinor > filters.maxAmountMinor) {
      return false;
    }
  }

  if (compiledRegex !== null) {
    hasCondition = true;
    const targetField: RuleRegexField = filters.regexField ?? "both";
    let matched = false;
    if (targetField === "payee") {
      matched = compiledRegex.test(ctx.regexPayee);
    } else if (targetField === "title") {
      matched = compiledRegex.test(ctx.regexTitle);
    } else {
      matched =
        compiledRegex.test(ctx.regexPayee) ||
        compiledRegex.test(ctx.regexTitle) ||
        compiledRegex.test(ctx.regexBoth);
    }
    if (!matched) {
      return false;
    }
  }

  return hasCondition;
}

interface RuleSortable {
  readonly id: string;
  readonly priority: number;
  readonly filters: RuleFilters;
  readonly enabled?: boolean;
}

interface CompiledRuleEntry<T extends RuleSortable> {
  readonly rule: T;
  readonly filters: RuleFilters;
  readonly compiledRegex: RE2 | null;
}

function compileRuleEntries<T extends RuleSortable>(
  rules: readonly T[],
  options: { readonly allowEmptyFilters: boolean },
): CompiledRuleEntry<T>[] {
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      throw new ValidationError("Rule entry must be an object", {
        code: "INVALID_RULE_FILTERS",
      });
    }
    if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
      throw new ValidationError("Rule id must be a non-empty string", {
        code: "INVALID_RULE_ID",
      });
    }
    if (!Number.isInteger(rule.priority)) {
      throw new ValidationError("Rule priority must be an integer", {
        code: "INVALID_RULE_PRIORITY",
      });
    }
  }

  const enabledRules = rules
    .filter((rule) => rule.enabled !== false)
    .sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      const aId = a.id.toLowerCase();
      const bId = b.id.toLowerCase();
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    });

  return enabledRules.map((rule) => {
    const validated = validateRuleFilters(rule.filters, {
      allowEmpty: options.allowEmptyFilters,
    });
    const compiledRegex =
      validated.regex !== undefined && validated.regex !== null
        ? compileRuleRegex(validated.regex)
        : null;
    return { rule, filters: validated, compiledRegex };
  });
}

function matchPackRowWithCompiledEntries<T extends RuleSortable>(
  ctx: PrecomputedRowMatchContext & { readonly eligible: boolean },
  compiledEntries: readonly CompiledRuleEntry<T>[],
): T | null {
  if (!ctx.eligible) {
    return null;
  }
  for (const entry of compiledEntries) {
    if (matchesCompiledRule(entry.filters, entry.compiledRegex, ctx)) {
      return entry.rule;
    }
  }
  return null;
}

/**
 * Pure country rule-pack matching function without I/O.
 * Shared across `trialPack` previews and live pack-rule classification.
 */
export function classifyPackRules<T extends RuleSortable>(
  row: BankRow,
  rules: readonly T[],
  account: Id | null = null,
): T | null {
  const ctx = buildPackRowMatchContext(row, account);
  if (!Array.isArray(rules) || rules.length === 0) {
    return null;
  }
  const compiledEntries = compileRuleEntries(rules, {
    allowEmptyFilters: false,
  });
  return matchPackRowWithCompiledEntries(ctx, compiledEntries);
}

/**
 * Runs a pure dry-run classification of `rows` against `pack` without I/O.
 * Excludes non-expenses, refunds, own transfers, and technical operations from
 * `eligible` and returns `null` for excluded or unmatched rows in `ruleIds`.
 */
export function trialPack(
  rows: readonly BankRow[],
  pack: RulePack,
): TrialPackResult {
  if (!Array.isArray(rows)) {
    throw new ValidationError("rows must be an array", {
      code: "INVALID_TRANSACTION_ROW",
    });
  }
  if (!pack || typeof pack !== "object" || !Array.isArray(pack.rules)) {
    throw new ValidationError("RulePack with valid rules array is required", {
      code: "INVALID_COUNTRY_PACK",
    });
  }

  const compiledEntries = compileRuleEntries(pack.rules, {
    allowEmptyFilters: false,
  });

  let eligible = 0;
  let matched = 0;
  const ruleIds: (string | null)[] = [];

  for (const row of rows) {
    const ctx = buildPackRowMatchContext(row, null);
    if (!ctx.eligible) {
      ruleIds.push(null);
      continue;
    }
    eligible += 1;
    const hit = matchPackRowWithCompiledEntries(ctx, compiledEntries);
    if (hit !== null) {
      matched += 1;
      ruleIds.push(hit.id);
    } else {
      ruleIds.push(null);
    }
  }

  return { eligible, matched, ruleIds };
}

function isActivePackRule(rule: Rule): boolean {
  if (rule.origin === "pack") {
    return true;
  }
  if (rule.origin === "user") {
    return false;
  }
  return rule.pack?.state === "active";
}

/**
 * Classifies a `BankRow` posted on `account` against `rules` and returns both
 * the winning `categoryId` and `ruleId`, or `null` when unmatched.
 *
 * Strict deterministic precedence:
 * 1. Custom user rules (including detached customized pack rules), ordered by `(priority ASC, id ASC)`.
 * 2. Active country rule-pack rules, ordered by `(priority ASC, id ASC)`, using
 *    pack text normalization and expense-only exclusions.
 *
 * A custom user rule ALWAYS beats an active country-pack rule regardless of
 * numeric priority values.
 */
export function classifyWithOrigin(
  row: BankRow,
  account: Id,
  rules: readonly Rule[],
): RuleClassificationOrigin | null {
  assertValidBankRow(row);
  if (!Array.isArray(rules) || rules.length === 0) {
    return null;
  }

  // Validate/compile RE2 patterns for all enabled rules upfront so unsupported
  // PCRE syntax always surfaces deterministically as 422 INVALID_RULE_REGEX.
  const compiledEntries = compileRuleEntries(rules, {
    allowEmptyFilters: true,
  });
  if (compiledEntries.length === 0) {
    return null;
  }

  const userEntries: CompiledRuleEntry<Rule>[] = [];
  const packEntries: CompiledRuleEntry<Rule>[] = [];
  for (const entry of compiledEntries) {
    if (isActivePackRule(entry.rule)) {
      packEntries.push(entry);
    } else {
      userEntries.push(entry);
    }
  }

  if (userEntries.length > 0) {
    const userCtx = buildRowMatchContext(row, account);
    let detachedPackTextCtx: PrecomputedRowMatchContext | null = null;

    for (const entry of userEntries) {
      if (matchesCompiledRule(entry.filters, entry.compiledRegex, userCtx)) {
        return {
          categoryId: entry.rule.category,
          ruleId: entry.rule.id,
        };
      }
      if (entry.rule.pack?.state === "detached") {
        if (detachedPackTextCtx === null) {
          detachedPackTextCtx = buildPackRowMatchContext(row, account);
        }
        if (
          matchesCompiledRule(
            entry.filters,
            entry.compiledRegex,
            detachedPackTextCtx,
          )
        ) {
          return {
            categoryId: entry.rule.category,
            ruleId: entry.rule.id,
          };
        }
      }
    }
  }

  if (packEntries.length > 0) {
    const packCtx = buildPackRowMatchContext(row, account);
    const hit = matchPackRowWithCompiledEntries(packCtx, packEntries);
    if (hit !== null) {
      return {
        categoryId: hit.category,
        ruleId: hit.id,
      };
    }
  }

  return null;
}

/**
 * Classifies a `BankRow` posted on `account` against `rules` strictly in
 * deterministic precedence order (custom user rules before active country-pack
 * rules, each sorted by `(priority ASC, id ASC)`).
 *
 * Delegates directly to `classifyWithOrigin()` so matching logic never diverges.
 */
export function classify(
  row: BankRow,
  account: Id,
  rules: readonly Rule[],
): Id | null {
  return classifyWithOrigin(row, account, rules)?.categoryId ?? null;
}

/**
 * Resolves the effective category for a transaction row ensuring manual
 * assignment ALWAYS takes precedence over automatic rule classification.
 */
export function resolveTransactionCategory(
  manualCategoryId: Id | null | undefined,
  row: BankRow,
  account: Id,
  rules: readonly Rule[],
): Id | null {
  if (manualCategoryId !== null && manualCategoryId !== undefined) {
    return manualCategoryId;
  }
  return classify(row, account, rules);
}

async function deriveLearnRuleSpec(txRow: LearnTxRow): Promise<{
  readonly sourceFingerprint: string;
  readonly suggestedName: string;
  readonly filters: RuleFilters;
  readonly matchField: "payee" | "title";
  readonly normalizedMatchText: string;
}> {
  const trimmedPayee = txRow.payee.trim();
  const trimmedTitle = txRow.title.trim();
  const normPayee = normalizeFingerprintText(trimmedPayee);
  const normTitle = normalizeFingerprintText(trimmedTitle);

  if (normPayee.length > 0) {
    const sourceFingerprint = await sha256Hex(
      JSON.stringify(["tresorium:rule-learn:v1", "payee", normPayee]),
    );
    return {
      sourceFingerprint,
      suggestedName: trimmedPayee.slice(0, 120),
      filters: { payee: trimmedPayee },
      matchField: "payee",
      normalizedMatchText: normPayee,
    };
  }

  if (normTitle.length > 0) {
    const sourceFingerprint = await sha256Hex(
      JSON.stringify(["tresorium:rule-learn:v1", "title", normTitle]),
    );
    return {
      sourceFingerprint,
      suggestedName: trimmedTitle.slice(0, 120),
      filters: { title: trimmedTitle },
      matchField: "title",
      normalizedMatchText: normTitle,
    };
  }

  throw new ValidationError(
    "Cannot learn a rule from a transaction with empty payee and title",
    { code: "LEARN_MISSING_MATCH_TEXT" },
  );
}

async function loadLearnTargetContext(
  client: SqlQueryClient,
  id: Id,
  category: Id,
): Promise<{
  readonly txRow: LearnTxRow;
  readonly spec: {
    readonly sourceFingerprint: string;
    readonly suggestedName: string;
    readonly filters: RuleFilters;
    readonly matchField: "payee" | "title";
    readonly normalizedMatchText: string;
  };
}> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid transaction id: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  if (!isUuid(category)) {
    throw new ValidationError("Invalid category id: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  const txRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       category_id,
       status
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const txRow = txRes.rows[0] as LearnTxRow | undefined;
  if (!txRow || typeof txRow.id !== "string") {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (txRow.status === "voided") {
    throw new ConflictError("Cannot learn a rule from a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  const catRes = await client.query(
    `SELECT id, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [txRow.workspace_id, txRow.scope_id, category],
  );
  const catRow = catRes.rows[0] as
    | { id: string; archived_at: Date | string | null }
    | undefined;
  if (!catRow) {
    throw new NotFoundError("Category not found in the transaction scope", {
      code: "NOT_FOUND",
    });
  }
  if (catRow.archived_at !== null) {
    throw new ValidationError("Cannot learn a rule targeting an archived category", {
      code: "CATEGORY_ARCHIVED",
    });
  }

  const spec = await deriveLearnRuleSpec(txRow);
  return { txRow, spec };
}

/**
 * Pure read-only preview of a learn-once rule derived from transaction `id` -> `category`.
 * Reports exact matching transaction hit counts and whether confirming will create
 * a new rule or update an existing learned rule, without writing any rules or
 * overwriting any existing transactions.
 */
export async function previewLearn(
  tx: LedgerTx,
  id: Id,
  category: Id,
  options: PreviewLearnOptions = {},
): Promise<LearnPreview> {
  const client = getQueryClient(tx);
  const { txRow, spec } = await loadLearnTargetContext(client, id, category);

  if (options.scopeIds !== undefined) {
    const allowedSet = new Set(options.scopeIds.map((s) => s.toLowerCase()));
    if (!allowedSet.has(txRow.scope_id.toLowerCase())) {
      throw new NotFoundError("Transaction not found in active view", {
        code: "NOT_FOUND",
      });
    }
  }

  const existingRuleRes = await client.query(
    `SELECT id, category_id
     FROM public.rules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source_fingerprint = $3::text
     ORDER BY priority ASC, id ASC
     LIMIT 1`,
    [txRow.workspace_id, txRow.scope_id, spec.sourceFingerprint],
  );
  const existingRule = existingRuleRes.rows[0] as
    | { id: string; category_id: string }
    | undefined;

  const validatedFilters = validateRuleFilters(spec.filters);
  const batchSize = Math.max(
    1,
    Math.min(
      LEARN_PREVIEW_DEFAULT_BATCH_SIZE,
      Math.trunc(options.batchSize ?? LEARN_PREVIEW_DEFAULT_BATCH_SIZE),
    ),
  );
  const maxScanRows = Math.max(
    1,
    Math.trunc(options.maxScanRows ?? LEARN_PREVIEW_DEFAULT_MAX_SCAN_ROWS),
  );

  // Project ONLY the single matched text column (`payee` or `title`) and short-circuit
  // the splits EXISTS subquery unless `category_id IS NULL`, scanning in bounded
  // keyset-paginated batches over `(workspace_id, scope_id, booked_on DESC, id DESC)`
  // so peak Node memory is O(batchSize) while keeping Polish diacritic matching exact.
  const batchSql =
    spec.matchField === "payee"
      ? `SELECT
           t.id,
           t.booked_on::text AS booked_on,
           t.payee AS match_text,
           (
             t.category_id IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM public.splits AS s
               WHERE s.workspace_id = t.workspace_id
                 AND s.scope_id = t.scope_id
                 AND s.transaction_id = t.id
             )
           ) AS is_uncategorized
         FROM public.transactions AS t
         WHERE t.workspace_id = $1::uuid
           AND t.scope_id = $2::uuid
           AND t.status = 'posted'
           AND t.payee <> ''
           AND (
             $3::date IS NULL
             OR (t.booked_on, t.id) < ($3::date, $4::uuid)
           )
         ORDER BY t.booked_on DESC, t.id DESC
         LIMIT $5::integer`
      : `SELECT
           t.id,
           t.booked_on::text AS booked_on,
           t.title AS match_text,
           (
             t.category_id IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM public.splits AS s
               WHERE s.workspace_id = t.workspace_id
                 AND s.scope_id = t.scope_id
                 AND s.transaction_id = t.id
             )
           ) AS is_uncategorized
         FROM public.transactions AS t
         WHERE t.workspace_id = $1::uuid
           AND t.scope_id = $2::uuid
           AND t.status = 'posted'
           AND t.title <> ''
           AND (
             $3::date IS NULL
             OR (t.booked_on, t.id) < ($3::date, $4::uuid)
           )
         ORDER BY t.booked_on DESC, t.id DESC
         LIMIT $5::integer`;

  let matchingTransactionCount = 0;
  let uncategorizedMatchingCount = 0;
  let scannedRows = 0;
  let cursorBookedOn: string | null = null;
  let cursorId: string | null = null;

  while (scannedRows < maxScanRows) {
    const remaining = maxScanRows - scannedRows;
    const fetchLimit = Math.min(batchSize, remaining);
    const batchRes = await client.query(batchSql, [
      txRow.workspace_id,
      txRow.scope_id,
      cursorBookedOn,
      cursorId,
      fetchLimit,
    ]);
    const rows = batchRes.rows as unknown as ReadonlyArray<{
      readonly id: string;
      readonly booked_on: string;
      readonly match_text: string;
      readonly is_uncategorized: boolean;
    }>;

    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      if (
        normalizeFingerprintText(row.match_text).includes(
          spec.normalizedMatchText,
        )
      ) {
        matchingTransactionCount += 1;
        if (row.is_uncategorized) {
          uncategorizedMatchingCount += 1;
        }
      }
    }

    scannedRows += rows.length;
    if (rows.length < fetchLimit) {
      break;
    }

    const last = rows[rows.length - 1]!;
    cursorBookedOn = String(last.booked_on).slice(0, 10);
    cursorId = last.id;
  }

  return {
    transactionId: txRow.id,
    categoryId: category,
    sourceFingerprint: spec.sourceFingerprint,
    suggestedName: spec.suggestedName,
    filters: validatedFilters,
    matchingTransactionCount,
    uncategorizedMatchingCount,
    action: existingRule ? "update" : "create",
    existingRuleId: existingRule?.id ?? null,
    existingRuleCategoryId: existingRule?.category_id ?? null,
  };
}

/**
 * Idempotent 1-click learn-once rule creation/update with full result metadata.
 * - Acquires a scope advisory lock to prevent duplicate rules under concurrent clicks.
 * - Upserts strictly by `(workspace_id, scope_id, source_fingerprint)`.
 * - NEVER bulk-overwrites existing transactions!
 */
export async function learnDetailed(
  tx: LedgerTx,
  id: Id,
  category: Id,
  options: LearnOptions = {},
): Promise<LearnResult> {
  const client = getQueryClient(tx);
  const { txRow, spec } = await loadLearnTargetContext(client, id, category);

  const ruleName =
    options.name !== undefined ? options.name.trim() : spec.suggestedName;
  if (ruleName.length < 1 || ruleName.length > 120) {
    throw new ValidationError("Rule name must be between 1 and 120 characters", {
      code: "INVALID_RULE_NAME",
    });
  }

  const priority = options.priority ?? DEFAULT_RULE_PRIORITY;
  if (
    !Number.isInteger(priority) ||
    priority < PG_INT32_MIN ||
    priority > PG_INT32_MAX
  ) {
    throw new ValidationError("Rule priority must be a 32-bit integer", {
      code: "INVALID_RULE_PRIORITY",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "rules",
    txRow.workspace_id,
    txRow.scope_id,
  );

  // Re-verify category is still active under lock
  const catCheck = await client.query(
    `SELECT id, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1
     FOR SHARE`,
    [txRow.workspace_id, txRow.scope_id, category],
  );
  const cat = catCheck.rows[0] as
    | { id: string; archived_at: Date | string | null }
    | undefined;
  if (!cat) {
    throw new NotFoundError("Category not found in the transaction scope", {
      code: "NOT_FOUND",
    });
  }
  if (cat.archived_at !== null) {
    throw new ValidationError("Cannot learn a rule targeting an archived category", {
      code: "CATEGORY_ARCHIVED",
    });
  }

  const existingRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint,
       created_at,
       revision::text AS revision
     FROM public.rules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND source_fingerprint = $3::text
     ORDER BY priority ASC, id ASC
     LIMIT 1
     FOR UPDATE`,
    [txRow.workspace_id, txRow.scope_id, spec.sourceFingerprint],
  );

  const existing = existingRes.rows[0] as RuleDbRow | undefined;
  if (existing) {
    const needsUpdate =
      existing.category_id !== category ||
      !existing.enabled ||
      (options.name !== undefined && existing.name !== ruleName) ||
      (options.priority !== undefined && Number(existing.priority) !== priority);

    if (!needsUpdate) {
      return {
        rule: mapRuleRow(existing),
        action: "unchanged",
      };
    }

    const updatedRes = await client.query(
      `UPDATE public.rules
       SET category_id = $4::uuid,
           enabled = true,
           name = $5::text,
           priority = $6::integer,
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
         priority,
         name,
         filters,
         category_id,
         enabled,
         source_fingerprint,
         created_at,
         revision::text AS revision`,
      [
        txRow.workspace_id,
        txRow.scope_id,
        existing.id,
        category,
        options.name !== undefined ? ruleName : existing.name,
        options.priority !== undefined ? priority : Number(existing.priority),
      ],
    );

    return {
      rule: mapRuleRow(updatedRes.rows[0] as unknown as RuleDbRow),
      action: "updated",
    };
  }

  const serializedFilters = serializeRuleFilters(spec.filters);
  const insertedRes = await client.query(
    `INSERT INTO public.rules (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::integer,
       $6::text,
       $7::jsonb,
       $8::uuid,
       true,
       $9::text
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint,
       created_at,
       revision::text AS revision`,
    [
      txRow.workspace_id,
      txRow.scope_id,
      txRow.owner_user_id,
      txRow.visibility,
      priority,
      ruleName,
      JSON.stringify(serializedFilters),
      category,
      spec.sourceFingerprint,
    ],
  );

  return {
    rule: mapRuleRow(insertedRes.rows[0] as unknown as RuleDbRow),
    action: "created",
  };
}

/**
 * Idempotent 1-click learn-once rule helper (`learn(tx, id, category) -> Promise<Id>`).
 * Clicking confirm multiple times creates at most ONE rule and never bulk-overwrites
 * existing transactions.
 */
export async function learn(
  tx: LedgerTx,
  id: Id,
  category: Id,
  options: LearnOptions = {},
): Promise<Id> {
  const result = await learnDetailed(tx, id, category, options);
  return result.rule.id;
}

/**
 * Records or updates the `public.category_origins` provenance row for a
 * rule-assigned transaction category inside the active scoped transaction.
 * Automatically captures `transactions.revision` as `assigned_revision` and
 * resolves `pack_id` / `pack_version` from `public.rule_pack_entries` when the
 * rule is an active pack rule.
 */
export async function recordCategoryOrigin(
  tx: LedgerTx,
  input: {
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly transactionId: Id;
    readonly ruleId: Id;
    readonly categoryId: Id;
    readonly previousCategoryId?: Id | null;
    readonly packId?: string | null;
    readonly packVersion?: string | null;
  },
): Promise<void> {
  const client = getQueryClient(tx);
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
       $7::uuid,
       $8::uuid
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
      input.workspaceId,
      input.scopeId,
      input.transactionId,
      input.ruleId,
      input.packId ?? null,
      input.packVersion ?? null,
      input.previousCategoryId ?? null,
      input.categoryId,
    ],
  );
}

/**
 * Removes any stored rule-based category origin for `transactionId` when a
 * higher-precedence decision (e.g. receipt/invoice document splits) supersedes it.
 */
export async function clearCategoryOrigin(
  tx: LedgerTx,
  workspaceId: Id,
  scopeId: Id,
  transactionId: Id,
): Promise<void> {
  const client = getQueryClient(tx);
  await client.query(
    `DELETE FROM public.category_origins
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [workspaceId, scopeId, transactionId],
  );
}

/**
 * Loads all enabled rules for a specific `(workspace_id, scope_id)` whose target
 * category is active (not archived), ordered strictly with custom user rules
 * before active country-pack rules and `(priority ASC, id ASC)` within each tier.
 *
 * When the workspace has `country_packs` disabled in `public.workspaces.enabled_modules`,
 * active managed rule-pack entries (`rule_pack_entries.state = 'active'`) are excluded
 * while custom user rules and detached user-edited rules remain operational.
 */
export async function loadActiveScopeRules(
  tx: LedgerTx,
  workspaceId: Id,
  scopeId: Id,
): Promise<RuleRecord[]> {
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       r.id,
       r.workspace_id,
       r.scope_id,
       r.owner_user_id,
       r.visibility,
       r.priority,
       r.name,
       r.filters,
       r.category_id,
       r.enabled,
       r.source_fingerprint,
       r.created_at,
       r.revision::text AS revision,
       rpe.pack_id AS rpe_pack_id,
       rpe.pack_version AS rpe_pack_version,
       rpe.rule_key AS rpe_rule_key,
       rpe.category_key AS rpe_category_key,
       rpe.state AS rpe_state
     FROM public.rules AS r
     INNER JOIN public.workspaces AS w
       ON w.id = r.workspace_id
     INNER JOIN public.categories AS c
       ON c.workspace_id = r.workspace_id
      AND c.scope_id = r.scope_id
      AND c.id = r.category_id
     LEFT JOIN public.rule_pack_entries AS rpe
       ON rpe.workspace_id = r.workspace_id
      AND rpe.scope_id = r.scope_id
      AND rpe.rule_id = r.id
     WHERE r.workspace_id = $1::uuid
       AND r.scope_id = $2::uuid
       AND r.enabled = true
       AND c.archived_at IS NULL
       AND (
         rpe.id IS NULL
         OR rpe.state <> 'active'
         OR COALESCE(w.enabled_modules ? 'country_packs', false)
       )
     ORDER BY
       (CASE WHEN rpe.id IS NOT NULL AND rpe.state = 'active' THEN 1 ELSE 0 END) ASC,
       r.priority ASC,
       r.id ASC`,
    [workspaceId, scopeId],
  );
  return (res.rows as unknown as readonly RuleDbRow[]).map(mapRuleRow);
}

// ---------------------------------------------------------------------------
// 2-Level Category Hierarchy Management
// ---------------------------------------------------------------------------

export interface CreateCategoryCoreInput {
  readonly name: string;
  readonly kind?: CategoryKind;
  readonly parentCategoryId?: Id | null;
}

export interface UpdateCategoryCoreInput {
  readonly expectedRevision?: bigint;
  readonly name?: string;
  readonly kind?: CategoryKind;
  readonly parentCategoryId?: Id | null;
  readonly archived?: boolean;
}

export async function listCategoriesCore(
  tx: LedgerTx,
  options: {
    readonly includeArchived?: boolean;
    readonly kind?: CategoryKind;
    readonly scopeIds?: readonly Id[];
  } = {},
): Promise<CategoryRecord[]> {
  const client = getQueryClient(tx);
  const includeArchived = options.includeArchived === true;
  const kind = options.kind ?? null;
  const hasScopeFilter = options.scopeIds !== undefined;
  const scopeIds = options.scopeIds ? [...options.scopeIds] : [];

  const res = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       parent_category_id,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.categories
     WHERE ($1::boolean OR archived_at IS NULL)
       AND ($2::text IS NULL OR kind = $2::text)
       AND (NOT $3::boolean OR scope_id = ANY($4::uuid[]))
     ORDER BY kind ASC, (parent_category_id IS NOT NULL) ASC, name ASC, id ASC`,
    [includeArchived, kind, hasScopeFilter, scopeIds],
  );

  return (res.rows as unknown as readonly CategoryDbRow[]).map(mapCategoryRow);
}

export async function createCategoryCore(
  tx: LedgerTx,
  scope: Scope,
  input: CreateCategoryCoreInput,
): Promise<CategoryRecord> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 80) {
    throw new ValidationError("Category name must be between 1 and 80 characters", {
      code: "INVALID_CATEGORY_NAME",
    });
  }
  const kind: CategoryKind = input.kind ?? "expense";
  if (!isCategoryKind(kind)) {
    throw new ValidationError(`Invalid category kind: ${String(kind)}`, {
      code: "INVALID_CATEGORY_KIND",
    });
  }

  const parentCategoryId = input.parentCategoryId ?? null;
  if (parentCategoryId !== null && !isUuid(parentCategoryId)) {
    throw new ValidationError("Invalid parentCategoryId: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  const client = getQueryClient(tx);
  await acquireScopeAdvisoryLock(
    client,
    "categories",
    scope.workspace_id,
    scope.scope_id,
  );

  if (parentCategoryId !== null) {
    const parentRes = await client.query(
      `SELECT id, kind, parent_category_id, archived_at
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [scope.workspace_id, scope.scope_id, parentCategoryId],
    );
    const parent = parentRes.rows[0] as
      | {
          id: string;
          kind: CategoryKind;
          parent_category_id: string | null;
          archived_at: Date | string | null;
        }
      | undefined;
    if (!parent) {
      throw new NotFoundError("Parent category not found in target scope", {
        code: "NOT_FOUND",
      });
    }
    if (parent.archived_at !== null) {
      throw new ValidationError("Cannot link to an archived parent category", {
        code: "CATEGORY_ARCHIVED",
      });
    }
    if (parent.parent_category_id !== null) {
      throw new ValidationError(
        "Category hierarchy cannot exceed 2 levels (parent is already a subcategory)",
        { code: "CATEGORY_MAX_DEPTH" },
      );
    }
    if (parent.kind !== kind) {
      throw new ValidationError(
        `Child category kind (${kind}) must match parent category kind (${parent.kind})`,
        { code: "CATEGORY_KIND_MISMATCH" },
      );
    }
  }

  const insertedRes = await client.query(
    `INSERT INTO public.categories (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       parent_category_id
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::uuid)
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       parent_category_id,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      name,
      kind,
      parentCategoryId,
    ],
  );

  return mapCategoryRow(insertedRes.rows[0] as unknown as CategoryDbRow);
}

export async function updateCategoryCore(
  tx: LedgerTx,
  id: Id,
  input: UpdateCategoryCoreInput,
): Promise<CategoryRecord> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid category id: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  const client = getQueryClient(tx);

  // Pre-read scope coordinates so we acquire the scope advisory lock BEFORE any row lock
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.categories
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Category not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "categories",
    coords.workspace_id,
    coords.scope_id,
  );
  // Canonical acyclic lock order: "categories" -> "budgets" -> row locks
  if (input.parentCategoryId !== undefined || input.kind !== undefined) {
    await acquireScopeAdvisoryLock(
      client,
      "budgets",
      coords.workspace_id,
      coords.scope_id,
    );
  }

  const currentRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       kind,
       parent_category_id,
       archived_at,
       created_at,
       revision::text AS revision
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );
  const current = currentRes.rows[0] as CategoryDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Category not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    input.expectedRevision !== undefined &&
    BigInt(current.revision) !== input.expectedRevision
  ) {
    throw new ConflictError("Category was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.expectedRevision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : current.name;
  if (nextName.length < 1 || nextName.length > 80) {
    throw new ValidationError("Category name must be between 1 and 80 characters", {
      code: "INVALID_CATEGORY_NAME",
    });
  }

  const nextKind = input.kind ?? current.kind;
  if (!isCategoryKind(nextKind)) {
    throw new ValidationError(`Invalid category kind: ${String(nextKind)}`, {
      code: "INVALID_CATEGORY_KIND",
    });
  }

  const nextParentId =
    input.parentCategoryId !== undefined
      ? input.parentCategoryId
      : current.parent_category_id;

  if (nextParentId !== null && !isUuid(nextParentId)) {
    throw new ValidationError("Invalid parentCategoryId: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  if (nextParentId === current.id) {
    throw new ValidationError("Category cannot be its own parent", {
      code: "CATEGORY_MAX_DEPTH",
    });
  }

  const childrenRes = await client.query(
    `SELECT 1 AS has_child
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND parent_category_id = $3::uuid
     LIMIT 1`,
    [current.workspace_id, current.scope_id, current.id],
  );
  const hasChildren = childrenRes.rows.length > 0;

  if (hasChildren && nextParentId !== null) {
    throw new ValidationError(
      "Cannot reparent a root category that already has child categories (max depth 2)",
      { code: "CATEGORY_MAX_DEPTH" },
    );
  }

  if (hasChildren && nextKind !== current.kind) {
    throw new ValidationError(
      "Cannot change kind of a root category that already has child categories",
      { code: "CATEGORY_KIND_MISMATCH" },
    );
  }

  const nextArchived =
    input.archived !== undefined ? input.archived : current.archived_at !== null;

  // Reject archiving a root category while it still has active subcategories
  if (input.archived === true && current.archived_at === null) {
    const activeChildrenRes = await client.query(
      `SELECT 1 AS has_active_child
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND parent_category_id = $3::uuid
         AND archived_at IS NULL
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (activeChildrenRes.rows.length > 0) {
      throw new ConflictError(
        "Cannot archive a parent category while it still has active subcategories",
        { code: "CATEGORY_HAS_ACTIVE_CHILDREN" },
      );
    }
  }

  if (nextParentId !== null) {
    const parentRes = await client.query(
      `SELECT id, kind, parent_category_id, archived_at
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [current.workspace_id, current.scope_id, nextParentId],
    );
    const parent = parentRes.rows[0] as
      | {
          id: string;
          kind: CategoryKind;
          parent_category_id: string | null;
          archived_at: Date | string | null;
        }
      | undefined;
    if (!parent) {
      throw new NotFoundError("Parent category not found in target scope", {
        code: "NOT_FOUND",
      });
    }
    if (parent.parent_category_id !== null) {
      throw new ValidationError(
        "Category hierarchy cannot exceed 2 levels (parent is already a subcategory)",
        { code: "CATEGORY_MAX_DEPTH" },
      );
    }
    if (parent.kind !== nextKind) {
      throw new ValidationError(
        `Child category kind (${nextKind}) must match parent category kind (${parent.kind})`,
        { code: "CATEGORY_KIND_MISMATCH" },
      );
    }
    // Reject reparenting into or restoring a child under an archived parent,
    // without blocking metadata edits (e.g. rename) of an already-active child
    const isReparentingToParent = nextParentId !== current.parent_category_id;
    const isRestoringUnderParent =
      current.archived_at !== null && !nextArchived;
    if (
      parent.archived_at !== null &&
      (isReparentingToParent || isRestoringUnderParent)
    ) {
      throw new ValidationError("Cannot link to an archived parent category", {
        code: "CATEGORY_ARCHIVED",
      });
    }
  }

  // Guard budget category invariants: budgeted categories must stay "expense"
  // and reparenting must never introduce parent+child overlap within any budget.
  if (nextKind !== "expense" && nextKind !== current.kind) {
    const budgetedRes = await client.query(
      `SELECT budget_id
       FROM public.budget_categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND category_id = $3::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (budgetedRes.rows.length > 0) {
      throw new ValidationError(
        "Cannot change kind away from expense while category is assigned to a budget",
        {
          code: "INVALID_BUDGET_CATEGORY_KIND",
          details: {
            categoryId: current.id,
            kind: nextKind,
          },
        },
      );
    }
  }

  if (nextParentId !== null && nextParentId !== current.parent_category_id) {
    const overlapRes = await client.query(
      `SELECT bc1.budget_id
       FROM public.budget_categories AS bc1
       JOIN public.budget_categories AS bc2
         ON bc2.workspace_id = bc1.workspace_id
        AND bc2.scope_id = bc1.scope_id
        AND bc2.budget_id = bc1.budget_id
       WHERE bc1.workspace_id = $1::uuid
         AND bc1.scope_id = $2::uuid
         AND bc1.category_id = $3::uuid
         AND bc2.category_id = $4::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id, nextParentId],
    );
    const conflict = overlapRes.rows[0] as { budget_id?: string } | undefined;
    if (conflict?.budget_id) {
      throw new ValidationError(
        "Cannot reparent category under a parent assigned to the same budget",
        {
          code: "BUDGET_CATEGORY_OVERLAP",
          details: {
            budgetId: conflict.budget_id,
            parentCategoryId: nextParentId,
            childCategoryId: current.id,
          },
        },
      );
    }
  }

  const archivedAction: "keep" | "archive" | "unarchive" =
    input.archived === undefined
      ? "keep"
      : input.archived
        ? current.archived_at === null
          ? "archive"
          : "keep"
        : current.archived_at !== null
          ? "unarchive"
          : "keep";

  const updatedRes = await client.query(
    `UPDATE public.categories
     SET name = $4::text,
         kind = $5::text,
         parent_category_id = $6::uuid,
         archived_at = CASE
           WHEN $7::text = 'archive' THEN now()
           WHEN $7::text = 'unarchive' THEN NULL
           ELSE archived_at
         END,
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
       name,
       kind,
       parent_category_id,
       archived_at,
       created_at,
       revision::text AS revision`,
    [
      current.workspace_id,
      current.scope_id,
      current.id,
      nextName,
      nextKind,
      nextParentId,
      archivedAction,
    ],
  );

  return mapCategoryRow(updatedRes.rows[0] as unknown as CategoryDbRow);
}

// ---------------------------------------------------------------------------
// N:M Tags Management
// ---------------------------------------------------------------------------

export interface CreateTagCoreInput {
  readonly name: string;
  readonly color?: string | null;
}

export interface UpdateTagCoreInput {
  readonly expectedRevision?: bigint;
  readonly name?: string;
  readonly color?: string | null;
}

function normalizeTagColor(color: string | null | undefined): string | null {
  if (color === undefined || color === null) {
    return null;
  }
  const trimmed = color.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > 32) {
    throw new ValidationError("Tag color must be at most 32 characters", {
      code: "INVALID_TAG_COLOR",
    });
  }
  return trimmed;
}

export async function listTagsCore(
  tx: LedgerTx,
  options: { readonly scopeIds?: readonly Id[] } = {},
): Promise<TagRecord[]> {
  const client = getQueryClient(tx);
  const hasScopeFilter = options.scopeIds !== undefined;
  const scopeIds = options.scopeIds ? [...options.scopeIds] : [];
  const res = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       color,
       created_at,
       revision::text AS revision
     FROM public.tags
     WHERE (NOT $1::boolean OR scope_id = ANY($2::uuid[]))
     ORDER BY lower(btrim(name)) ASC, id ASC`,
    [hasScopeFilter, scopeIds],
  );
  return (res.rows as unknown as readonly TagDbRow[]).map(mapTagRow);
}

export async function createTagCore(
  tx: LedgerTx,
  scope: Scope,
  input: CreateTagCoreInput,
): Promise<TagRecord> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 60) {
    throw new ValidationError("Tag name must be between 1 and 60 characters", {
      code: "INVALID_TAG_NAME",
    });
  }
  const color = normalizeTagColor(input.color);

  const client = getQueryClient(tx);
  await acquireScopeAdvisoryLock(client, "tags", scope.workspace_id, scope.scope_id);

  const dupRes = await client.query(
    `SELECT 1 AS exists
     FROM public.tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND lower(btrim(name)) = lower(btrim($3::text))
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, name],
  );
  if (dupRes.rows.length > 0) {
    throw new ConflictError("A tag with this name already exists in this scope", {
      code: "TAG_ALREADY_EXISTS",
    });
  }

  const insertedRes = await client.query(
    `INSERT INTO public.tags (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       color
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       color,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      name,
      color,
    ],
  );

  return mapTagRow(insertedRes.rows[0] as unknown as TagDbRow);
}

export async function updateTagCore(
  tx: LedgerTx,
  id: Id,
  input: UpdateTagCoreInput,
): Promise<TagRecord> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid tag id: expected UUID", {
      code: "INVALID_TAG_ID",
    });
  }

  const client = getQueryClient(tx);
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.tags
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Tag not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "tags",
    coords.workspace_id,
    coords.scope_id,
  );

  const currentRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       color,
       created_at,
       revision::text AS revision
     FROM public.tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );
  const current = currentRes.rows[0] as TagDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Tag not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    input.expectedRevision !== undefined &&
    BigInt(current.revision) !== input.expectedRevision
  ) {
    throw new ConflictError("Tag was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.expectedRevision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : current.name;
  if (nextName.length < 1 || nextName.length > 60) {
    throw new ValidationError("Tag name must be between 1 and 60 characters", {
      code: "INVALID_TAG_NAME",
    });
  }
  const nextColor =
    input.color !== undefined ? normalizeTagColor(input.color) : current.color;

  const dupRes = await client.query(
    `SELECT 1 AS exists
     FROM public.tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id <> $3::uuid
       AND lower(btrim(name)) = lower(btrim($4::text))
     LIMIT 1`,
    [current.workspace_id, current.scope_id, current.id, nextName],
  );
  if (dupRes.rows.length > 0) {
    throw new ConflictError("A tag with this name already exists in this scope", {
      code: "TAG_ALREADY_EXISTS",
    });
  }

  const updatedRes = await client.query(
    `UPDATE public.tags
     SET name = $4::text,
         color = $5::text,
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
       name,
       color,
       created_at,
       revision::text AS revision`,
    [current.workspace_id, current.scope_id, current.id, nextName, nextColor],
  );

  return mapTagRow(updatedRes.rows[0] as unknown as TagDbRow);
}

export async function deleteTagCore(tx: LedgerTx, id: Id): Promise<void> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid tag id: expected UUID", {
      code: "INVALID_TAG_ID",
    });
  }

  const client = getQueryClient(tx);
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.tags
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Tag not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "tags",
    coords.workspace_id,
    coords.scope_id,
  );

  const lockedRes = await client.query(
    `SELECT id
     FROM public.tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );
  if (lockedRes.rows.length === 0) {
    throw new NotFoundError("Tag not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  // Delete N:M join rows first because transaction_tags_tag_fk is ON DELETE RESTRICT
  await client.query(
    `DELETE FROM public.transaction_tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND tag_id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );

  await client.query(
    `DELETE FROM public.tags
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );
}

export async function loadTransactionTagsMap(
  tx: LedgerTx,
  transactionIds: readonly Id[],
): Promise<Map<Id, TransactionTagSummary[]>> {
  const map = new Map<Id, TransactionTagSummary[]>();
  if (transactionIds.length === 0) {
    return map;
  }

  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       tt.transaction_id,
       tg.id AS tag_id,
       tg.name,
       tg.color
     FROM public.transaction_tags AS tt
     INNER JOIN public.tags AS tg
       ON tg.workspace_id = tt.workspace_id
      AND tg.scope_id = tt.scope_id
      AND tg.id = tt.tag_id
     WHERE tt.transaction_id = ANY($1::uuid[])
     ORDER BY tt.transaction_id ASC, lower(btrim(tg.name)) ASC, tg.id ASC`,
    [[...transactionIds]],
  );

  for (const row of res.rows as Array<{
    transaction_id: string;
    tag_id: string;
    name: string;
    color: string | null;
  }>) {
    const list = map.get(row.transaction_id) ?? [];
    list.push({
      id: row.tag_id,
      name: row.name,
      color: row.color,
    });
    map.set(row.transaction_id, list);
  }

  return map;
}

export async function setTransactionTagsCore(
  tx: LedgerTx,
  transactionId: Id,
  tagIds: readonly Id[],
): Promise<TransactionTagSummary[]> {
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transaction id: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }

  const uniqueTagIds: Id[] = [];
  const seen = new Set<string>();
  for (const rawId of tagIds) {
    if (!isUuid(rawId)) {
      throw new ValidationError("Every tagId must be a valid UUID", {
        code: "INVALID_TAG_ID",
      });
    }
    const lower = rawId.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      uniqueTagIds.push(lower);
    }
  }

  if (uniqueTagIds.length > MAX_TAGS_PER_TRANSACTION) {
    throw new ValidationError(
      `A transaction can have at most ${MAX_TAGS_PER_TRANSACTION} tags`,
      { code: "TOO_MANY_TAGS" },
    );
  }

  const client = getQueryClient(tx);

  // Pre-read scope coordinates so advisory lock precedes row lock
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1`,
    [transactionId],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "tags",
    coords.workspace_id,
    coords.scope_id,
  );

  const txRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, status
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, transactionId],
  );
  const txRow = txRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        status: "posted" | "voided";
      }
    | undefined;
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (txRow.status === "voided") {
    throw new ConflictError("Cannot tag a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  if (uniqueTagIds.length > 0) {
    const validTagsRes = await client.query(
      `SELECT id
       FROM public.tags
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
       FOR SHARE`,
      [txRow.workspace_id, txRow.scope_id, uniqueTagIds],
    );
    if (validTagsRes.rows.length !== uniqueTagIds.length) {
      throw new NotFoundError(
        "One or more tags were not found in the transaction scope",
        { code: "NOT_FOUND" },
      );
    }
  }

  if (uniqueTagIds.length === 0) {
    await client.query(
      `DELETE FROM public.transaction_tags
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid`,
      [txRow.workspace_id, txRow.scope_id, txRow.id],
    );
  } else {
    await client.query(
      `DELETE FROM public.transaction_tags
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND NOT (tag_id = ANY($4::uuid[]))`,
      [txRow.workspace_id, txRow.scope_id, txRow.id, uniqueTagIds],
    );

    for (const tagId of uniqueTagIds) {
      await client.query(
        `INSERT INTO public.transaction_tags (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           tag_id
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid)
         ON CONFLICT (workspace_id, scope_id, transaction_id, tag_id)
           DO NOTHING`,
        [
          txRow.workspace_id,
          txRow.scope_id,
          txRow.owner_user_id,
          txRow.visibility,
          txRow.id,
          tagId,
        ],
      );
    }
  }

  const tagsMap = await loadTransactionTagsMap(tx, [txRow.id]);
  return tagsMap.get(txRow.id) ?? [];
}

// ---------------------------------------------------------------------------
// Rules CRUD Management
// ---------------------------------------------------------------------------

export interface CreateRuleCoreInput {
  readonly name: string;
  readonly priority?: number;
  readonly filters: RuleFilters;
  readonly categoryId: Id;
  readonly enabled?: boolean;
}

export interface UpdateRuleCoreInput {
  readonly expectedRevision?: bigint;
  readonly name?: string;
  readonly priority?: number;
  readonly filters?: RuleFilters;
  readonly categoryId?: Id;
  readonly enabled?: boolean;
  readonly detachFromPack?: boolean;
}

export async function listRulesCore(
  tx: LedgerTx,
  options: {
    readonly enabled?: boolean;
    readonly categoryId?: Id;
    readonly scopeIds?: readonly Id[];
  } = {},
): Promise<RuleRecord[]> {
  const client = getQueryClient(tx);
  const hasScopeFilter = options.scopeIds !== undefined;
  const scopeIds = options.scopeIds ? [...options.scopeIds] : [];
  const res = await client.query(
    `SELECT
       r.id,
       r.workspace_id,
       r.scope_id,
       r.owner_user_id,
       r.visibility,
       r.priority,
       r.name,
       r.filters,
       r.category_id,
       r.enabled,
       r.source_fingerprint,
       r.created_at,
       r.revision::text AS revision,
       rpe.pack_id AS rpe_pack_id,
       rpe.pack_version AS rpe_pack_version,
       rpe.rule_key AS rpe_rule_key,
       rpe.category_key AS rpe_category_key,
       rpe.state AS rpe_state
     FROM public.rules AS r
     LEFT JOIN public.rule_pack_entries AS rpe
       ON rpe.workspace_id = r.workspace_id
      AND rpe.scope_id = r.scope_id
      AND rpe.rule_id = r.id
     WHERE ($1::boolean IS NULL OR r.enabled = $1::boolean)
       AND ($2::uuid IS NULL OR r.category_id = $2::uuid)
       AND (NOT $3::boolean OR r.scope_id = ANY($4::uuid[]))
     ORDER BY
       (CASE WHEN rpe.id IS NOT NULL AND rpe.state = 'active' THEN 1 ELSE 0 END) ASC,
       r.priority ASC,
       r.id ASC`,
    [
      options.enabled !== undefined ? options.enabled : null,
      options.categoryId ?? null,
      hasScopeFilter,
      scopeIds,
    ],
  );
  return (res.rows as unknown as readonly RuleDbRow[]).map(mapRuleRow);
}

export async function createRuleCore(
  tx: LedgerTx,
  scope: Scope,
  input: CreateRuleCoreInput,
): Promise<RuleRecord> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) {
    throw new ValidationError("Rule name must be between 1 and 120 characters", {
      code: "INVALID_RULE_NAME",
    });
  }
  const priority = input.priority ?? DEFAULT_RULE_PRIORITY;
  if (
    !Number.isInteger(priority) ||
    priority < PG_INT32_MIN ||
    priority > PG_INT32_MAX
  ) {
    throw new ValidationError("Rule priority must be a 32-bit integer", {
      code: "INVALID_RULE_PRIORITY",
    });
  }
  if (!isUuid(input.categoryId)) {
    throw new ValidationError("Invalid categoryId: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  const validatedFilters = validateRuleFilters(input.filters);
  const serializedFilters = serializeRuleFilters(validatedFilters);
  const enabled = input.enabled ?? true;

  const client = getQueryClient(tx);
  await acquireScopeAdvisoryLock(
    client,
    "rules",
    scope.workspace_id,
    scope.scope_id,
  );

  const catRes = await client.query(
    `SELECT id, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1
     FOR SHARE`,
    [scope.workspace_id, scope.scope_id, input.categoryId],
  );
  const cat = catRes.rows[0] as
    | { id: string; archived_at: Date | string | null }
    | undefined;
  if (!cat) {
    throw new NotFoundError("Category not found in target scope", {
      code: "NOT_FOUND",
    });
  }
  if (cat.archived_at !== null) {
    throw new ValidationError("Cannot create a rule targeting an archived category", {
      code: "CATEGORY_ARCHIVED",
    });
  }

  if (
    validatedFilters.accountId !== undefined &&
    validatedFilters.accountId !== null
  ) {
    const accRes = await client.query(
      `SELECT id
       FROM public.accounts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspace_id, scope.scope_id, validatedFilters.accountId],
    );
    if (accRes.rows.length === 0) {
      throw new NotFoundError("Filter account not found in target scope", {
        code: "NOT_FOUND",
      });
    }
  }

  const insertedRes = await client.query(
    `INSERT INTO public.rules (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::integer,
       $6::text,
       $7::jsonb,
       $8::uuid,
       $9::boolean
     )
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint,
       created_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      priority,
      name,
      JSON.stringify(serializedFilters),
      input.categoryId,
      enabled,
    ],
  );

  return mapRuleRow(insertedRes.rows[0] as unknown as RuleDbRow);
}

export async function updateRuleCore(
  tx: LedgerTx,
  id: Id,
  input: UpdateRuleCoreInput,
): Promise<RuleRecord> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid rule id: expected UUID", {
      code: "INVALID_RULE_ID",
    });
  }

  const client = getQueryClient(tx);
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.rules
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Rule not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "rules",
    coords.workspace_id,
    coords.scope_id,
  );

  const currentRes = await client.query(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint,
       created_at,
       revision::text AS revision
     FROM public.rules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [coords.workspace_id, coords.scope_id, id],
  );
  const current = currentRes.rows[0] as RuleDbRow | undefined;
  if (!current) {
    throw new NotFoundError("Rule not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    input.expectedRevision !== undefined &&
    BigInt(current.revision) !== input.expectedRevision
  ) {
    throw new ConflictError("Rule was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.expectedRevision.toString(),
        currentRevision: current.revision,
      },
    });
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : current.name;
  if (nextName.length < 1 || nextName.length > 120) {
    throw new ValidationError("Rule name must be between 1 and 120 characters", {
      code: "INVALID_RULE_NAME",
    });
  }

  const nextPriority =
    input.priority !== undefined ? input.priority : Number(current.priority);
  if (
    !Number.isInteger(nextPriority) ||
    nextPriority < PG_INT32_MIN ||
    nextPriority > PG_INT32_MAX
  ) {
    throw new ValidationError("Rule priority must be a 32-bit integer", {
      code: "INVALID_RULE_PRIORITY",
    });
  }

  const nextCategoryId = input.categoryId ?? current.category_id;
  if (!isUuid(nextCategoryId)) {
    throw new ValidationError("Invalid categoryId: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  if (input.categoryId !== undefined) {
    const catRes = await client.query(
      `SELECT id, archived_at
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [current.workspace_id, current.scope_id, nextCategoryId],
    );
    const cat = catRes.rows[0] as
      | { id: string; archived_at: Date | string | null }
      | undefined;
    if (!cat) {
      throw new NotFoundError("Category not found in target scope", {
        code: "NOT_FOUND",
      });
    }
    if (cat.archived_at !== null) {
      throw new ValidationError("Cannot target an archived category", {
        code: "CATEGORY_ARCHIVED",
      });
    }
  }

  const currentFilters = deserializeRuleFilters(current.filters);
  const nextFilters =
    input.filters !== undefined
      ? validateRuleFilters(input.filters)
      : currentFilters;

  if (
    input.filters !== undefined &&
    nextFilters.accountId !== undefined &&
    nextFilters.accountId !== null
  ) {
    const accRes = await client.query(
      `SELECT id
       FROM public.accounts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [current.workspace_id, current.scope_id, nextFilters.accountId],
    );
    if (accRes.rows.length === 0) {
      throw new NotFoundError("Filter account not found in target scope", {
        code: "NOT_FOUND",
      });
    }
  }

  const serializedFilters = serializeRuleFilters(nextFilters);
  const serializedFiltersJson = JSON.stringify(serializedFilters);
  const filtersChanged =
    input.filters !== undefined &&
    JSON.stringify(serializeRuleFilters(currentFilters)) !==
      serializedFiltersJson;
  // Detach learned fingerprint whenever a user repurposes a learned rule's filters
  const nextSourceFingerprint = filtersChanged
    ? null
    : current.source_fingerprint;
  const nextEnabled =
    input.enabled !== undefined ? input.enabled : Boolean(current.enabled);

  const updatedRes = await client.query(
    `UPDATE public.rules
     SET name = $4::text,
         priority = $5::integer,
         filters = $6::jsonb,
         category_id = $7::uuid,
         enabled = $8::boolean,
         source_fingerprint = $9::text,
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
       priority,
       name,
       filters,
       category_id,
       enabled,
       source_fingerprint,
       created_at,
       revision::text AS revision`,
    [
      current.workspace_id,
      current.scope_id,
      current.id,
      nextName,
      nextPriority,
      serializedFiltersJson,
      nextCategoryId,
      nextEnabled,
      nextSourceFingerprint,
    ],
  );

  // Any manual edit or explicit detach marks a linked pack entry as 'detached'
  // while preserving the version entry so future reinstall/upgrade never duplicates or overwrites it.
  await client.query(
    `UPDATE public.rule_pack_entries
     SET state = 'detached',
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND rule_id = $3::uuid
       AND state <> 'detached'`,
    [current.workspace_id, current.scope_id, current.id],
  );

  const packRes = await client.query(
    `SELECT
       pack_id AS rpe_pack_id,
       pack_version AS rpe_pack_version,
       rule_key AS rpe_rule_key,
       category_key AS rpe_category_key,
       state AS rpe_state
     FROM public.rule_pack_entries
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND rule_id = $3::uuid
     LIMIT 1`,
    [current.workspace_id, current.scope_id, current.id],
  );
  const packRow = packRes.rows[0] as
    | Pick<
        RuleDbRow,
        | "rpe_pack_id"
        | "rpe_pack_version"
        | "rpe_rule_key"
        | "rpe_category_key"
        | "rpe_state"
      >
    | undefined;

  return mapRuleRow({
    ...(updatedRes.rows[0] as unknown as RuleDbRow),
    ...(packRow ?? {}),
  });
}

export async function deleteRuleCore(tx: LedgerTx, id: Id): Promise<void> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid rule id: expected UUID", {
      code: "INVALID_RULE_ID",
    });
  }

  const client = getQueryClient(tx);
  const lookupRes = await client.query(
    `SELECT workspace_id, scope_id
     FROM public.rules
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const coords = lookupRes.rows[0] as
    | { workspace_id: string; scope_id: string }
    | undefined;
  if (!coords) {
    throw new NotFoundError("Rule not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await acquireScopeAdvisoryLock(
    client,
    "rules",
    coords.workspace_id,
    coords.scope_id,
  );

  // Preserve rule_pack_entries tombstone (detached with rule_id = NULL) so reinstall
  // does not resurrect a user-deleted pack rule, and clear FK references on category_origins.
  await client.query(
    `UPDATE public.rule_pack_entries
     SET rule_id = NULL,
         state = 'detached',
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND rule_id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );

  await client.query(
    `UPDATE public.category_origins
     SET rule_id = NULL,
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND rule_id = $3::uuid`,
    [coords.workspace_id, coords.scope_id, id],
  );

  const deletedRes = await client.query(
    `DELETE FROM public.rules
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING id`,
    [coords.workspace_id, coords.scope_id, id],
  );
  if (deletedRes.rows.length === 0) {
    throw new NotFoundError("Rule not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}
