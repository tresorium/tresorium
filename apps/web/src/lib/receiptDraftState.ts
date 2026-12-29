export interface EditableReceiptLinkRow {
  readonly transactionId: string;
  readonly allocatedDecimal: string;
  readonly bookedOn: string;
  readonly payee: string;
  readonly title: string;
  readonly amountMinor: string;
  readonly currency: string;
}

/**
 * Merges freshly returned server links (after creating a new transaction from a receipt)
 * with any unsaved manual links the user already prepared in `prevRows`.
 * - If the links editor was NOT dirty, simply adopts `serverRows`.
 * - If the links editor WAS dirty, keeps the user's unsaved manual additions and
 *   allocation edits while appending any newly created server link(s) not yet present.
 */
export function mergeCreatedTransactionLinks(params: {
  readonly prevRows: readonly EditableReceiptLinkRow[];
  readonly serverRows: readonly EditableReceiptLinkRow[];
  readonly isLinksDirty: boolean;
}): EditableReceiptLinkRow[] {
  const { prevRows, serverRows, isLinksDirty } = params;
  if (!isLinksDirty) {
    return [...serverRows];
  }

  const existingIds = new Set(prevRows.map((row) => row.transactionId));
  const newlyAddedFromServer = serverRows.filter(
    (row) => !existingIds.has(row.transactionId),
  );
  return [...prevRows, ...newlyAddedFromServer];
}
