import type { BrokerRef, PermissionProof } from "./ports.js";
import { ForbiddenError } from "./types.js";

export const BROKER_READ_ONLY_CANONICAL_GRANTS: ReadonlySet<string> = new Set([
  "read",
]);

export interface AssertReadOnlyOptions {
  readonly expectedRef?: BrokerRef;
  readonly requiredAccounts?: readonly string[];
}

function unverified(message: string): never {
  throw new ForbiddenError(message, { code: "UNVERIFIED_PERMISSIONS" });
}

/**
 * Enforces M3v2-39 strict proven read-only permission policy.
 * - Requires `verified === true`, non-empty `ref.id`, `ref.provider`, `checkedAt`, `evidence`.
 * - Rejects ANY unknown or non-read grant BEFORE normalization (trade, withdraw, transfer,
 *   manage, write, margin, balance_only, etc.).
 * - Normalized grant list MUST be strictly `['read']`.
 * - If `expectedRef` is provided, proof.ref must match exactly.
 * - If `requiredAccounts` is provided, every selected account must be covered by `proof.accounts`.
 */
export function assertReadOnly(
  proof: PermissionProof,
  options: AssertReadOnlyOptions = {},
): void {
  if (!proof || typeof proof !== "object") {
    unverified("Missing broker permission proof; CSV import remains available");
  }
  if (proof.verified !== true) {
    unverified(
      "Broker permission proof is not verified as read-only; CSV import remains available",
    );
  }
  if (
    !proof.ref ||
    typeof proof.ref.id !== "string" ||
    proof.ref.id.trim().length === 0 ||
    typeof proof.ref.provider !== "string" ||
    proof.ref.provider.trim().length === 0
  ) {
    unverified("Broker permission proof is missing connection identifier");
  }
  if (
    typeof proof.checkedAt !== "string" ||
    proof.checkedAt.trim().length === 0 ||
    Number.isNaN(Date.parse(proof.checkedAt))
  ) {
    unverified("Broker permission proof is missing valid checkedAt timestamp");
  }
  if (
    typeof proof.evidence !== "string" ||
    proof.evidence.trim().length === 0
  ) {
    unverified("Broker permission proof is missing verification evidence");
  }

  if (options.expectedRef) {
    if (
      proof.ref.id !== options.expectedRef.id ||
      proof.ref.provider !== options.expectedRef.provider
    ) {
      unverified(
        "Broker permission proof does not match the target connection",
      );
    }
  }

  if (!Array.isArray(proof.grants) || proof.grants.length === 0) {
    unverified("Broker permission proof contains no verified read grants");
  }

  // Strictly reject any unknown or non-read grant BEFORE normalization
  const normalized = new Set<string>();
  for (const rawGrant of proof.grants) {
    if (typeof rawGrant !== "string") {
      unverified("Invalid non-string grant in broker permission proof");
    }
    const trimmed = rawGrant.trim().toLowerCase();
    if (!BROKER_READ_ONLY_CANONICAL_GRANTS.has(trimmed)) {
      unverified(
        `Forbidden or unverified broker grant detected; only proven read-only access is allowed`,
      );
    }
    normalized.add(trimmed);
  }

  if (normalized.size !== 1 || !normalized.has("read")) {
    unverified("Normalized broker grants must equal ['read']");
  }

  if (options.requiredAccounts && options.requiredAccounts.length > 0) {
    const covered = new Set(
      Array.isArray(proof.accounts) ? proof.accounts : [],
    );
    for (const acc of options.requiredAccounts) {
      if (!covered.has(acc)) {
        unverified(
          "Broker permission proof does not cover all selected accounts",
        );
      }
    }
  }
}
