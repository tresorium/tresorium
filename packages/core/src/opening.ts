import { assertIsoDay, assertPgBigInt } from "./money.js";
import { type Day, type Id, ValidationError } from "./types.js";

export const OPENING_STATES = ["known", "unknown"] as const;
export type OpeningState = (typeof OPENING_STATES)[number];

const OPENING_STATE_SET: ReadonlySet<string> = new Set(OPENING_STATES);

export function isOpeningState(value: unknown): value is OpeningState {
  return typeof value === "string" && OPENING_STATE_SET.has(value);
}

export const ANCHOR_KINDS = ["before", "after", "on", "unknown"] as const;
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

const ANCHOR_KIND_SET: ReadonlySet<string> = new Set(ANCHOR_KINDS);

export function isAnchorKind(value: unknown): value is AnchorKind {
  return typeof value === "string" && ANCHOR_KIND_SET.has(value);
}

export type Anchor =
  | {
      readonly kind: "before" | "after" | "on";
      readonly day: Day;
      readonly minor: bigint;
    }
  | {
      readonly kind: "unknown";
    };

export interface Opening {
  readonly on: Day;
  readonly minor: bigint | null;
  readonly delta: bigint;
}

export interface PostedMovement {
  readonly id: Id;
  readonly day: Day;
  readonly minor: bigint;
}

export interface CurrentOpening {
  readonly on: Day;
  readonly minor: bigint | null;
  readonly state: OpeningState;
}

function deduplicatePosted(
  posted: readonly PostedMovement[],
): readonly PostedMovement[] {
  const byId = new Map<Id, PostedMovement>();
  for (const entry of posted) {
    if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
      throw new ValidationError("Posted movement id must be a non-empty string", {
        code: "INVALID_MOVEMENT_ID",
      });
    }
    const day = assertIsoDay(entry.day);
    const minor = assertPgBigInt(entry.minor, "posted.minor");
    const existing = byId.get(entry.id);
    if (existing) {
      if (existing.day !== day || existing.minor !== minor) {
        throw new ValidationError(
          `Conflicting duplicate movement id "${entry.id}"`,
          {
            code: "CONFLICTING_MOVEMENT_ID",
            details: { id: entry.id },
          },
        );
      }
      continue;
    }
    byId.set(entry.id, { id: entry.id, day, minor });
  }
  return [...byId.values()];
}

function earliestDayOf(movements: readonly PostedMovement[]): Day | null {
  let earliest: Day | null = null;
  for (const m of movements) {
    if (earliest === null || m.day < earliest) {
      earliest = m.day;
    }
  }
  return earliest;
}

/**
 * Pure domain calculation of an account's opening balance (`opening_balance_on`,
 * `opening_balance_minor`, and subtracted movement `delta`) from one of the
 * four supported anchor paths:
 *
 * - `before`: balance immediately before the first entry (`anchor.day <= first`, `delta = 0n`).
 * - `after`: closing balance at the end of `anchor.day`; subtracts all deduplicated
 *   posted movements with `day <= anchor.day`.
 * - `on`: known end-of-day balance on `anchor.day`; subtracts all deduplicated
 *   posted movements with `day <= anchor.day`.
 * - `unknown`: balance is intentionally unknown (`minor = null`, `delta = 0n`).
 *
 * Resulting `on` is always `<=` the earliest deduplicated posted movement day so
 * no posted transaction is ever left outside `[opening_balance_on, ...]`.
 */
export function deriveOpening(
  anchor: Anchor,
  first: Day,
  posted: readonly PostedMovement[],
): Opening {
  if (!anchor || typeof anchor !== "object" || !isAnchorKind(anchor.kind)) {
    throw new ValidationError("Invalid opening balance anchor kind", {
      code: "INVALID_OPENING_ANCHOR",
    });
  }

  const normalizedFirst = assertIsoDay(first);
  const unique = deduplicatePosted(posted);
  const earliestPosted = earliestDayOf(unique);
  const effectiveFirst: Day =
    earliestPosted !== null && earliestPosted < normalizedFirst
      ? earliestPosted
      : normalizedFirst;

  if (anchor.kind === "unknown") {
    return {
      on: effectiveFirst,
      minor: null,
      delta: 0n,
    };
  }

  const anchorDay = assertIsoDay(anchor.day);
  const anchorMinor = assertPgBigInt(anchor.minor, "anchor.minor");

  if (anchor.kind === "before") {
    if (anchorDay > effectiveFirst) {
      throw new ValidationError(
        `Opening anchor 'before' (${anchorDay}) cannot be after the first entry day (${effectiveFirst})`,
        {
          code: "ANCHOR_BEFORE_AFTER_FIRST",
          details: { anchorDay, firstDay: effectiveFirst },
        },
      );
    }
    return {
      on: anchorDay,
      minor: anchorMinor,
      delta: 0n,
    };
  }

  // 'after' (closing balance) and 'on' (known end-of-day balance):
  // subtract all deduplicated posted movements up to and including anchorDay.
  let sum = 0n;
  for (const m of unique) {
    if (m.day <= anchorDay) {
      sum += m.minor;
    }
  }
  const delta = assertPgBigInt(sum, "opening.delta");
  const openingMinor = assertPgBigInt(anchorMinor - delta, "opening.minor");
  const on: Day = anchorDay < effectiveFirst ? anchorDay : effectiveFirst;

  return {
    on,
    minor: openingMinor,
    delta,
  };
}

/**
 * Rebases an existing opening balance backwards when older posted movements
 * arrive prior to `current.on`.
 *
 * - Subtracted `delta` equals the sum of deduplicated posted movements strictly
 *   before `current.on` (`day < current.on`).
 * - Idempotent: once `current.on` is on or before the earliest movement, calling
 *   again returns `{ on: current.on, minor: current.minor, delta: 0n }`.
 * - For `unknown` accounts, moves `on` backwards to cover older movements while
 *   keeping `minor: null` and `delta: 0n`.
 */
export function rebaseOpeningBackwards(
  current: CurrentOpening,
  posted: readonly PostedMovement[],
): Opening {
  if (!current || typeof current !== "object" || !isOpeningState(current.state)) {
    throw new ValidationError("Invalid current opening state", {
      code: "INVALID_OPENING_STATE",
    });
  }
  const currentOn = assertIsoDay(current.on);
  if (current.state === "known") {
    if (current.minor === null) {
      throw new ValidationError(
        "Known opening balance requires a non-null minor amount",
        { code: "INVALID_OPENING_BALANCE" },
      );
    }
    assertPgBigInt(current.minor, "current.minor");
  }

  const unique = deduplicatePosted(posted);
  const earliestPosted = earliestDayOf(unique);

  if (earliestPosted === null || earliestPosted >= currentOn) {
    return {
      on: currentOn,
      minor: current.state === "unknown" ? null : current.minor,
      delta: 0n,
    };
  }

  if (current.state === "unknown") {
    return {
      on: earliestPosted,
      minor: null,
      delta: 0n,
    };
  }

  let priorSum = 0n;
  for (const m of unique) {
    if (m.day < currentOn) {
      priorSum += m.minor;
    }
  }
  const delta = assertPgBigInt(priorSum, "rebase.delta");
  const rebasedMinor = assertPgBigInt(
    (current.minor as bigint) - delta,
    "rebase.minor",
  );

  return {
    on: earliestPosted,
    minor: rebasedMinor,
    delta,
  };
}

/**
 * Pure deterministic UI state machine for opening-balance anchor editing and
 * preview verification. Ensures unapplied edits or failed previews never submit
 * a stale anchor or keep stale user acceptance active.
 */
export interface OpeningAnchorFlowState<TAnchor> {
  /** Last server-verified anchor matching the active preview (`undefined` = keep current). */
  readonly appliedAnchor: TAnchor | undefined;
  /** True while user selected/edited a path, amount, or date not yet verified by preview. */
  readonly dirty: boolean;
  /** True when the latest preview request or validation failed. */
  readonly failed: boolean;
  /** Latest preview error message, or `null` when clean. */
  readonly error: string | null;
  /** Explicit acceptance for the currently verified preview (always `false` while dirty/failed). */
  readonly accepted: boolean;
}

export function createInitialOpeningFlowState<
  TAnchor = never,
>(): OpeningAnchorFlowState<TAnchor> {
  return {
    appliedAnchor: undefined,
    dirty: false,
    failed: false,
    error: null,
    accepted: false,
  };
}

export function markOpeningAnchorDirty<TAnchor>(
  state: OpeningAnchorFlowState<TAnchor>,
): OpeningAnchorFlowState<TAnchor> {
  return {
    appliedAnchor: state.appliedAnchor,
    dirty: true,
    failed: false,
    error: null,
    accepted: false,
  };
}

export function beginOpeningAnchorPreview<TAnchor>(
  state: OpeningAnchorFlowState<TAnchor>,
): OpeningAnchorFlowState<TAnchor> {
  return {
    appliedAnchor: state.appliedAnchor,
    dirty: true,
    failed: false,
    error: null,
    accepted: false,
  };
}

export function succeedOpeningAnchorPreview<TAnchor>(
  _state: OpeningAnchorFlowState<TAnchor>,
  appliedAnchor: TAnchor | undefined,
): OpeningAnchorFlowState<TAnchor> {
  return {
    appliedAnchor,
    dirty: false,
    failed: false,
    error: null,
    accepted: false,
  };
}

export function failOpeningAnchorPreview<TAnchor>(
  state: OpeningAnchorFlowState<TAnchor>,
  error: string,
): OpeningAnchorFlowState<TAnchor> {
  return {
    appliedAnchor: state.appliedAnchor,
    dirty: true,
    failed: true,
    error,
    accepted: false,
  };
}

export function setOpeningAnchorAccepted<TAnchor>(
  state: OpeningAnchorFlowState<TAnchor>,
  accepted: boolean,
): OpeningAnchorFlowState<TAnchor> {
  if (state.dirty || state.failed) {
    return state.accepted ? { ...state, accepted: false } : state;
  }
  return {
    ...state,
    accepted,
  };
}

export function resetOpeningAnchorFlow<
  TAnchor = never,
>(): OpeningAnchorFlowState<TAnchor> {
  return createInitialOpeningFlowState<TAnchor>();
}

export function canSubmitWithOpeningFlow<TAnchor>(params: {
  readonly state: OpeningAnchorFlowState<TAnchor>;
  readonly busy: boolean;
  readonly requiresAcceptance: boolean;
}): boolean {
  if (params.busy) return false;
  if (params.state.dirty || params.state.failed) return false;
  if (params.requiresAcceptance && !params.state.accepted) return false;
  return true;
}

export interface OpeningPreviewRaceGuard {
  readonly nextToken: () => {
    readonly seq: number;
    readonly signal: AbortSignal;
  };
  readonly isCurrent: (seq: number, signal?: AbortSignal) => boolean;
  readonly cancel: () => void;
}

export function createOpeningPreviewGuard(): OpeningPreviewRaceGuard {
  let seq = 0;
  let activeController: AbortController | null = null;
  return {
    nextToken() {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      seq += 1;
      return { seq, signal: controller.signal };
    },
    isCurrent(candidateSeq: number, signal?: AbortSignal) {
      return candidateSeq === seq && !(signal?.aborted ?? false);
    },
    cancel() {
      seq += 1;
      activeController?.abort();
      activeController = null;
    },
  };
}
