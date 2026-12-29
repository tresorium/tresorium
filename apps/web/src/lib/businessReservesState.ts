import { formatMinorDecimal } from "@tresorium/core";

export type ReserveKind = "zus" | "pit" | "vat";

export interface ReserveEntryInput {
  readonly id?: string;
  readonly profileId?: string;
  readonly visibility?: "private" | "shared";
  readonly kind: ReserveKind;
  readonly dueOn: string;
  readonly amountMinor: string;
  readonly currency: string;
}

export interface ReserveProfileInput {
  readonly id: string;
  readonly visibility?: "private" | "shared";
  readonly periodStart: string;
  readonly periodEnd: string;
}

export interface ManualReservesSnapshot {
  readonly periodYm: string;
  readonly currency: string;
  readonly profileId: string | null;
  readonly visibility: "private" | "shared";
  readonly zusMinor: bigint;
  readonly pitMinor: bigint;
  readonly vatMinor: bigint;
  readonly zusText: string;
  readonly pitText: string;
  readonly vatText: string;
  /** Per-kind due dates so ZUS/PIT/VAT never overwrite each other on manual save. */
  readonly zusDueOn: string;
  readonly pitDueOn: string;
  readonly vatDueOn: string;
  /** Legacy alias equal to zusDueOn for backward-compatible readers. */
  readonly dueOn: string;
  readonly hasSavedReserves: boolean;
  /** True when the target period profile has multiple entries of the same kind (e.g. different due dates). */
  readonly hasAmbiguousDuplicates: boolean;
  readonly ambiguousDuplicateKinds: readonly ReserveKind[];
}

export interface ReducedReserveItem {
  readonly kind: ReserveKind;
  readonly previousMinor: bigint;
  readonly nextMinor: bigint;
}

export interface ChangedReserveDueDateItem {
  readonly kind: ReserveKind;
  readonly previousDueOn: string;
  readonly nextDueOn: string;
}

export interface CalcProfileInputs {
  readonly revenue: string;
  readonly outputVat: string;
  readonly inputVat: string;
  readonly social: string;
  readonly health: string;
  readonly advances: string;
  readonly ytdRevenue: string;
  readonly ytdSocial: string;
  readonly ytdHealth: string;
  readonly vatCarryIn: string;
  readonly fpFs: string;
}

export const DEFAULT_CALC_PROFILE_INPUTS: CalcProfileInputs = Object.freeze({
  revenue: "0",
  outputVat: "0",
  inputVat: "0",
  social: "1926.76",
  health: "498.35",
  advances: "0",
  ytdRevenue: "",
  ytdSocial: "",
  ytdHealth: "",
  vatCarryIn: "",
  fpFs: "",
});

function expectedMonthBounds(periodYm: string): {
  readonly start: string;
  readonly end: string;
} | null {
  const m = /^(\d{4})-(\d{2})$/.exec(periodYm);
  if (!m) return null;
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  if (month < 1 || month > 12) return null;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    start: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`,
    end: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`,
  };
}

export function profileMatchesPeriodYm(
  profile: ReserveProfileInput | null | undefined,
  periodYm: string,
): boolean {
  if (!profile) return false;
  const bounds = expectedMonthBounds(periodYm);
  if (!bounds) return false;
  return (
    profile.periodStart.slice(0, 10) === bounds.start &&
    profile.periodEnd.slice(0, 10) === bounds.end
  );
}

/**
 * Filters a reserves report payload strictly down to reserves belonging to the
 * requested `periodYm`'s own profile. Prevents reserves from a prior month (which
 * appear in the cashflow report only because their `dueOn` falls in `periodYm`)
 * from leaking into the manual editor of `periodYm`.
 */
export function filterReservesForPeriodProfile(
  reserves: readonly ReserveEntryInput[],
  periodYm: string,
  profile?: ReserveProfileInput | null,
): readonly ReserveEntryInput[] {
  // When `profile` is explicitly passed (including `null` from API when no profile exists for periodYm)
  if (profile !== undefined) {
    if (profile === null || !profileMatchesPeriodYm(profile, periodYm)) {
      return [];
    }
    return reserves.filter((r) => {
      if (r.profileId !== undefined && r.profileId !== profile.id) {
        return false;
      }
      if (
        profile.visibility !== undefined &&
        r.visibility !== undefined &&
        r.visibility !== profile.visibility
      ) {
        return false;
      }
      return true;
    });
  }
  return reserves;
}

export function defaultReserveDueDateForKind(
  periodYm: string,
  kind: ReserveKind,
): string {
  if (!/^\d{4}-\d{2}$/.test(periodYm)) return "";
  return kind === "vat" ? `${periodYm}-25` : `${periodYm}-20`;
}

export function buildManualReservesSnapshot(
  reserves: readonly ReserveEntryInput[],
  periodYm: string,
  baseCurrency: string,
  profile?: ReserveProfileInput | null,
): ManualReservesSnapshot {
  const scopedReserves = filterReservesForPeriodProfile(
    reserves,
    periodYm,
    profile,
  );

  const byKind = new Map<ReserveKind, ReserveEntryInput>();
  const countByKind = new Map<ReserveKind, number>();
  for (const r of scopedReserves) {
    countByKind.set(r.kind, (countByKind.get(r.kind) ?? 0) + 1);
    if (!byKind.has(r.kind)) {
      byKind.set(r.kind, r);
    }
  }

  const ambiguousDuplicateKinds: ReserveKind[] = [];
  for (const kind of ["zus", "pit", "vat"] as const) {
    if ((countByKind.get(kind) ?? 0) > 1) {
      ambiguousDuplicateKinds.push(kind);
    }
  }

  const readKind = (
    kind: ReserveKind,
  ): {
    readonly minor: bigint;
    readonly text: string;
    readonly dueOn: string;
  } => {
    const entry = byKind.get(kind);
    if (!entry) {
      return {
        minor: 0n,
        text: "0",
        dueOn: defaultReserveDueDateForKind(periodYm, kind),
      };
    }
    const minorVal = BigInt(entry.amountMinor);
    return {
      minor: minorVal,
      text: formatMinorDecimal(minorVal, entry.currency || baseCurrency),
      dueOn: entry.dueOn || defaultReserveDueDateForKind(periodYm, kind),
    };
  };

  const zus = readKind("zus");
  const pit = readKind("pit");
  const vat = readKind("vat");

  return {
    periodYm,
    currency: baseCurrency,
    profileId:
      profile && profileMatchesPeriodYm(profile, periodYm) ? profile.id : null,
    visibility:
      profile && profileMatchesPeriodYm(profile, periodYm) && profile.visibility
        ? profile.visibility
        : "shared",
    zusMinor: zus.minor,
    pitMinor: pit.minor,
    vatMinor: vat.minor,
    zusText: zus.text,
    pitText: pit.text,
    vatText: vat.text,
    zusDueOn: zus.dueOn,
    pitDueOn: pit.dueOn,
    vatDueOn: vat.dueOn,
    dueOn: zus.dueOn,
    hasSavedReserves: scopedReserves.length > 0,
    hasAmbiguousDuplicates: ambiguousDuplicateKinds.length > 0,
    ambiguousDuplicateKinds,
  };
}

export function isManualReservesDirty(
  baseline: ManualReservesSnapshot | null,
  current: {
    readonly zusInput: string;
    readonly pitInput: string;
    readonly vatInput: string;
    readonly zusDueOnInput?: string;
    readonly pitDueOnInput?: string;
    readonly vatDueOnInput?: string;
    readonly dueOnInput?: string;
  },
): boolean {
  if (!baseline) return false;
  const zusDue = (current.zusDueOnInput ?? current.dueOnInput ?? baseline.zusDueOn).trim();
  const pitDue = (current.pitDueOnInput ?? current.dueOnInput ?? baseline.pitDueOn).trim();
  const vatDue = (current.vatDueOnInput ?? current.dueOnInput ?? baseline.vatDueOn).trim();
  return (
    current.zusInput.trim() !== baseline.zusText ||
    current.pitInput.trim() !== baseline.pitText ||
    current.vatInput.trim() !== baseline.vatText ||
    zusDue !== baseline.zusDueOn ||
    pitDue !== baseline.pitDueOn ||
    vatDue !== baseline.vatDueOn
  );
}

export function isCalcProfileDirty(current: CalcProfileInputs): boolean {
  return (
    current.revenue !== DEFAULT_CALC_PROFILE_INPUTS.revenue ||
    current.outputVat !== DEFAULT_CALC_PROFILE_INPUTS.outputVat ||
    current.inputVat !== DEFAULT_CALC_PROFILE_INPUTS.inputVat ||
    current.social !== DEFAULT_CALC_PROFILE_INPUTS.social ||
    current.health !== DEFAULT_CALC_PROFILE_INPUTS.health ||
    current.advances !== DEFAULT_CALC_PROFILE_INPUTS.advances ||
    current.ytdRevenue !== DEFAULT_CALC_PROFILE_INPUTS.ytdRevenue ||
    current.ytdSocial !== DEFAULT_CALC_PROFILE_INPUTS.ytdSocial ||
    current.ytdHealth !== DEFAULT_CALC_PROFILE_INPUTS.ytdHealth ||
    current.vatCarryIn !== DEFAULT_CALC_PROFILE_INPUTS.vatCarryIn ||
    current.fpFs !== DEFAULT_CALC_PROFILE_INPUTS.fpFs
  );
}

export function detectReducedReserves(
  baseline: ManualReservesSnapshot | null,
  nextMinorByKind: Readonly<Record<ReserveKind, bigint>>,
): readonly ReducedReserveItem[] {
  if (!baseline) return [];
  const reduced: ReducedReserveItem[] = [];
  const pairs: readonly [ReserveKind, bigint][] = [
    ["zus", baseline.zusMinor],
    ["pit", baseline.pitMinor],
    ["vat", baseline.vatMinor],
  ];
  for (const [kind, prev] of pairs) {
    const next = nextMinorByKind[kind];
    if (prev > 0n && next < prev) {
      reduced.push({ kind, previousMinor: prev, nextMinor: next });
    }
  }
  return reduced;
}

export function detectChangedDueDates(
  baseline: ManualReservesSnapshot | null,
  nextDueOnByKind: Readonly<Record<ReserveKind, string>>,
): readonly ChangedReserveDueDateItem[] {
  if (!baseline || !baseline.hasSavedReserves) return [];
  const changed: ChangedReserveDueDateItem[] = [];
  const entries: readonly [ReserveKind, bigint, string][] = [
    ["zus", baseline.zusMinor, baseline.zusDueOn],
    ["pit", baseline.pitMinor, baseline.pitDueOn],
    ["vat", baseline.vatMinor, baseline.vatDueOn],
  ];
  for (const [kind, prevMinor, prevDueOn] of entries) {
    const nextDueOn = nextDueOnByKind[kind].trim();
    if (prevMinor > 0n && prevDueOn && nextDueOn && prevDueOn !== nextDueOn) {
      changed.push({ kind, previousDueOn: prevDueOn, nextDueOn });
    }
  }
  return changed;
}
