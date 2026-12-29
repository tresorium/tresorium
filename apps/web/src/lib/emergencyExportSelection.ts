import type { View } from "@tresorium/core";

export interface EmergencyExportItemRef {
  readonly id: string;
  readonly visibility: "private" | "shared";
}

export interface EmergencyExportSelectionSummary {
  readonly includedItemIds: readonly string[];
  readonly excludedItemIds: readonly string[];
  readonly includedInventoryIds: readonly string[];
  readonly excludedInventoryIds: readonly string[];
  readonly totalIncludedCount: number;
  readonly totalExcludedCount: number;
  readonly hasScopeMismatch: boolean;
  readonly needsScopeSync: boolean;
  readonly canExport: boolean;
}

export function scopeMatchesExportView(
  visibility: "private" | "shared",
  exportView: View,
): boolean {
  return (
    exportView === "all" ||
    (exportView === "mine" && visibility === "private") ||
    (exportView === "ours" && visibility === "shared")
  );
}

/**
 * Returns true if the currently loaded dataset for `loadedView` contains all
 * records that the backend would consider for `exportView`.
 * For example, `loadedView="all"` covers `"mine"`, `"ours"`, and `"all"`,
 * while `loadedView="mine"` does NOT cover `"all"` or `"ours"`.
 */
export function loadedViewCoversExportView(
  loadedView: View,
  exportView: View,
): boolean {
  return loadedView === "all" || loadedView === exportView;
}

export function summarizeEmergencyExportSelection(params: {
  readonly items: readonly EmergencyExportItemRef[];
  readonly inventoryEntries: readonly EmergencyExportItemRef[];
  readonly exportView: View;
  readonly loadedView?: View;
  readonly exportSelectionMode: "explicit" | "all_in_view";
  readonly selectedItemIds: readonly string[];
  readonly selectedInventoryIds: readonly string[];
}): EmergencyExportSelectionSummary {
  const {
    items,
    inventoryEntries,
    exportView,
    loadedView,
    exportSelectionMode,
    selectedItemIds,
    selectedInventoryIds,
  } = params;

  const needsScopeSync =
    loadedView !== undefined &&
    !loadedViewCoversExportView(loadedView, exportView);

  if (exportSelectionMode === "all_in_view") {
    const includedItemIds = items
      .filter((item) => scopeMatchesExportView(item.visibility, exportView))
      .map((item) => item.id);
    const includedInventoryIds = inventoryEntries
      .filter((entry) => scopeMatchesExportView(entry.visibility, exportView))
      .map((entry) => entry.id);
    const totalIncludedCount =
      includedItemIds.length + includedInventoryIds.length;
    return {
      includedItemIds,
      excludedItemIds: [],
      includedInventoryIds,
      excludedInventoryIds: [],
      totalIncludedCount,
      totalExcludedCount: 0,
      hasScopeMismatch: false,
      needsScopeSync,
      canExport: !needsScopeSync,
    };
  }

  const selectedItemSet = new Set(selectedItemIds);
  const selectedInvSet = new Set(selectedInventoryIds);

  const includedItemIds: string[] = [];
  const excludedItemIds: string[] = [];
  for (const item of items) {
    if (!selectedItemSet.has(item.id)) continue;
    if (scopeMatchesExportView(item.visibility, exportView)) {
      includedItemIds.push(item.id);
    } else {
      excludedItemIds.push(item.id);
    }
  }

  const includedInventoryIds: string[] = [];
  const excludedInventoryIds: string[] = [];
  for (const entry of inventoryEntries) {
    if (!selectedInvSet.has(entry.id)) continue;
    if (scopeMatchesExportView(entry.visibility, exportView)) {
      includedInventoryIds.push(entry.id);
    } else {
      excludedInventoryIds.push(entry.id);
    }
  }

  const totalIncludedCount =
    includedItemIds.length + includedInventoryIds.length;
  const totalExcludedCount =
    excludedItemIds.length + excludedInventoryIds.length;
  const hasScopeMismatch = totalExcludedCount > 0;

  return {
    includedItemIds,
    excludedItemIds,
    includedInventoryIds,
    excludedInventoryIds,
    totalIncludedCount,
    totalExcludedCount,
    hasScopeMismatch,
    needsScopeSync,
    canExport: totalIncludedCount > 0 && !hasScopeMismatch && !needsScopeSync,
  };
}
