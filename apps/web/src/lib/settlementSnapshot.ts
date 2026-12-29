export interface SettlementPreviewSnapshotFields {
  readonly day: string;
  readonly amount: {
    readonly minor: string;
    readonly currency: string;
  };
  readonly label: string;
}

/**
 * Deterministic UTF-8 safe base64url header payload encoding the exact 4-field
 * settlement preview snapshot approved by the user (`day`, `amount.minor`,
 * `amount.currency`, `label`). Checked atomically on the server inside the
 * publish/republish Postgres transaction without modifying the OpenAPI body schema.
 */
export function serializeSettlementPreviewSnapshot(
  preview: SettlementPreviewSnapshotFields,
): string {
  const canonical = JSON.stringify({
    day: preview.day,
    minor: preview.amount.minor,
    currency: preview.amount.currency.toUpperCase(),
    label: preview.label,
  });
  const bytes = new TextEncoder().encode(canonical);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function settlementPreviewMatches(
  expected: SettlementPreviewSnapshotFields,
  actual: SettlementPreviewSnapshotFields,
): boolean {
  return (
    expected.day === actual.day &&
    expected.amount.minor === actual.amount.minor &&
    expected.amount.currency.toUpperCase() ===
      actual.amount.currency.toUpperCase() &&
    expected.label === actual.label
  );
}
