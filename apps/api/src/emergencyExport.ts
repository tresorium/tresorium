import crypto from "node:crypto";
import type { OutgoingHttpHeaders } from "node:http";
import {
  API_PREFIX,
  EmergencyVaultBundleBodySchema,
  EmergencyVaultExportBodySchema,
  validateInput,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoForbiddenVaultSecrets,
  assertPublicCryptoAddress,
  ConflictError,
  type CryptoChain,
  type Ctx,
  type Currency,
  currencyScale,
  type Day,
  EMERGENCY_SECTIONS,
  type EmergencySection,
  ForbiddenError,
  type Id,
  NotFoundError,
  normalizeCryptoChain,
  type Scope,
  VAULT_SECRET_DETECTION_LIMITATION_NOTE,
  ValidationError,
  type View,
  type Visibility,
  validateVaultItem,
} from "@tresorium/core";
import { getDefaultScopePool, type ScopeDb, withScope } from "@tresorium/db";
import {
  configure as configureZipJs,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { authorize } from "./access.js";
import {
  type AgeEncryptOptions,
  encryptForRecipient,
  validateAgePublicRecipient,
} from "./age.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { getAuthRuntime } from "./auth.js";
import type { BootstrapDb } from "./bootstrap.js";
import { formatV1Error, registerV1CustomRouteMetadata } from "./routes.js";
import {
  consumeSensitiveExportGrant,
  normalizeEmergencyVaultSelection,
  verifyLiveMembershipEpoch,
} from "./sensitiveExport.js";
import { type Envelope, type KekKeyring, open } from "./vault.js";
import {
  readActiveMembershipEpoch,
  rejectForeignScopeOverride,
  visibleScopes,
} from "./visibility.js";

export type VaultAmountMode = "none" | "approximate" | "full";
export type VaultSelectionMode = "explicit" | "all_in_view";

export interface VaultSelection {
  readonly view: View;
  readonly amounts: VaultAmountMode;
  readonly locations: boolean;
  readonly addresses: boolean;
  readonly ids: readonly Id[];
  readonly inventoryIds?: readonly Id[];
  readonly selectionMode?: VaultSelectionMode;
}

export interface RenderEmergencyOptions {
  readonly pool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly keyring?: KekKeyring;
  readonly asOf?: Day;
  readonly onBeforeRelease?: () => Promise<void> | void;
  readonly onAfterAudit?: () => Promise<void> | void;
  readonly onLockedHandoff?: () => Promise<void> | void;
  readonly ageOptions?: AgeEncryptOptions;
}

configureZipJs({ useWebWorkers: false });

export interface RegisterEmergencyExportRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly onBeforeRelease?: () => Promise<void> | void;
  readonly onAfterAudit?: () => Promise<void> | void;
  readonly onLockedHandoff?: () => Promise<void> | void;
}

export const MAX_EMERGENCY_EXPORT_ITEMS = 500 as const;

export interface EmergencyExportItemProjection {
  readonly id: Id;
  readonly visibility: Visibility;
  readonly section: EmergencySection;
  readonly label: string;
  readonly contact: string | null;
  readonly instruction: string | null;
  readonly last4: string | null;
  readonly location: string | null;
  readonly publicAddress: string | null;
  readonly network: CryptoChain | null;
  readonly reviewOn: Day | null;
  readonly revision: string;
}

export interface EmergencyExportAccountProjection {
  readonly id: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: string;
  readonly currency: Currency;
  readonly displayBalance: string | null;
  readonly last4List: readonly string[];
}

export interface EmergencyExportLoanProjection {
  readonly id: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly lender: string | null;
  readonly loanKind: string;
  readonly currency: Currency;
  readonly displayBalance: string | null;
}

export interface EmergencyReleaseRevisionSnapshot {
  readonly selectionMode: VaultSelectionMode;
  readonly scopeIds: readonly Id[];
  readonly asOf: Day;
  readonly amounts: VaultAmountMode;
  readonly emergencyItems: ReadonlyMap<Id, string>;
  readonly accounts: ReadonlyMap<Id, string>;
  readonly accountBalances: ReadonlyMap<Id, string | null>;
  readonly paymentMethods: ReadonlyMap<Id, string>;
  readonly portfolios: ReadonlyMap<Id, string>;
  readonly bonds: ReadonlyMap<Id, string>;
  readonly crypto: ReadonlyMap<Id, string>;
  readonly cryptoManual: ReadonlyMap<Id, string>;
  readonly metals: ReadonlyMap<Id, string>;
  readonly properties: ReadonlyMap<Id, string>;
  readonly loans: ReadonlyMap<Id, string>;
  readonly policies: ReadonlyMap<Id, string>;
}

export interface EmergencyExportProjection {
  readonly version: "emergency-vault.v1";
  readonly generatedAt: string;
  readonly asOf: Day;
  readonly view: View;
  readonly amounts: VaultAmountMode;
  readonly locationsIncluded: boolean;
  readonly addressesIncluded: boolean;
  readonly items: readonly EmergencyExportItemProjection[];
  readonly accounts: readonly EmergencyExportAccountProjection[];
  readonly portfolios: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly name: string;
    readonly brokerName: string | null;
    readonly taxWrapper: string;
    readonly currency: string;
  }>;
  readonly bonds: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly series: string;
    readonly units: number;
    readonly boughtOn: Day;
  }>;
  readonly crypto: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly chain: string;
    readonly label: string;
    readonly publicAddress: string | null;
  }>;
  readonly metals: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly metalCode: string;
    readonly name: string;
    readonly form: string;
    readonly units: number;
  }>;
  readonly properties: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly assetKind: "real_estate" | "vehicle";
    readonly name: string;
    readonly currency: string;
  }>;
  readonly loans: readonly EmergencyExportLoanProjection[];
  readonly policies: ReadonlyArray<{
    readonly id: Id;
    readonly visibility: Visibility;
    readonly name: string;
    readonly kind: string;
    readonly provider: string | null;
    readonly policyNumber: string | null;
    readonly endsOn: Day | null;
  }>;
  readonly secretDetectionLimitationNote: string;
  readonly itemRevisionSnapshot: ReadonlyMap<Id, string>;
  readonly releaseSnapshot: EmergencyReleaseRevisionSnapshot;
  readonly auditScope: Scope | null;
  readonly auditScopes: readonly Scope[];
}

interface RawEmergencyItemRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly section: EmergencySection;
  readonly key_id: string;
  readonly dek_version: number;
  readonly nonce: Buffer;
  readonly tag: Buffer;
  readonly ciphertext: Buffer;
  readonly review_on: Date | string | null;
  readonly revision: string;
}

const ASCII_LAST4_RE = /^[0-9]{4}$/;

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return assertIsoDay(value.toISOString().slice(0, 10));
  return assertIsoDay(String(value).slice(0, 10));
}

function groupDigitsWithSpaces(digits: string): string {
  const neg = digits.startsWith("-");
  const body = neg ? digits.slice(1) : digits;
  const parts: string[] = [];
  for (let i = body.length; i > 0; i -= 3) {
    parts.push(body.slice(Math.max(0, i - 3), i));
  }
  return `${neg ? "-" : ""}${parts.reverse().join(" ")}`;
}

/**
 * Pure bigint rounding to nearest thousand major units (half-away-from-zero).
 * Example: `12345678n` groszy (123,456.78 PLN) -> `"~123 000 PLN"`.
 */
export function formatApproximateThousand(
  minor: bigint,
  currency: Currency,
): string {
  const decimals = currencyScale(currency);
  const unitFactor = 10n ** BigInt(decimals);
  const thousandMinor = 1000n * unitFactor;
  const sign = minor < 0n ? -1n : 1n;
  const abs = minor < 0n ? -minor : minor;
  const roundedThousands = (abs + thousandMinor / 2n) / thousandMinor;
  const approxMajor = sign * roundedThousands * 1000n;
  return `~${groupDigitsWithSpaces(approxMajor.toString(10))} ${currency}`;
}

/**
 * Pure bigint exact decimal formatting (zero floating point).
 * Example: `12345678n` groszy -> `"123 456.78 PLN"`.
 */
export function formatExactMoney(minor: bigint, currency: Currency): string {
  const decimals = currencyScale(currency);
  const sign = minor < 0n ? "-" : "";
  const abs = minor < 0n ? -minor : minor;
  if (decimals === 0) {
    return `${sign}${groupDigitsWithSpaces(abs.toString(10))} ${currency}`;
  }
  const factor = 10n ** BigInt(decimals);
  const major = abs / factor;
  const frac = (abs % factor).toString(10).padStart(decimals, "0");
  return `${sign}${groupDigitsWithSpaces(major.toString(10))}.${frac} ${currency}`;
}

function formatMoneyForMode(
  minor: bigint,
  currency: Currency,
  mode: VaultAmountMode,
): string | null {
  if (mode === "none") return null;
  if (mode === "approximate") return formatApproximateThousand(minor, currency);
  return formatExactMoney(minor, currency);
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function assertCleanProjectionField(
  value: string | null | undefined,
  field: string,
): void {
  if (!value) return;
  assertNoForbiddenVaultSecrets(value, field);
}

/**
 * Builds the RLS-scoped Emergency Vault projection:
 * - Enforces explicit item (`ids`) AND inventory (`inventoryIds`) selection (C2)
 * - Returns 404 if any requested item or inventory ID is foreign or outside `view`
 * - Decrypts & re-validates EVERY vault item and EVERY projected inventory field
 *   (including policy numbers and crypto public addresses) against §7.4 rules (I4)
 * - Uses canonical ledger balance rules (`opening_state`, `opening_balance_on`, `asOf`) (I5)
 * - Preserves crypto `network` for lossless offline JSON round-tripping (I6)
 * - Captures full revision snapshots across items and projected inventory (C3)
 */
export async function buildEmergencyProjection(
  ctx: Ctx,
  selection: VaultSelection,
  epoch: bigint,
  options: RenderEmergencyOptions = {},
): Promise<EmergencyExportProjection> {
  const normalized = normalizeEmergencyVaultSelection({
    view: selection.view,
    amounts: selection.amounts,
    locations: selection.locations,
    addresses: selection.addresses,
    ...(selection.selectionMode !== undefined
      ? { selectionMode: selection.selectionMode }
      : {}),
    ids: [...selection.ids],
    inventoryIds: [...(selection.inventoryIds ?? [])],
  });

  const { view, amounts, locations, addresses, selectionMode } = normalized;
  const requestedItemIds = normalized.ids;
  const requestedInventoryIds = normalized.inventoryIds;
  const requestedInventorySet = new Set(requestedInventoryIds);
  const isExplicitMode = selectionMode === "explicit";

  const pool = options.pool ?? (await getDefaultScopePool());

  const projection = await withScope(
    ctx,
    async (tx) => {
      const liveEpoch = await readActiveMembershipEpoch(tx);
      if (liveEpoch !== epoch) {
        throw new ForbiddenError(
          "Workspace membership epoch changed during Emergency Vault projection",
          { code: "MEMBERSHIP_EPOCH_CHANGED" },
        );
      }

      const tzRes = await tx.client.query<{ timezone: string }>(
        `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
      );
      const asOf: Day =
        options.asOf !== undefined
          ? assertIsoDay(options.asOf)
          : getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");

      const scopeIds = await visibleScopes(tx, view);

      // Load all visible scope descriptors so audit attribution reflects the
      // ACTUAL exported rows' scopes (I9), never defaulting a shared-only
      // export under view="all" to the caller's private scope.
      const orderedScopes: Scope[] = [];
      if (scopeIds.length > 0) {
        const scopeRes = await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE id = ANY($1::uuid[])
           ORDER BY (CASE WHEN visibility = $2::text THEN 0 ELSE 1 END) ASC, id ASC`,
          [scopeIds, view === "ours" ? "shared" : "private"],
        );
        for (const sRow of scopeRes.rows) {
          orderedScopes.push({
            workspace_id: sRow.workspace_id,
            scope_id: sRow.id,
            owner_user_id: sRow.owner_user_id,
            visibility: sRow.visibility,
          });
        }
      }
      const touchedScopeIds = new Set<string>();
      const resolveExportAuditScopes = (): readonly Scope[] => {
        if (touchedScopeIds.size > 0) {
          const matched = orderedScopes.filter((s) =>
            touchedScopeIds.has(s.scope_id),
          );
          if (matched.length > 0) return matched;
        }
        return orderedScopes.length > 0 ? [orderedScopes[0]!] : [];
      };

      // 1. Emergency items selection
      const shouldLoadItems = !isExplicitMode || requestedItemIds.length > 0;
      const rawItemRows =
        !shouldLoadItems || scopeIds.length === 0
          ? []
          : (
              await tx.client.query<RawEmergencyItemRow>(
                `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                        section, key_id, dek_version, nonce, tag, ciphertext,
                        review_on, revision::text AS revision
                 FROM public.emergency_items
                 WHERE scope_id = ANY($1::uuid[])
                 ORDER BY section ASC, created_at ASC, id ASC`,
                [scopeIds],
              )
            ).rows;

      const byLowerItemId = new Map<string, RawEmergencyItemRow>();
      for (const row of rawItemRows) {
        byLowerItemId.set(row.id.toLowerCase(), row);
      }

      let selectedRows: RawEmergencyItemRow[];
      if (isExplicitMode) {
        selectedRows = [];
        for (const reqId of requestedItemIds) {
          const found = byLowerItemId.get(reqId);
          if (!found) {
            throw new NotFoundError(
              "Requested Emergency Vault item was not found in your selected view",
              { code: "NOT_FOUND" },
            );
          }
          selectedRows.push(found);
        }
      } else {
        if (rawItemRows.length > MAX_EMERGENCY_EXPORT_ITEMS) {
          throw new ValidationError(
            `Emergency Vault export exceeds maximum of ${MAX_EMERGENCY_EXPORT_ITEMS} items; select specific items explicitly`,
            { code: "VAULT_EXPORT_TOO_MANY_ITEMS" },
          );
        }
        selectedRows = rawItemRows;
      }

      const items: EmergencyExportItemProjection[] = [];
      const itemRevisionSnapshot = new Map<Id, string>();
      for (const row of selectedRows) {
        const envelope: Envelope = {
          keyId: row.key_id,
          version: Number(row.dek_version),
          nonce: new Uint8Array(row.nonce),
          tag: new Uint8Array(row.tag),
          ciphertext: new Uint8Array(row.ciphertext),
        };
        const plaintext = await open(
          tx,
          {
            workspace_id: row.workspace_id,
            scope_id: row.scope_id,
            owner_user_id: row.owner_user_id,
            visibility: row.visibility,
          },
          row.id,
          envelope,
          { ...(options.keyring ? { keyring: options.keyring } : {}) },
        );
        let validatedItem: ReturnType<typeof validateVaultItem>;
        try {
          const parsed = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
          ) as { v?: unknown; item?: unknown };
          if (!parsed || parsed.v !== 1 || !("item" in parsed)) {
            throw new ValidationError("Corrupted Emergency Vault item payload", {
              code: "VAULT_CORRUPTED_PAYLOAD",
            });
          }
          validatedItem = validateVaultItem(parsed.item);
        } finally {
          plaintext.fill(0);
        }

        if (validatedItem.section !== row.section) {
          throw new ValidationError(
            "Emergency Vault item section mismatch during export",
            { code: "VAULT_SECTION_MISMATCH" },
          );
        }

        const projectedAddress = addresses ? validatedItem.publicAddress : null;
        const projectedNetwork =
          addresses && projectedAddress !== null
            ? (validatedItem.network ?? null)
            : null;

        const projectedItem: EmergencyExportItemProjection = {
          id: row.id,
          visibility: row.visibility,
          section: validatedItem.section,
          label: validatedItem.label,
          contact: validatedItem.contact,
          instruction: validatedItem.instruction,
          last4: validatedItem.last4,
          location: locations ? validatedItem.location : null,
          publicAddress: projectedAddress,
          network: projectedNetwork,
          reviewOn: toIsoDayOrNull(row.review_on),
          revision: row.revision,
        };
        // Re-validate projected fields after assembly
        assertCleanProjectionField(projectedItem.label, "label");
        assertCleanProjectionField(projectedItem.contact, "contact");
        assertCleanProjectionField(projectedItem.instruction, "instruction");
        assertCleanProjectionField(projectedItem.location, "location");
        items.push(projectedItem);
        itemRevisionSnapshot.set(row.id, row.revision);
        touchedScopeIds.add(row.scope_id);
      }

      const accountsRev = new Map<Id, string>();
      const accountBalances = new Map<Id, string | null>();
      const paymentMethodsRev = new Map<Id, string>();
      const portfoliosRev = new Map<Id, string>();
      const bondsRev = new Map<Id, string>();
      const cryptoRev = new Map<Id, string>();
      const cryptoManualRev = new Map<Id, string>();
      const metalsRev = new Map<Id, string>();
      const propertiesRev = new Map<Id, string>();
      const loansRev = new Map<Id, string>();
      const policiesRev = new Map<Id, string>();

      const shouldLoadInventory =
        !isExplicitMode || requestedInventoryIds.length > 0;

      if (!shouldLoadInventory || scopeIds.length === 0) {
        if (isExplicitMode && requestedInventoryIds.length > 0) {
          throw new NotFoundError(
            "Requested inventory reference was not found in your selected view",
            { code: "NOT_FOUND" },
          );
        }
        const resolvedScopes = resolveExportAuditScopes();
        return {
          version: "emergency-vault.v1" as const,
          generatedAt: new Date().toISOString(),
          asOf,
          view,
          amounts,
          locationsIncluded: locations,
          addressesIncluded: addresses,
          items,
          accounts: [],
          portfolios: [],
          bonds: [],
          crypto: [],
          metals: [],
          properties: [],
          loans: [],
          policies: [],
          secretDetectionLimitationNote: VAULT_SECRET_DETECTION_LIMITATION_NOTE,
          itemRevisionSnapshot,
          releaseSnapshot: {
            selectionMode,
            scopeIds,
            asOf,
            amounts,
            emergencyItems: itemRevisionSnapshot,
            accounts: accountsRev,
            accountBalances,
            paymentMethods: paymentMethodsRev,
            portfolios: portfoliosRev,
            bonds: bondsRev,
            crypto: cryptoRev,
            cryptoManual: cryptoManualRev,
            metals: metalsRev,
            properties: propertiesRev,
            loans: loansRev,
            policies: policiesRev,
          },
          auditScope: resolvedScopes[0] ?? null,
          auditScopes: resolvedScopes,
        };
      }

      const matchedInventoryIds = new Set<string>();
      const includeInventoryRow = (id: string): boolean => {
        if (!isExplicitMode) return true;
        const lower = id.toLowerCase();
        if (requestedInventorySet.has(lower)) {
          matchedInventoryIds.add(lower);
          return true;
        }
        return false;
      };

      // 2. Accounts using canonical ledger balance rules (`accounts.ts`: opening_state, opening_balance_on, asOf)
      const accountsRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        name: string;
        kind: string;
        currency: Currency;
        opening_state: "known" | "unknown";
        balance_minor: string | null;
        revision: string;
      }>(
        `SELECT a.id,
                a.scope_id,
                a.visibility,
                a.name,
                a.kind,
                a.currency,
                a.opening_state,
                a.revision::text AS revision,
                CASE
                  WHEN a.opening_state = 'unknown' THEN NULL
                  WHEN $2::date < a.opening_balance_on THEN '0'
                  ELSE (
                    a.opening_balance_minor::numeric + COALESCE((
                      SELECT SUM(t.amount_minor)
                      FROM public.transactions AS t
                      WHERE t.workspace_id = a.workspace_id
                        AND t.scope_id = a.scope_id
                        AND t.account_id = a.id
                        AND t.status = 'posted'
                        AND t.booked_on >= a.opening_balance_on
                        AND t.booked_on <= $2::date
                    ), 0)
                  )::text
                END AS balance_minor
         FROM public.accounts AS a
         WHERE a.scope_id = ANY($1::uuid[])
           AND a.archived_at IS NULL
         ORDER BY a.name ASC, a.id ASC`,
        [scopeIds, asOf],
      );
      const selectedAccountsRows = accountsRes.rows.filter((a) =>
        includeInventoryRow(a.id),
      );
      const selectedAccountIds = selectedAccountsRows.map((a) => a.id);

      const last4ByAccount = new Map<string, string[]>();
      if (selectedAccountIds.length > 0) {
        const methodsRes = await tx.client.query<{
          id: string;
          account_id: string;
          last4: string | null;
          revision: string;
        }>(
          `SELECT id, account_id, last4, revision::text AS revision
           FROM public.payment_methods
           WHERE scope_id = ANY($1::uuid[])
             AND account_id = ANY($2::uuid[])
             AND archived_at IS NULL
             AND last4 IS NOT NULL
           ORDER BY last4 ASC`,
          [scopeIds, selectedAccountIds],
        );
        for (const m of methodsRes.rows) {
          paymentMethodsRev.set(m.id, m.revision);
          if (!m.last4) continue;
          if (!ASCII_LAST4_RE.test(m.last4)) {
            throw new ValidationError(
              "Projected payment method last4 failed 4-digit validation",
              { code: "VAULT_SECRET_FORBIDDEN" },
            );
          }
          const arr = last4ByAccount.get(m.account_id) ?? [];
          arr.push(m.last4);
          last4ByAccount.set(m.account_id, arr);
        }
      }

      const accounts: EmergencyExportAccountProjection[] =
        selectedAccountsRows.map((a) => {
          assertCleanProjectionField(a.name, "account.name");
          accountsRev.set(a.id, a.revision);
          accountBalances.set(
            a.id,
            a.opening_state === "unknown" ? null : a.balance_minor,
          );
          touchedScopeIds.add(a.scope_id);
          let displayBalance: string | null = null;
          if (amounts !== "none") {
            if (a.opening_state === "unknown" || a.balance_minor === null) {
              displayBalance = "Unknown (opening balance unconfirmed)";
            } else {
              displayBalance = formatMoneyForMode(
                BigInt(a.balance_minor),
                a.currency,
                amounts,
              );
            }
          }
          return {
            id: a.id,
            visibility: a.visibility,
            name: a.name,
            kind: a.kind,
            currency: a.currency,
            displayBalance,
            last4List: last4ByAccount.get(a.id) ?? [],
          };
        });

      // 3. Portfolios
      const portfoliosRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        name: string;
        broker_name: string | null;
        tax_wrapper: string;
        currency: string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, name, broker_name, tax_wrapper, currency, revision::text AS revision
         FROM public.portfolios
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY name ASC, id ASC`,
        [scopeIds],
      );
      const portfolios = portfoliosRes.rows
        .filter((p) => includeInventoryRow(p.id))
        .map((p) => {
          assertCleanProjectionField(p.name, "portfolio.name");
          assertCleanProjectionField(p.broker_name, "portfolio.brokerName");
          portfoliosRev.set(p.id, p.revision);
          touchedScopeIds.add(p.scope_id);
          return {
            id: p.id,
            visibility: p.visibility,
            name: p.name,
            brokerName: p.broker_name,
            taxWrapper: p.tax_wrapper,
            currency: p.currency,
          };
        });

      // 4. Treasury Bonds
      const bondsRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        series: string;
        units: number;
        bought_on: Date | string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, series, units, bought_on, revision::text AS revision
         FROM public.bond_positions
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL AND redeemed_on IS NULL
         ORDER BY series ASC, bought_on ASC, id ASC`,
        [scopeIds],
      );
      const bonds = bondsRes.rows
        .filter((b) => includeInventoryRow(b.id))
        .map((b) => {
          assertCleanProjectionField(b.series, "bond.series");
          bondsRev.set(b.id, b.revision);
          touchedScopeIds.add(b.scope_id);
          return {
            id: b.id,
            visibility: b.visibility,
            series: b.series,
            units: Number(b.units),
            boughtOn: toIsoDayOrNull(b.bought_on)!,
          };
        });

      // 5. Observed Crypto Addresses + Manual Crypto Positions (C2 parity with inventory UI!)
      const cryptoAddrRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        chain: string;
        label: string;
        address: string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, chain, label, address, revision::text AS revision
         FROM public.crypto_addresses
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY chain ASC, label ASC, id ASC`,
        [scopeIds],
      );
      const cryptoManualRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        chain: string;
        symbol: string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, chain, symbol, revision::text AS revision
         FROM public.crypto_manual_positions
         WHERE scope_id = ANY($1::uuid[])
         ORDER BY chain ASC, symbol ASC, id ASC`,
        [scopeIds],
      );
      const cryptoList = [
        ...cryptoAddrRes.rows
          .filter((c) => includeInventoryRow(c.id))
          .map((c) => {
            assertCleanProjectionField(c.label, "crypto.label");
            let safeAddress: string | null = null;
            if (addresses) {
              assertNoForbiddenVaultSecrets(c.address, "crypto.publicAddress");
              const chain = normalizeCryptoChain(c.chain);
              const validated = assertPublicCryptoAddress(chain, c.address);
              safeAddress = validated.address;
            }
            cryptoRev.set(c.id, c.revision);
            touchedScopeIds.add(c.scope_id);
            return {
              id: c.id,
              visibility: c.visibility,
              chain: c.chain,
              label: c.label,
              publicAddress: safeAddress,
            };
          }),
        ...cryptoManualRes.rows
          .filter((c) => includeInventoryRow(c.id))
          .map((c) => {
            assertCleanProjectionField(c.symbol, "crypto.symbol");
            cryptoManualRev.set(c.id, c.revision);
            touchedScopeIds.add(c.scope_id);
            return {
              id: c.id,
              visibility: c.visibility,
              chain: c.chain,
              label: c.symbol,
              publicAddress: null,
            };
          }),
      ];

      // 6. Precious Metals
      const metalsRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        metal_code: string;
        name: string;
        form: string;
        units: number;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, metal_code, name, form, units, revision::text AS revision
         FROM public.metal_lots
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY metal_code ASC, name ASC, id ASC`,
        [scopeIds],
      );
      const metals = metalsRes.rows
        .filter((m) => includeInventoryRow(m.id))
        .map((m) => {
          assertCleanProjectionField(m.name, "metal.name");
          assertCleanProjectionField(m.form, "metal.form");
          metalsRev.set(m.id, m.revision);
          touchedScopeIds.add(m.scope_id);
          return {
            id: m.id,
            visibility: m.visibility,
            metalCode: m.metal_code,
            name: m.name,
            form: m.form,
            units: Number(m.units),
          };
        });

      // 7. Properties & Vehicles
      const propertiesRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        asset_kind: "real_estate" | "vehicle";
        name: string;
        currency: string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, asset_kind, name, currency, revision::text AS revision
         FROM public.properties
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY asset_kind ASC, name ASC, id ASC`,
        [scopeIds],
      );
      const properties = propertiesRes.rows
        .filter((p) => includeInventoryRow(p.id))
        .map((p) => {
          assertCleanProjectionField(p.name, "property.name");
          propertiesRev.set(p.id, p.revision);
          touchedScopeIds.add(p.scope_id);
          return {
            id: p.id,
            visibility: p.visibility,
            assetKind: p.asset_kind,
            name: p.name,
            currency: p.currency,
          };
        });

      // 8. Loans
      const loansRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        name: string;
        lender: string | null;
        loan_kind: string;
        currency: Currency;
        current_balance_minor: string;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, name, lender, loan_kind, currency,
                current_balance_minor::text AS current_balance_minor,
                revision::text AS revision
         FROM public.loans
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY name ASC, id ASC`,
        [scopeIds],
      );
      const loans: EmergencyExportLoanProjection[] = loansRes.rows
        .filter((l) => includeInventoryRow(l.id))
        .map((l) => {
          assertCleanProjectionField(l.name, "loan.name");
          assertCleanProjectionField(l.lender, "loan.lender");
          loansRev.set(l.id, l.revision);
          touchedScopeIds.add(l.scope_id);
          return {
            id: l.id,
            visibility: l.visibility,
            name: l.name,
            lender: l.lender,
            loanKind: l.loan_kind,
            currency: l.currency,
            displayBalance: formatMoneyForMode(
              BigInt(l.current_balance_minor),
              l.currency,
              amounts,
            ),
          };
        });

      // 9. Policies & Contracts (strictly re-validate policyNumber too!)
      const contractsRes = await tx.client.query<{
        id: string;
        scope_id: string;
        visibility: Visibility;
        name: string;
        kind: string;
        provider: string | null;
        policy_number: string | null;
        ends_on: Date | string | null;
        revision: string;
      }>(
        `SELECT id, scope_id, visibility, name, kind, provider, policy_number, ends_on,
                revision::text AS revision
         FROM public.contracts
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
         ORDER BY name ASC, id ASC`,
        [scopeIds],
      );
      const policies = contractsRes.rows
        .filter((c) => includeInventoryRow(c.id))
        .map((c) => {
          assertCleanProjectionField(c.name, "policy.name");
          assertCleanProjectionField(c.provider, "policy.provider");
          assertCleanProjectionField(c.policy_number, "policy.policyNumber");
          policiesRev.set(c.id, c.revision);
          touchedScopeIds.add(c.scope_id);
          return {
            id: c.id,
            visibility: c.visibility,
            name: c.name,
            kind: c.kind,
            provider: c.provider,
            policyNumber: c.policy_number,
            endsOn: toIsoDayOrNull(c.ends_on),
          };
        });

      // Enforce 404 if ANY explicitly requested inventory ID was missing/foreign/out-of-view
      if (isExplicitMode) {
        for (const reqInvId of requestedInventoryIds) {
          if (!matchedInventoryIds.has(reqInvId)) {
            throw new NotFoundError(
              "Requested inventory reference was not found in your selected view",
              { code: "NOT_FOUND" },
            );
          }
        }
      }

      const resolvedScopes = resolveExportAuditScopes();
      return {
        version: "emergency-vault.v1" as const,
        generatedAt: new Date().toISOString(),
        asOf,
        view,
        amounts,
        locationsIncluded: locations,
        addressesIncluded: addresses,
        items,
        accounts,
        portfolios,
        bonds,
        crypto: cryptoList,
        metals,
        properties,
        loans,
        policies,
        secretDetectionLimitationNote: VAULT_SECRET_DETECTION_LIMITATION_NOTE,
        itemRevisionSnapshot,
        releaseSnapshot: {
          selectionMode,
          scopeIds,
          asOf,
          amounts,
          emergencyItems: itemRevisionSnapshot,
          accounts: accountsRev,
          accountBalances,
          paymentMethods: paymentMethodsRev,
          portfolios: portfoliosRev,
          bonds: bondsRev,
          crypto: cryptoRev,
          cryptoManual: cryptoManualRev,
          metals: metalsRev,
          properties: propertiesRev,
          loans: loansRev,
          policies: policiesRev,
        },
        auditScope: resolvedScopes[0] ?? null,
        auditScopes: resolvedScopes,
      };
    },
    { pool, expectedEpoch: epoch },
  );

  return projection;
}

type InventoryRevisionKey = keyof Pick<
  EmergencyReleaseRevisionSnapshot,
  | "emergencyItems"
  | "accounts"
  | "paymentMethods"
  | "portfolios"
  | "bonds"
  | "crypto"
  | "cryptoManual"
  | "metals"
  | "properties"
  | "loans"
  | "policies"
>;

const INVENTORY_TABLE_CHECKS: ReadonlyArray<{
  readonly table: string;
  readonly key: InventoryRevisionKey;
  readonly activeFilterSql: string;
  readonly lockClause: "FOR SHARE" | "FOR UPDATE";
}> = [
  {
    table: "emergency_items",
    key: "emergencyItems",
    activeFilterSql: "TRUE",
    lockClause: "FOR SHARE",
  },
  // FOR UPDATE on selected accounts conflicts with FK FOR KEY SHARE locks acquired
  // by concurrent INSERT INTO transactions / payment_methods, preventing balance
  // or payment-method drift until the HTTP release handoff finishes.
  {
    table: "accounts",
    key: "accounts",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR UPDATE",
  },
  {
    table: "payment_methods",
    key: "paymentMethods",
    activeFilterSql: "archived_at IS NULL AND last4 IS NOT NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "portfolios",
    key: "portfolios",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "bond_positions",
    key: "bonds",
    activeFilterSql: "archived_at IS NULL AND redeemed_on IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "crypto_addresses",
    key: "crypto",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "crypto_manual_positions",
    key: "cryptoManual",
    activeFilterSql: "TRUE",
    lockClause: "FOR SHARE",
  },
  {
    table: "metal_lots",
    key: "metals",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "properties",
    key: "properties",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "loans",
    key: "loans",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
  {
    table: "contracts",
    key: "policies",
    activeFilterSql: "archived_at IS NULL",
    lockClause: "FOR SHARE",
  },
];

function normalizeSnapshotArg(
  snapshotOrItemMap: EmergencyReleaseRevisionSnapshot | ReadonlyMap<Id, string>,
): EmergencyReleaseRevisionSnapshot {
  if (snapshotOrItemMap instanceof Map) {
    return {
      selectionMode: "explicit",
      scopeIds: [],
      asOf: assertIsoDay(new Date().toISOString().slice(0, 10)),
      amounts: "none",
      emergencyItems: snapshotOrItemMap,
      accounts: new Map(),
      accountBalances: new Map(),
      paymentMethods: new Map(),
      portfolios: new Map(),
      bonds: new Map(),
      crypto: new Map(),
      cryptoManual: new Map(),
      metals: new Map(),
      properties: new Map(),
      loans: new Map(),
      policies: new Map(),
    };
  }
  return snapshotOrItemMap as EmergencyReleaseRevisionSnapshot;
}

/**
 * Re-verifies active membership epoch (holding a row-level `FOR SHARE` lock on
 * `public.memberships` via `app_rls.lock_caller_membership_for_release`), locks
 * and verifies revisions across all 11 projected tables, verifies `payment_methods`
 * membership and canonical ledger balances for selected accounts, and keeps ALL
 * row-level locks held across `onLockedRelease()` (e.g. HTTP response handoff)
 * before committing the scoped transaction (C3).
 */
export async function recheckAndHoldLocksForRelease<T>(
  ctx: Ctx,
  epoch: bigint,
  snapshotOrItemMap: EmergencyReleaseRevisionSnapshot | ReadonlyMap<Id, string>,
  onLockedRelease: () => Promise<T>,
  options: RenderEmergencyOptions & { readonly runBeforeReleaseHook?: boolean } = {},
): Promise<T> {
  if (options.runBeforeReleaseHook !== false && options.onBeforeRelease) {
    await options.onBeforeRelease();
  }

  await verifyLiveMembershipEpoch(ctx, epoch, {
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.pool ? { pool: options.pool } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
  });

  const snapshot = normalizeSnapshotArg(snapshotOrItemMap);
  const pool = options.pool ?? (await getDefaultScopePool());

  return withScope(
    ctx,
    async (tx) => {
      // 1. Acquire row-level FOR SHARE lock on the caller's membership row and
      // verify exact epoch. Blocks concurrent revocation/epoch bump until
      // `onLockedRelease()` completes and this transaction commits.
      const lockRes = await tx.client.query<{ ok: boolean }>(
        `SELECT app_rls.lock_caller_membership_for_release($1::bigint) AS ok`,
        [epoch.toString(10)],
      );
      if (!lockRes.rows[0]?.ok) {
        throw new ForbiddenError(
          "Workspace membership was revoked or epoch changed before Emergency Vault release",
          { code: "MEMBERSHIP_EPOCH_CHANGED" },
        );
      }

      // 2. Lock and verify revisions of every selected item & inventory row
      for (const entry of INVENTORY_TABLE_CHECKS) {
        const revMap = snapshot[entry.key];
        const ids = [...revMap.keys()].sort();
        if (ids.length > 0) {
          const res = await tx.client.query<{ id: string; revision: string }>(
            `SELECT id, revision::text AS revision
             FROM public.${entry.table}
             WHERE id = ANY($1::uuid[])
               AND ${entry.activeFilterSql}
             ORDER BY id ASC
             ${entry.lockClause}`,
            [ids],
          );
          if (res.rows.length !== ids.length) {
            throw new ConflictError(
              `Selected Emergency Vault record in '${entry.table}' was modified or removed before release`,
              { code: "VAULT_STATE_CHANGED" },
            );
          }
          for (const row of res.rows) {
            if (revMap.get(row.id) !== row.revision) {
              throw new ConflictError(
                `Selected Emergency Vault revision in '${entry.table}' changed before release`,
                { code: "VAULT_STATE_CHANGED" },
              );
            }
          }
        }
        if (
          snapshot.selectionMode === "all_in_view" &&
          snapshot.scopeIds.length > 0 &&
          entry.table !== "payment_methods"
        ) {
          const countRes = await tx.client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM public.${entry.table}
             WHERE scope_id = ANY($1::uuid[])
               AND ${entry.activeFilterSql}`,
            [snapshot.scopeIds],
          );
          if (Number(countRes.rows[0]?.cnt ?? "0") !== ids.length) {
            throw new ConflictError(
              `Emergency Vault scope contents in '${entry.table}' changed before release`,
              { code: "VAULT_STATE_CHANGED" },
            );
          }
        }
      }

      // 3. Verify payment_methods set for all selected accounts (detects newly added
      // or archived payment methods in BOTH explicit and all_in_view modes).
      const selectedAccountIds = [...snapshot.accounts.keys()].sort();
      if (selectedAccountIds.length > 0 && snapshot.scopeIds.length > 0) {
        const pmRes = await tx.client.query<{ id: string }>(
          `SELECT id
           FROM public.payment_methods
           WHERE scope_id = ANY($1::uuid[])
             AND account_id = ANY($2::uuid[])
             AND archived_at IS NULL
             AND last4 IS NOT NULL
           ORDER BY id ASC
           FOR SHARE`,
          [snapshot.scopeIds, selectedAccountIds],
        );
        if (
          pmRes.rows.length !== snapshot.paymentMethods.size ||
          pmRes.rows.some((r) => !snapshot.paymentMethods.has(r.id))
        ) {
          throw new ConflictError(
            "Payment methods for selected Emergency Vault accounts changed before release",
            { code: "VAULT_STATE_CHANGED" },
          );
        }
      }

      // 4. Verify ledger-derived account balances when amounts are exported.
      // Selected accounts are already locked FOR UPDATE above (blocking concurrent
      // INSERT INTO transactions); locking ALL transactions belonging to selected
      // accounts FOR SHARE (regardless of current status or booked_on) blocks
      // concurrent void/edits, pending->posted transitions, AND future/pre-opening
      // booked_on date moves into the [opening_balance_on, asOf] window until
      // response handoff finishes (C3).
      if (snapshot.amounts !== "none" && selectedAccountIds.length > 0) {
        await tx.client.query(
          `SELECT id
           FROM public.transactions
           WHERE account_id = ANY($1::uuid[])
           ORDER BY id ASC
           FOR SHARE`,
          [selectedAccountIds],
        );
        const balRes = await tx.client.query<{
          id: string;
          opening_state: "known" | "unknown";
          balance_minor: string | null;
        }>(
          `SELECT a.id,
                  a.opening_state,
                  CASE
                    WHEN a.opening_state = 'unknown' THEN NULL
                    WHEN $2::date < a.opening_balance_on THEN '0'
                    ELSE (
                      a.opening_balance_minor::numeric + COALESCE((
                        SELECT SUM(t.amount_minor)
                        FROM public.transactions AS t
                        WHERE t.workspace_id = a.workspace_id
                          AND t.scope_id = a.scope_id
                          AND t.account_id = a.id
                          AND t.status = 'posted'
                          AND t.booked_on >= a.opening_balance_on
                          AND t.booked_on <= $2::date
                      ), 0)
                    )::text
                  END AS balance_minor
           FROM public.accounts AS a
           WHERE a.id = ANY($1::uuid[])
             AND a.archived_at IS NULL
           ORDER BY a.id ASC`,
          [selectedAccountIds, snapshot.asOf],
        );
        if (balRes.rows.length !== selectedAccountIds.length) {
          throw new ConflictError(
            "Selected Emergency Vault accounts changed before release",
            { code: "VAULT_STATE_CHANGED" },
          );
        }
        for (const row of balRes.rows) {
          const expected = snapshot.accountBalances.get(row.id) ?? null;
          const actual =
            row.opening_state === "unknown" ? null : row.balance_minor;
          if (actual !== expected) {
            throw new ConflictError(
              "Ledger-derived account balance changed before Emergency Vault release",
              { code: "VAULT_STATE_CHANGED" },
            );
          }
        }
      }

      if (options.onLockedHandoff) {
        await options.onLockedHandoff();
      }

      return await onLockedRelease();
    },
    { pool, expectedEpoch: epoch },
  );
}

/**
 * Re-verifies active membership epoch AND row-locked (`FOR SHARE`/`FOR UPDATE`)
 * revisions, payment methods, and ledger balances of BOTH selected Emergency
 * Vault items AND every projected inventory entity right before releasing bytes.
 */
export async function recheckBeforeEmergencyRelease(
  ctx: Ctx,
  epoch: bigint,
  snapshotOrItemMap: EmergencyReleaseRevisionSnapshot | ReadonlyMap<Id, string>,
  options: RenderEmergencyOptions & { readonly runBeforeReleaseHook?: boolean } = {},
): Promise<void> {
  await recheckAndHoldLocksForRelease(
    ctx,
    epoch,
    snapshotOrItemMap,
    async () => undefined,
    options,
  );
}

const VIEW_LABELS: Readonly<Record<View, string>> = {
  mine: "My wealth (Private)",
  ours: "Shared (Household)",
  all: "My + Shared",
};

const SECTION_LABELS: Readonly<Record<EmergencySection, string>> = {
  banks: "Banks",
  brokers: "Brokers",
  bonds: "Treasury Bonds",
  crypto: "Crypto",
  metals: "Precious Metals",
  real_estate: "Real Estate",
  vehicles: "Vehicles",
  loans: "Loans & Liabilities",
  policies: "Insurance & Policies",
  business: "Business & Accounting",
  instructions: "Instructions & Contacts",
};

/**
 * Renders a standalone, print-ready offline HTML document (zero `<script>`,
 * zero external URLs or resources, full HTML escaping, `@media print` styling).
 */
export function renderEmergencyHtml(
  projection: EmergencyExportProjection,
): Uint8Array {
  const bySection = new Map<EmergencySection, EmergencyExportItemProjection[]>();
  for (const sec of EMERGENCY_SECTIONS) {
    bySection.set(sec, []);
  }
  for (const item of projection.items) {
    bySection.get(item.section)?.push(item);
  }

  const sectionHtmlParts: string[] = [];
  for (const sec of EMERGENCY_SECTIONS) {
    const entries = bySection.get(sec) ?? [];
    if (entries.length === 0) continue;
    const rows = entries
      .map((item) => {
        const meta: string[] = [`Scope: ${escapeHtml(item.visibility)}`];
        if (item.last4) meta.push(`Last 4: •••• ${escapeHtml(item.last4)}`);
        if (item.reviewOn) meta.push(`Review by: ${escapeHtml(item.reviewOn)}`);
        const details: string[] = [];
        if (item.contact) {
          details.push(`<p><strong>Contact:</strong> ${escapeHtml(item.contact)}</p>`);
        }
        if (item.instruction) {
          details.push(
            `<p><strong>Instruction:</strong> ${escapeHtml(item.instruction)}</p>`,
          );
        }
        if (projection.locationsIncluded && item.location) {
          details.push(`<p><strong>Location:</strong> ${escapeHtml(item.location)}</p>`);
        }
        if (projection.addressesIncluded && item.publicAddress) {
          const netTag = item.network ? ` (${escapeHtml(item.network)})` : "";
          details.push(
            `<p><strong>Public Address${netTag}:</strong> <code>${escapeHtml(item.publicAddress)}</code></p>`,
          );
        }
        return [
          `<article class="entry">`,
          `<h3>${escapeHtml(item.label)}</h3>`,
          `<p class="meta">${meta.join(" · ")}</p>`,
          ...details,
          `</article>`,
        ].join("\n");
      })
      .join("\n");

    sectionHtmlParts.push(
      `<section><h2>${escapeHtml(SECTION_LABELS[sec])}</h2>\n${rows}\n</section>`,
    );
  }

  const inventoryParts: string[] = [];
  if (projection.accounts.length > 0) {
    const accRows = projection.accounts
      .map((a) => {
        const last4Str =
          a.last4List.length > 0
            ? ` (•••• ${a.last4List.map(escapeHtml).join(", •••• ")})`
            : "";
        const balStr = a.displayBalance ? ` — ${escapeHtml(a.displayBalance)}` : "";
        return `<li><strong>${escapeHtml(a.name)}</strong> [${escapeHtml(a.kind)}, ${escapeHtml(a.currency)}, ${escapeHtml(a.visibility)}]${last4Str}${balStr}</li>`;
      })
      .join("\n");
    inventoryParts.push(`<h3>Accounts</h3><ul>${accRows}</ul>`);
  }
  if (projection.portfolios.length > 0) {
    const pRows = projection.portfolios
      .map(
        (p) =>
          `<li><strong>${escapeHtml(p.name)}</strong>${p.brokerName ? ` (${escapeHtml(p.brokerName)})` : ""} [${escapeHtml(p.taxWrapper)}, ${escapeHtml(p.currency)}, ${escapeHtml(p.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Portfolios &amp; Brokers</h3><ul>${pRows}</ul>`);
  }
  if (projection.bonds.length > 0) {
    const bRows = projection.bonds
      .map(
        (b) =>
          `<li><strong>${escapeHtml(b.series)}</strong> — ${b.units} unit(s), bought ${escapeHtml(b.boughtOn)} [${escapeHtml(b.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Treasury Bonds</h3><ul>${bRows}</ul>`);
  }
  if (projection.crypto.length > 0) {
    const cRows = projection.crypto
      .map(
        (c) =>
          `<li><strong>${escapeHtml(c.label)}</strong> (${escapeHtml(c.chain)})${projection.addressesIncluded && c.publicAddress ? ` — <code>${escapeHtml(c.publicAddress)}</code>` : ""} [${escapeHtml(c.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Crypto References</h3><ul>${cRows}</ul>`);
  }
  if (projection.metals.length > 0) {
    const mRows = projection.metals
      .map(
        (m) =>
          `<li><strong>${escapeHtml(m.name)}</strong> (${escapeHtml(m.metalCode)}, ${escapeHtml(m.form)}, ${m.units} unit(s)) [${escapeHtml(m.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Precious Metals</h3><ul>${mRows}</ul>`);
  }
  if (projection.properties.length > 0) {
    const prRows = projection.properties
      .map(
        (p) =>
          `<li><strong>${escapeHtml(p.name)}</strong> (${escapeHtml(p.assetKind)}, ${escapeHtml(p.currency)}) [${escapeHtml(p.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Real Estate &amp; Vehicles</h3><ul>${prRows}</ul>`);
  }
  if (projection.loans.length > 0) {
    const lRows = projection.loans
      .map((l) => {
        const balStr = l.displayBalance ? ` — ${escapeHtml(l.displayBalance)}` : "";
        return `<li><strong>${escapeHtml(l.name)}</strong>${l.lender ? ` (${escapeHtml(l.lender)})` : ""} [${escapeHtml(l.loanKind)}, ${escapeHtml(l.currency)}, ${escapeHtml(l.visibility)}]${balStr}</li>`;
      })
      .join("\n");
    inventoryParts.push(`<h3>Loans &amp; Liabilities</h3><ul>${lRows}</ul>`);
  }
  if (projection.policies.length > 0) {
    const polRows = projection.policies
      .map(
        (c) =>
          `<li><strong>${escapeHtml(c.name)}</strong>${c.provider ? ` (${escapeHtml(c.provider)})` : ""}${c.policyNumber ? ` #${escapeHtml(c.policyNumber)}` : ""}${c.endsOn ? ` ends ${escapeHtml(c.endsOn)}` : ""} [${escapeHtml(c.visibility)}]</li>`,
      )
      .join("\n");
    inventoryParts.push(`<h3>Insurance &amp; Policies</h3><ul>${polRows}</ul>`);
  }

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>Tresorium Emergency Vault (${escapeHtml(projection.asOf)})</title>`,
    "<style>",
    "body{font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#111;background:#fff;max-width:860px;margin:0 auto;padding:24px;}",
    "header{border-bottom:2px solid #222;padding-bottom:12px;margin-bottom:20px;}",
    "h1{margin:0 0 6px 0;font-size:22px;}",
    "h2{margin:20px 0 8px 0;font-size:17px;border-bottom:1px solid #ccc;padding-bottom:4px;}",
    "h3{margin:10px 0 4px 0;font-size:14px;}",
    ".meta{font-size:12px;color:#444;margin:2px 0 6px 0;}",
    ".notice{border:1px solid #888;background:#f7f7f7;padding:10px 12px;font-size:12px;margin:14px 0;}",
    ".entry{border:1px solid #ddd;padding:10px 12px;margin:8px 0;page-break-inside:avoid;}",
    "code{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all;}",
    "@media print{body{padding:0;max-width:none;} .entry{border-color:#999;}}",
    "</style>",
    "</head>",
    "<body>",
    "<header>",
    "<h1>Tresorium — Emergency Vault</h1>",
    `<p class="meta">Version: ${escapeHtml(projection.version)} · As of: ${escapeHtml(projection.asOf)} · Scope: ${escapeHtml(VIEW_LABELS[projection.view])} · Amounts: ${escapeHtml(projection.amounts)}</p>`,
    `<p class="meta">Locations included: ${projection.locationsIncluded ? "yes" : "no"} · Crypto addresses included: ${projection.addressesIncluded ? "yes" : "no"} · Generated locally without automatic transmission.</p>`,
    "</header>",
    `<div class="notice">${escapeHtml(projection.secretDetectionLimitationNote)}</div>`,
    ...sectionHtmlParts,
    inventoryParts.length > 0
      ? `<section><h2>Controlled Asset &amp; Contract References</h2>\n${inventoryParts.join("\n")}\n</section>`
      : "",
    "</body>",
    "</html>",
    "",
  ].join("\n");

  return new TextEncoder().encode(html);
}

async function renderEmergencyWithProjection(
  ctx: Ctx,
  selection: VaultSelection,
  epoch: bigint,
  options: RenderEmergencyOptions = {},
): Promise<{
  readonly bytes: Uint8Array;
  readonly projection: EmergencyExportProjection;
}> {
  const projection = await buildEmergencyProjection(ctx, selection, epoch, options);
  const bytes = renderEmergencyHtml(projection);

  try {
    await recheckBeforeEmergencyRelease(
      ctx,
      epoch,
      projection.releaseSnapshot,
      options,
    );
  } catch (err) {
    bytes.fill(0);
    throw err;
  }

  return { bytes, projection };
}

/**
 * M3v2-51 public contract: builds RLS-scoped Emergency Vault HTML export,
 * re-validates all fields, and re-checks live membership epoch & item/inventory
 * revisions right before returning bytes (zero bytes released on revocation/drift).
 */
export async function renderEmergency(
  ctx: Ctx,
  selection: VaultSelection,
  epoch: bigint,
  options: RenderEmergencyOptions = {},
): Promise<Uint8Array> {
  const { bytes } = await renderEmergencyWithProjection(
    ctx,
    selection,
    epoch,
    options,
  );
  return bytes;
}

async function buildEmergencyBundleWithProjection(
  ctx: Ctx,
  selection: VaultSelection,
  epoch: bigint,
  recipient: string,
  options: RenderEmergencyOptions = {},
): Promise<{
  readonly bytes: Uint8Array;
  readonly projection: EmergencyExportProjection;
}> {
  const validatedRecipient = validateAgePublicRecipient(recipient);
  const projection = await buildEmergencyProjection(ctx, selection, epoch, options);
  const htmlBytes = renderEmergencyHtml(projection);

  const controlledJsonPayload = {
    version: projection.version,
    asOf: projection.asOf,
    generatedAt: projection.generatedAt,
    view: projection.view,
    amounts: projection.amounts,
    locationsIncluded: projection.locationsIncluded,
    addressesIncluded: projection.addressesIncluded,
    items: projection.items.map((item) => ({
      section: item.section,
      label: item.label,
      contact: item.contact,
      instruction: item.instruction,
      last4: item.last4,
      location: item.location,
      publicAddress: item.publicAddress,
      ...(item.network !== null ? { network: item.network } : {}),
    })),
    inventory: {
      accounts: projection.accounts,
      portfolios: projection.portfolios,
      bonds: projection.bonds,
      crypto: projection.crypto,
      metals: projection.metals,
      properties: projection.properties,
      loans: projection.loans,
      policies: projection.policies,
    },
    secretDetectionLimitationNote: projection.secretDetectionLimitationNote,
  };
  const jsonBytes = new TextEncoder().encode(
    `${JSON.stringify(controlledJsonPayload, null, 2)}\n`,
  );

  const manifestPayload = {
    format: "tresorium-emergency-bundle-v1" as const,
    version: "1.0.0" as const,
    asOf: projection.asOf,
    generatedAt: projection.generatedAt,
    view: projection.view,
    amounts: projection.amounts,
    locationsIncluded: projection.locationsIncluded,
    addressesIncluded: projection.addressesIncluded,
    files: [
      {
        name: "emergency-vault.html",
        sha256: crypto.createHash("sha256").update(htmlBytes).digest("hex"),
        bytes: htmlBytes.byteLength,
      },
      {
        name: "emergency-vault.json",
        sha256: crypto.createHash("sha256").update(jsonBytes).digest("hex"),
        bytes: jsonBytes.byteLength,
      },
    ],
    recoveryNotice:
      "Decrypt offline with official age (v1.4.0+) and verify every file SHA-256 against manifest.json. Re-validate emergency-vault.json before importing into Tresorium.",
  };
  const manifestBytes = new TextEncoder().encode(
    `${JSON.stringify(manifestPayload, null, 2)}\n`,
  );

  let zipBytes: Uint8Array | null = null;
  let encryptedBytes: Uint8Array;
  try {
    const zipWriter = new ZipWriter(new Uint8ArrayWriter(), {
      bufferedWrite: true,
      level: 6,
    });
    await zipWriter.add("emergency-vault.html", new Uint8ArrayReader(htmlBytes));
    await zipWriter.add("emergency-vault.json", new Uint8ArrayReader(jsonBytes));
    await zipWriter.add("manifest.json", new Uint8ArrayReader(manifestBytes));
    zipBytes = await zipWriter.close();

    const capturedZip = zipBytes;
    async function* yieldZip(): AsyncIterable<Uint8Array> {
      yield capturedZip;
    }

    encryptedBytes = await encryptForRecipient(
      yieldZip(),
      validatedRecipient.recipient,
      options.ageOptions,
    );
  } finally {
    htmlBytes.fill(0);
    jsonBytes.fill(0);
    manifestBytes.fill(0);
    zipBytes?.fill(0);
  }

  try {
    await recheckBeforeEmergencyRelease(
      ctx,
      epoch,
      projection.releaseSnapshot,
      options,
    );
  } catch (err) {
    encryptedBytes.fill(0);
    throw err;
  }

  return { bytes: encryptedBytes, projection };
}

/**
 * M3v2-52 public contract: constructs an in-memory ZIP containing standalone
 * `emergency-vault.html`, controlled `emergency-vault.json` (zero scans/raw notes),
 * and SHA-256 `manifest.json`, encrypts it for a validated public `age` recipient,
 * and re-verifies live membership epoch & item/inventory revisions BEFORE releasing `.age` bytes.
 */
export async function buildEmergencyBundle(
  ctx: Ctx,
  selection: VaultSelection,
  epoch: bigint,
  recipient: string,
  options: RenderEmergencyOptions = {},
): Promise<Uint8Array> {
  const { bytes } = await buildEmergencyBundleWithProjection(
    ctx,
    selection,
    epoch,
    recipient,
    options,
  );
  return bytes;
}

export async function sendHijackedResponseBytes(
  reply: FastifyReply,
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array,
): Promise<void> {
  const raw = reply.raw;
  if (raw.destroyed || raw.writableEnded) {
    throw new Error(
      "Client disconnected before Emergency Vault response handoff",
    );
  }
  reply.hijack();
  const merged: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(reply.getHeaders())) {
    if (v !== undefined) {
      merged[k.toLowerCase()] = Array.isArray(v)
        ? [...v]
        : (v as string | number);
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    merged[k.toLowerCase()] = v;
  }
  merged["content-length"] = String(payload.byteLength);
  raw.writeHead(200, merged);
  const outBuf = Buffer.from(payload);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      raw.off("error", onError);
      raw.off("close", onClose);
      raw.off("finish", onFinish);
    };
    const settleResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onError = (err: Error) => {
      settleReject(err);
    };
    const onFinish = () => {
      settleResolve();
    };
    const onClose = () => {
      if (raw.writableFinished) {
        settleResolve();
      } else {
        settleReject(
          new Error(
            "Response stream closed prematurely during Emergency Vault release",
          ),
        );
      }
    };
    raw.once("error", onError);
    raw.once("close", onClose);
    raw.once("finish", onFinish);
    try {
      (
        raw.end as unknown as (
          chunk: Buffer,
          cb: (err?: Error | null) => void,
        ) => void
      )(outBuf, (cbErr?: Error | null) => {
        if (cbErr) {
          settleReject(cbErr);
        } else if (raw.destroyed && !raw.writableFinished) {
          settleReject(
            new Error(
              "Response stream destroyed before finish during Emergency Vault release",
            ),
          );
        } else {
          settleResolve();
        }
      });
    } catch (syncErr) {
      settleReject(
        syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
      );
    }
  });
}

export function registerEmergencyExportRoutes(
  app: FastifyInstance,
  options: RegisterEmergencyExportRoutesOptions = {},
): void {
  const fullPath = `${API_PREFIX}/emergency/export`;
  const summary =
    "Generate a standalone printable HTML/PDF Emergency Vault export after fresh re-authentication, CSRF, single-use grant consumption, and pre-release epoch re-check (session-only, Cache-Control: no-store)";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/emergency/export",
    fullPath,
    scope: "read:finance",
    authMode: "session_only",
    capability: "export",
    idempotent: false,
    bodySchema: EmergencyVaultExportBodySchema,
    responseSchema: EmergencyVaultExportBodySchema,
    requestContentType: "application/json",
    responseContentType: "text/html",
    summary,
    tags: ["emergency-vault", "export"],
  });

  const shouldAudit = options.auditEnabled ?? Boolean(options.auditDb);
  const emitAuditForScopes = async (params: {
    actor: Id | null;
    action: string;
    result: "success" | "denied" | "error";
    ip: string | null;
    userAgent: string | null;
    scopes: readonly Scope[];
  }) => {
    if (!shouldAudit) return;
    const targets: readonly (Scope | null)[] =
      params.scopes.length > 0 ? params.scopes : [null];
    for (const scope of targets) {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: params.ip,
          userAgent: params.userAgent,
          at: new Date().toISOString(),
          scope,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    }
  };

  app.post(
    fullPath,
    {
      config: {
        v1OpenApi: {
          method: "POST",
          fullPath,
          scope: "read:finance",
          authMode: "session_only",
          capability: "export",
          idempotent: false,
          bodySchema: EmergencyVaultExportBodySchema,
          requestContentType: "application/json",
          responseContentType: "text/html",
          summary,
          tags: ["emergency-vault", "export"],
        },
      },
    },
    async (request, reply) => {
      const ip = sanitizeAuditIp(request.ip);
      const userAgent = sanitizeAuditUserAgent(request.headers["user-agent"]);
      let actorId: Id | null = null;
      let resolvedAuditScopes: readonly Scope[] = [];
      let successAuditEmitted = false;
      let htmlBytes: Uint8Array | null = null;
      let responseHijacked = false;

      try {
        const ctx = await authorize(request, "read:finance");
        actorId = ctx.user_id;

        rejectForeignScopeOverride(request.body);
        const dto = validateInput(EmergencyVaultExportBodySchema, request.body);
        const selection = normalizeEmergencyVaultSelection({
          view: dto.view,
          amounts: dto.amounts,
          locations: dto.locations,
          addresses: dto.addresses,
          ...(dto.selectionMode !== undefined
            ? { selectionMode: dto.selectionMode }
            : {}),
          ids: dto.ids,
          inventoryIds: dto.inventoryIds,
        });

        const runtime = getAuthRuntime(app) ?? undefined;
        const pool =
          options.scopePool ?? runtime?.scopePool ?? (await getDefaultScopePool());

        const epoch = await consumeSensitiveExportGrant(request, ctx, {
          purpose: "emergency_export",
          params: selection,
          nonce: dto.grantNonce,
          ...(runtime ? { runtime } : {}),
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          pool,
          auditAction: AUDIT_ACTIONS.EMERGENCY_EXPORT_HTML,
        });

        const rendered = await renderEmergencyWithProjection(ctx, selection, epoch, {
          pool,
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          ...(options.useBootstrapPool !== undefined
            ? { useBootstrapPool: options.useBootstrapPool }
            : {}),
          ...(options.keyring ? { keyring: options.keyring } : {}),
          ...(options.onBeforeRelease
            ? { onBeforeRelease: options.onBeforeRelease }
            : {}),
        });
        htmlBytes = rendered.bytes;
        const { projection } = rendered;
        resolvedAuditScopes = projection.auditScopes;

        await emitAuditForScopes({
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.EMERGENCY_EXPORT_HTML,
          result: "success",
          ip,
          userAgent,
          scopes: resolvedAuditScopes,
        });
        successAuditEmitted = true;

        if (options.onAfterAudit) {
          await options.onAfterAudit();
        }

        const today = new Date().toISOString().slice(0, 10);
        const responseHeaders: Record<string, string> = {
          "content-type": "text/html; charset=utf-8",
          "content-disposition": `attachment; filename="tresorium-emergency-vault-${today}.html"`,
          "cache-control": "no-store, no-cache, must-revalidate, private",
          pragma: "no-cache",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        };

        // Final authorization boundary (C3): hold row-level locks on caller
        // membership, selected vault/inventory rows, payment methods, and
        // ledger balances THROUGH actual HTTP response handoff.
        const payloadToSend = htmlBytes;
        await recheckAndHoldLocksForRelease(
          ctx,
          epoch,
          projection.releaseSnapshot,
          async () => {
            responseHijacked = true;
            await sendHijackedResponseBytes(reply, responseHeaders, payloadToSend);
          },
          {
            pool,
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            ...(options.useBootstrapPool !== undefined
              ? { useBootstrapPool: options.useBootstrapPool }
              : {}),
            ...(options.onLockedHandoff
              ? { onLockedHandoff: options.onLockedHandoff }
              : {}),
            runBeforeReleaseHook: false,
          },
        );

        return reply;
      } catch (err) {
        await emitAuditForScopes({
          actor: actorId,
          action: successAuditEmitted
            ? AUDIT_ACTIONS.EMERGENCY_EXPORT_ABORTED
            : AUDIT_ACTIONS.EMERGENCY_EXPORT_HTML,
          result: "denied",
          ip,
          userAgent,
          scopes: resolvedAuditScopes,
        }).catch(() => undefined);
        if (responseHijacked || reply.raw.headersSent || reply.raw.destroyed) {
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.destroy(err instanceof Error ? err : undefined);
          }
          return reply;
        }
        const formatted = formatV1Error(err, request.id);
        return reply
          .code(formatted.statusCode)
          .header("cache-control", "no-store")
          .send(formatted.payload);
      } finally {
        htmlBytes?.fill(0);
      }
    },
  );

  // M3v2-52: Offline age-encrypted Emergency Vault bundle
  const bundleFullPath = `${API_PREFIX}/emergency/bundle`;
  const bundleSummary =
    "Generate an offline age-encrypted Emergency Vault ZIP bundle (.zip.age) for a validated public age recipient after fresh re-authentication, single-use grant consumption, and pre-release epoch re-check (session-only, Cache-Control: no-store)";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/emergency/bundle",
    fullPath: bundleFullPath,
    scope: "read:finance",
    authMode: "session_only",
    capability: "export",
    idempotent: false,
    bodySchema: EmergencyVaultBundleBodySchema,
    responseSchema: EmergencyVaultBundleBodySchema,
    requestContentType: "application/json",
    responseContentType: "application/octet-stream",
    summary: bundleSummary,
    tags: ["emergency-vault", "export"],
  });

  app.post(
    bundleFullPath,
    {
      config: {
        v1OpenApi: {
          method: "POST",
          fullPath: bundleFullPath,
          scope: "read:finance",
          authMode: "session_only",
          capability: "export",
          idempotent: false,
          bodySchema: EmergencyVaultBundleBodySchema,
          requestContentType: "application/json",
          responseContentType: "application/octet-stream",
          summary: bundleSummary,
          tags: ["emergency-vault", "export"],
        },
      },
    },
    async (request, reply) => {
      const ip = sanitizeAuditIp(request.ip);
      const userAgent = sanitizeAuditUserAgent(request.headers["user-agent"]);
      let actorId: Id | null = null;
      let resolvedAuditScopes: readonly Scope[] = [];
      let successAuditEmitted = false;
      let ageBytes: Uint8Array | null = null;
      let responseHijacked = false;

      try {
        const ctx = await authorize(request, "read:finance");
        actorId = ctx.user_id;

        rejectForeignScopeOverride(request.body);
        const dto = validateInput(EmergencyVaultBundleBodySchema, request.body);
        const validatedRecipient = validateAgePublicRecipient(dto.recipient);
        const selection = normalizeEmergencyVaultSelection({
          view: dto.view,
          amounts: dto.amounts,
          locations: dto.locations,
          addresses: dto.addresses,
          ...(dto.selectionMode !== undefined
            ? { selectionMode: dto.selectionMode }
            : {}),
          ids: dto.ids,
          inventoryIds: dto.inventoryIds,
        });

        const runtime = getAuthRuntime(app) ?? undefined;
        const pool =
          options.scopePool ?? runtime?.scopePool ?? (await getDefaultScopePool());

        const epoch = await consumeSensitiveExportGrant(request, ctx, {
          purpose: "emergency_bundle",
          params: { ...selection, recipient: validatedRecipient.recipient },
          nonce: dto.grantNonce,
          ...(runtime ? { runtime } : {}),
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          pool,
          auditAction: AUDIT_ACTIONS.EMERGENCY_EXPORT_BUNDLE,
        });

        const built = await buildEmergencyBundleWithProjection(
          ctx,
          selection,
          epoch,
          validatedRecipient.recipient,
          {
            pool,
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            ...(options.useBootstrapPool !== undefined
              ? { useBootstrapPool: options.useBootstrapPool }
              : {}),
            ...(options.keyring ? { keyring: options.keyring } : {}),
            ...(options.onBeforeRelease
              ? { onBeforeRelease: options.onBeforeRelease }
              : {}),
          },
        );
        ageBytes = built.bytes;
        const { projection } = built;
        resolvedAuditScopes = projection.auditScopes;

        await emitAuditForScopes({
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.EMERGENCY_EXPORT_BUNDLE,
          result: "success",
          ip,
          userAgent,
          scopes: resolvedAuditScopes,
        });
        successAuditEmitted = true;

        if (options.onAfterAudit) {
          await options.onAfterAudit();
        }

        const today = new Date().toISOString().slice(0, 10);
        const responseHeaders: Record<string, string> = {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="tresorium-emergency-vault-${today}.zip.age"`,
          "cache-control": "no-store, no-cache, must-revalidate, private",
          pragma: "no-cache",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        };

        // Final authorization boundary (C3): hold row-level locks THROUGH HTTP handoff
        const payloadToSend = ageBytes;
        await recheckAndHoldLocksForRelease(
          ctx,
          epoch,
          projection.releaseSnapshot,
          async () => {
            responseHijacked = true;
            await sendHijackedResponseBytes(reply, responseHeaders, payloadToSend);
          },
          {
            pool,
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            ...(options.useBootstrapPool !== undefined
              ? { useBootstrapPool: options.useBootstrapPool }
              : {}),
            ...(options.onLockedHandoff
              ? { onLockedHandoff: options.onLockedHandoff }
              : {}),
            runBeforeReleaseHook: false,
          },
        );

        return reply;
      } catch (err) {
        await emitAuditForScopes({
          actor: actorId,
          action: successAuditEmitted
            ? AUDIT_ACTIONS.EMERGENCY_EXPORT_ABORTED
            : AUDIT_ACTIONS.EMERGENCY_EXPORT_BUNDLE,
          result: "denied",
          ip,
          userAgent,
          scopes: resolvedAuditScopes,
        }).catch(() => undefined);
        if (responseHijacked || reply.raw.headersSent || reply.raw.destroyed) {
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.destroy(err instanceof Error ? err : undefined);
          }
          return reply;
        }
        const formatted = formatV1Error(err, request.id);
        return reply
          .code(formatted.statusCode)
          .header("cache-control", "no-store")
          .send(formatted.payload);
      } finally {
        ageBytes?.fill(0);
      }
    },
  );
}
