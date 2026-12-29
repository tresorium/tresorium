import { isView, type View } from "@tresorium/core";

export type QuickEntryKind = "expense" | "income" | "transfer";

export interface ParsedTransactionsFilter {
  readonly view: View | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly categoryId: string | null;
  readonly uncategorized: boolean;
  readonly direction: "inflow" | "outflow" | null;
  readonly entryKind: QuickEntryKind | null;
  readonly q: string | null;
  readonly txId: string | null;
  readonly accountId: string | null;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseEntryKind(raw: string | null): QuickEntryKind | null {
  if (raw === "expense" || raw === "income" || raw === "transfer") {
    return raw;
  }
  return null;
}

/**
 * Parses `/transactions` query parameters.
 * Canonical entry-mode parameter is `?kind=income|expense|transfer`, with
 * backward compatibility for legacy `?mode=income|expense|transfer`.
 */
export function parseTransactionsFilter(
  search?: string,
): ParsedTransactionsFilter {
  const qs = new URLSearchParams(search ?? "");
  const rawView = qs.get("view");
  const rawFrom = qs.get("from");
  const rawTo = qs.get("to");
  const rawCat = qs.get("categoryId");
  const rawUncat = qs.get("uncategorized");
  const rawDirection = qs.get("direction");
  const rawQ = qs.get("q")?.trim() ?? "";
  const rawTxId = qs.get("txId");
  const rawAccountId = qs.get("accountId");
  const entryKind =
    parseEntryKind(qs.get("kind")) ?? parseEntryKind(qs.get("mode"));

  return {
    view: isView(rawView) ? rawView : null,
    from: rawFrom && ISO_DAY_RE.test(rawFrom) ? rawFrom : null,
    to: rawTo && ISO_DAY_RE.test(rawTo) ? rawTo : null,
    categoryId: rawCat && UUID_RE.test(rawCat) ? rawCat : null,
    uncategorized: rawUncat === "true",
    direction:
      rawDirection === "inflow" || rawDirection === "outflow"
        ? rawDirection
        : null,
    entryKind,
    q: rawQ.length > 0 ? rawQ : null,
    txId: rawTxId && UUID_RE.test(rawTxId) ? rawTxId : null,
    accountId: rawAccountId && UUID_RE.test(rawAccountId) ? rawAccountId : null,
  };
}
