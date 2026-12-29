export interface UrgentContractCandidate {
  readonly id: string;
  readonly archivedAt: string | null;
  readonly decision: string | null;
  readonly noticeDeadline: string | null;
}

export interface UrgentContractItem<T extends UrgentContractCandidate> {
  readonly contract: T;
  readonly daysRemaining: number;
}

/**
 * Selects active contracts with no final decision (`null` or `"undecided"`)
 * whose cancellation notice deadline falls within the next `maxDays` (default 30)
 * days from `todayIso`, ordered by fewest days remaining.
 */
export function selectUrgentContracts<T extends UrgentContractCandidate>(
  contracts: readonly T[],
  todayIso: string,
  maxDays = 30,
): UrgentContractItem<T>[] {
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
  if (Number.isNaN(todayMs)) return [];

  const urgent: UrgentContractItem<T>[] = [];
  for (const contract of contracts) {
    const isUndecided =
      contract.decision === null || contract.decision === "undecided";
    if (contract.archivedAt !== null || !isUndecided || !contract.noticeDeadline) {
      continue;
    }
    const deadlineMs = Date.parse(`${contract.noticeDeadline}T00:00:00Z`);
    if (Number.isNaN(deadlineMs)) continue;
    const diffDays = Math.ceil((deadlineMs - todayMs) / 86_400_000);
    if (diffDays >= 0 && diffDays <= maxDays) {
      urgent.push({ contract, daysRemaining: Math.max(0, diffDays) });
    }
  }

  urgent.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return urgent;
}
