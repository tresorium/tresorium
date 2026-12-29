import {
  type AssetCostKind,
  currencyScale,
  isControlledCurrency,
  minor,
} from "@tresorium/core";

export interface SplitSourceInput {
  readonly id: string;
  readonly position: number;
  readonly amountMinor: string;
  readonly note: string | null;
}

export interface SplitExistingPartInput {
  readonly id: string;
  readonly assetId: string;
  readonly splitId: string | null;
  readonly minor: string;
  readonly kind: AssetCostKind;
}

export interface AssignSplitAllocationEntry {
  readonly key: string;
  readonly assetId: string;
  readonly kind: AssetCostKind;
  readonly amountText: string;
}

export interface AssignSplitGroupDraft {
  readonly splitId: string;
  readonly position: number;
  readonly splitAmountMinor: string;
  readonly note: string | null;
  readonly allocations: readonly AssignSplitAllocationEntry[];
}

export interface SplitAllocationSubmitPart {
  readonly assetId: string;
  readonly splitId: string;
  readonly minor: string;
  readonly kind: AssetCostKind;
}

export function formatMinorForInput(minorVal: bigint, currency: string): string {
  const scale = isControlledCurrency(currency) ? currencyScale(currency) : 2;
  if (scale === 0) return minorVal.toString(10);
  const factor = 10n ** BigInt(scale);
  const abs = minorVal < 0n ? -minorVal : minorVal;
  const whole = abs / factor;
  const frac = (abs % factor).toString(10).padStart(scale, "0");
  return `${minorVal < 0n ? "-" : ""}${whole.toString(10)}.${frac}`;
}

export function parseInputToMinorString(
  raw: string,
  currency: string,
): string {
  const normalized = raw.trim().replace(",", ".");
  return minor(normalized, currency).toString(10);
}

/**
 * Hydrates split allocation editor groups preserving ALL existing `asset_cost_parts`
 * per split (including multiple allocations on the same split, e.g. two 5000 parts
 * on one 10000 split) so loading and saving never silently drops valid allocations.
 */
export function hydrateSplitAllocationGroups(
  splits: readonly SplitSourceInput[],
  existingParts: readonly SplitExistingPartInput[],
  currency: string,
): AssignSplitGroupDraft[] {
  const partsBySplitId = new Map<string, SplitExistingPartInput[]>();
  for (const part of existingParts) {
    if (!part.splitId) continue;
    const list = partsBySplitId.get(part.splitId);
    if (list) {
      list.push(part);
    } else {
      partsBySplitId.set(part.splitId, [part]);
    }
  }

  return splits
    .filter((sp) => BigInt(sp.amountMinor) < 0n)
    .map((sp) => {
      const absSplit = -BigInt(sp.amountMinor);
      const matched = partsBySplitId.get(sp.id) ?? [];
      const allocations: AssignSplitAllocationEntry[] =
        matched.length > 0
          ? matched.map((part, idx) => ({
              key: part.id || `${sp.id}:${idx}`,
              assetId: part.assetId,
              kind: part.kind,
              amountText: formatMinorForInput(BigInt(part.minor), currency),
            }))
          : [
              {
                key: `${sp.id}:0`,
                assetId: "",
                kind: "other",
                amountText: formatMinorForInput(absSplit, currency),
              },
            ];

      return {
        splitId: sp.id,
        position: sp.position,
        splitAmountMinor: sp.amountMinor,
        note: sp.note,
        allocations,
      };
    });
}

export function addAllocationRowToSplit(
  groups: readonly AssignSplitGroupDraft[],
  splitId: string,
  currency: string,
): AssignSplitGroupDraft[] {
  return groups.map((group) => {
    if (group.splitId !== splitId) return group;
    const absSplit = -BigInt(group.splitAmountMinor);
    let assignedSum = 0n;
    for (const entry of group.allocations) {
      if (!entry.assetId) continue;
      try {
        assignedSum += BigInt(parseInputToMinorString(entry.amountText, currency));
      } catch {
        // Ignore unparseable draft while computing suggested remainder
      }
    }
    const remaining = absSplit > assignedSum ? absSplit - assignedSum : 0n;
    const existingKeys = new Set(group.allocations.map((a) => a.key));
    let seq = group.allocations.length;
    let nextKey = `${splitId}:${seq}`;
    while (existingKeys.has(nextKey)) {
      seq += 1;
      nextKey = `${splitId}:${seq}`;
    }
    return {
      ...group,
      allocations: [
        ...group.allocations,
        {
          key: nextKey,
          assetId: "",
          kind: "other",
          amountText: formatMinorForInput(remaining, currency),
        },
      ],
    };
  });
}

export function removeAllocationRowFromSplit(
  groups: readonly AssignSplitGroupDraft[],
  splitId: string,
  entryKey: string,
): AssignSplitGroupDraft[] {
  return groups.map((group) => {
    if (group.splitId !== splitId) return group;
    if (group.allocations.length <= 1) {
      return {
        ...group,
        allocations: group.allocations.map((entry) =>
          entry.key === entryKey ? { ...entry, assetId: "" } : entry,
        ),
      };
    }
    return {
      ...group,
      allocations: group.allocations.filter((entry) => entry.key !== entryKey),
    };
  });
}

export function updateAllocationRowInSplit(
  groups: readonly AssignSplitGroupDraft[],
  splitId: string,
  entryKey: string,
  updater: (entry: AssignSplitAllocationEntry) => AssignSplitAllocationEntry,
): AssignSplitGroupDraft[] {
  return groups.map((group) => {
    if (group.splitId !== splitId) return group;
    return {
      ...group,
      allocations: group.allocations.map((entry) =>
        entry.key === entryKey ? updater(entry) : entry,
      ),
    };
  });
}

export function buildSplitAllocationPartsPayload(
  groups: readonly AssignSplitGroupDraft[],
  currency: string,
): SplitAllocationSubmitPart[] {
  const parts: SplitAllocationSubmitPart[] = [];
  for (const group of groups) {
    for (const entry of group.allocations) {
      if (!entry.assetId) continue;
      parts.push({
        assetId: entry.assetId,
        splitId: group.splitId,
        minor: parseInputToMinorString(entry.amountText, currency),
        kind: entry.kind,
      });
    }
  }
  return parts;
}
