import { isView, type View } from "@tresorium/core";

export interface SearchMutationResult {
  readonly search: string;
  readonly changed: boolean;
}

/**
 * Extracts a validated `View` from `/transactions?view=...`, returning `null`
 * for other routes or missing/invalid `view` query values.
 */
export function extractTransactionsView(
  pathname: string,
  search: string,
): View | null {
  if (pathname !== "/transactions") return null;
  const raw = new URLSearchParams(search).get("view");
  return isView(raw) ? raw : null;
}

/**
 * Strips any `view` query parameter from `/transactions?...` while preserving
 * other query parameters cleanly. Used whenever session/workspace/auth resets
 * force `scopeView` back to `"all"`.
 */
export function stripViewFromTransactionsSearch(
  pathname: string,
  search: string,
): SearchMutationResult {
  if (pathname !== "/transactions" || !search) {
    return { search, changed: false };
  }
  const qs = new URLSearchParams(search);
  if (!qs.has("view")) {
    return { search, changed: false };
  }
  qs.delete("view");
  const serialized = qs.toString();
  return {
    search: serialized.length > 0 ? `?${serialized}` : "",
    changed: true,
  };
}

/**
 * Updates an existing `?view=` query parameter on `/transactions?...` to match
 * the user's header `ViewSwitcher` selection.
 */
export function replaceViewInTransactionsSearch(
  pathname: string,
  search: string,
  nextView: View,
): SearchMutationResult {
  if (pathname !== "/transactions" || !search) {
    return { search, changed: false };
  }
  const qs = new URLSearchParams(search);
  if (!qs.has("view")) {
    return { search, changed: false };
  }
  if (qs.get("view") === nextView) {
    return { search, changed: false };
  }
  qs.set("view", nextView);
  return {
    search: `?${qs.toString()}`,
    changed: true,
  };
}

/**
 * Resolves the effective scope view for `QuickEntry`.
 * When `App` supplies a controlled `view` prop (`scopeView`), it is ALWAYS the
 * single source of truth so `QuickEntry` and header `ViewSwitcher` can never
 * disagree; falls back to URL filter view only when rendered uncontrolled.
 */
export function resolveQuickEntryView(
  controlledView: View | undefined,
  filterView: View | null,
): View {
  return controlledView ?? filterView ?? "all";
}
