import type { DueState } from "@tresorium/core";

export interface MatchableOccurrence {
  readonly id: string | null;
  readonly scopeId: string;
  readonly key: string;
  readonly due: string;
  readonly amount: {
    readonly minor: string;
    readonly currency: string;
  };
  readonly scheduledFlowId: string | null;
  readonly subscriptionId: string | null;
  readonly loanId: string | null;
  readonly contractPaymentId?: string | null;
  readonly revision: string | null;
}

export interface ForecastOccurrenceLabelInput {
  readonly source: string;
  readonly okiTaxYear?: number | null;
  readonly label: string;
  readonly due: string;
}

export function resolveForecastOccurrenceLabel(
  occ: ForecastOccurrenceLabelInput,
  formatOkiTaxLabel: (year: number) => string,
): string {
  if (occ.source === "oki") {
    let year: number | null =
      typeof occ.okiTaxYear === "number" && Number.isInteger(occ.okiTaxYear)
        ? occ.okiTaxYear
        : null;
    if (year === null) {
      const labelMatch = /\((\d{4})\)/.exec(occ.label);
      if (labelMatch?.[1]) {
        year = Number.parseInt(labelMatch[1], 10);
      } else {
        const dueYear = Number.parseInt(occ.due.slice(0, 4), 10);
        if (Number.isInteger(dueYear) && dueYear >= 2028) {
          year = dueYear - 1;
        }
      }
    }
    if (year !== null) {
      return formatOkiTaxLabel(year);
    }
  }
  return occ.label;
}

export interface MatchCandidateTransaction {
  readonly id: string;
  readonly scopeId: string;
  readonly amountMinor: string;
  readonly status: "posted" | "voided";
  readonly postingKind?: "ordinary" | "balance_adjustment";
}

export interface PersistedOccurrenceMeta {
  readonly id: string;
  readonly revision: string;
}

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type MatchFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<FetchResponseLike>;

export interface ExecuteOccurrenceMatchParams {
  readonly occurrence: MatchableOccurrence;
  readonly transactionId: string;
  readonly view: string;
  readonly csrfToken: string;
  readonly createIdempotencyKey: (prefix: string) => string;
  readonly fetcher?: MatchFetcher;
  readonly onOccurrencePersisted?: (meta: PersistedOccurrenceMeta) => void;
}

export type ExecuteOccurrenceMatchResult =
  | {
      readonly ok: true;
      readonly persistedOccurrence: PersistedOccurrenceMeta;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly errorCode: string | null;
      readonly shouldRefresh: boolean;
      readonly persistedOccurrence: PersistedOccurrenceMeta | null;
    };

/**
 * Filters transaction candidates for the Match Payment dialog so users can only
 * pick posted, ordinary, same-direction transactions belonging to the exact same
 * scope as the occurrence (preventing accidental 422 SCOPE_MISMATCH under view="all").
 */
export function filterMatchCandidateTransactions<
  T extends MatchCandidateTransaction,
>(
  transactions: readonly T[],
  occurrence: Pick<MatchableOccurrence, "scopeId" | "amount">,
): T[] {
  const occAmt = BigInt(occurrence.amount.minor);
  if (occAmt === 0n) return [];
  const occIsOutflow = occAmt < 0n;
  return transactions.filter((tx) => {
    if (tx.status !== "posted") return false;
    if (tx.postingKind === "balance_adjustment") return false;
    if (tx.scopeId !== occurrence.scopeId) return false;
    const txAmt = BigInt(tx.amountMinor);
    if (txAmt === 0n) return false;
    return (txAmt < 0n) === occIsOutflow;
  });
}

/**
 * Immutably updates the currently open match dialog selection ONLY when `prev`
 * still matches `target` (`scopeId`, `key`, `due`), preventing an in-flight
 * async match response from overwriting a newly opened dialog's occurrence.
 */
export function applyPersistedOccurrenceToSelection<
  T extends MatchableOccurrence,
>(
  prev: T | null,
  target: Pick<MatchableOccurrence, "scopeId" | "key" | "due">,
  persisted: PersistedOccurrenceMeta,
): T | null {
  if (
    !prev ||
    prev.scopeId !== target.scopeId ||
    prev.key !== target.key ||
    prev.due !== target.due
  ) {
    return prev;
  }
  return { ...prev, id: persisted.id, revision: persisted.revision };
}

/**
 * Immutably syncs a newly persisted occurrence's `id` and `revision` into a
 * forecast occurrence list so closing/reopening or retrying never re-creates it.
 */
export function applyPersistedOccurrenceToList<T extends MatchableOccurrence>(
  occurrences: readonly T[],
  target: Pick<MatchableOccurrence, "scopeId" | "key" | "due">,
  persisted: PersistedOccurrenceMeta,
): T[] {
  return occurrences.map((item) =>
    item.scopeId === target.scopeId &&
    item.key === target.key &&
    item.due === target.due
      ? { ...item, id: persisted.id, revision: persisted.revision }
      : item,
  );
}

function nextIsoDay(isoDay: string): string {
  const [yStr, mStr, dStr] = isoDay.split("-");
  const dt = new Date(
    Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1),
  );
  return dt.toISOString().slice(0, 10);
}

interface PersistedOccurrenceListItem {
  readonly id: string;
  readonly scopeId: string;
  readonly occurrenceKey: string;
  readonly dueOn: string;
  readonly state: DueState;
  readonly transactionId: string | null;
  readonly revision: string;
}

/**
 * Materializes a projected forecast occurrence if needed, persists its new `id`
 * and `revision` immediately via `onOccurrencePersisted` (before invoking `/match`,
 * so retries after a `/match` error never hit `409 DUPLICATE_OCCURRENCE`), recovers
 * cleanly if `409 DUPLICATE_OCCURRENCE` occurs from another session/tab, and executes
 * `POST /api/v1/forecast/occurrences/:id/match`.
 */
export async function executeOccurrenceMatch(
  params: ExecuteOccurrenceMatchParams,
): Promise<ExecuteOccurrenceMatchResult> {
  const fetcher: MatchFetcher =
    params.fetcher ?? ((input, init) => fetch(input, init));
  const { occurrence, transactionId, view, csrfToken, createIdempotencyKey } =
    params;

  let targetOccurrenceId = occurrence.id;
  let targetRevision = occurrence.revision;
  let persistedMeta: PersistedOccurrenceMeta | null =
    targetOccurrenceId && targetRevision
      ? { id: targetOccurrenceId, revision: targetRevision }
      : null;

  if (!targetOccurrenceId) {
    const createRes = await fetcher("/api/v1/forecast/occurrences", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("occ-create"),
      },
      body: JSON.stringify({
        occurrenceKey: occurrence.key,
        dueOn: occurrence.due,
        amountMinor: occurrence.amount.minor,
        currency: occurrence.amount.currency,
        ...(occurrence.scheduledFlowId
          ? { scheduledFlowId: occurrence.scheduledFlowId }
          : {}),
        ...(occurrence.subscriptionId
          ? { subscriptionId: occurrence.subscriptionId }
          : {}),
        ...(occurrence.loanId ? { loanId: occurrence.loanId } : {}),
        ...(occurrence.contractPaymentId
          ? { contractPaymentId: occurrence.contractPaymentId }
          : {}),
      }),
    });

    if (createRes.ok) {
      const created = (await createRes.json()) as {
        occurrence: { id: string; revision: string };
      };
      targetOccurrenceId = created.occurrence.id;
      targetRevision = created.occurrence.revision;
      persistedMeta = { id: targetOccurrenceId, revision: targetRevision };
      params.onOccurrencePersisted?.(persistedMeta);
    } else {
      const err = (await createRes.json().catch(() => null)) as {
        code?: string;
      } | null;

      if (createRes.status === 409 && err?.code === "DUPLICATE_OCCURRENCE") {
        const qs = new URLSearchParams({
          view,
          from: occurrence.due,
          to: nextIsoDay(occurrence.due),
        });
        const lookupRes = await fetcher(
          `/api/v1/forecast/occurrences?${qs.toString()}`,
          {
            method: "GET",
            credentials: "include",
            cache: "no-store",
          },
        );
        if (!lookupRes.ok) {
          return {
            ok: false,
            status: createRes.status,
            errorCode: "DUPLICATE_OCCURRENCE",
            shouldRefresh: true,
            persistedOccurrence: null,
          };
        }
        const lookupJson = (await lookupRes.json()) as {
          occurrences?: PersistedOccurrenceListItem[];
        };
        const found = (lookupJson.occurrences ?? []).find(
          (item) =>
            item.scopeId === occurrence.scopeId &&
            item.occurrenceKey === occurrence.key &&
            item.dueOn === occurrence.due,
        );
        if (!found) {
          return {
            ok: false,
            status: createRes.status,
            errorCode: "DUPLICATE_OCCURRENCE",
            shouldRefresh: true,
            persistedOccurrence: null,
          };
        }

        targetOccurrenceId = found.id;
        targetRevision = found.revision;
        persistedMeta = { id: found.id, revision: found.revision };
        params.onOccurrencePersisted?.(persistedMeta);

        if (found.state === "cancelled") {
          return {
            ok: false,
            status: 409,
            errorCode: "OCCURRENCE_CANCELLED",
            shouldRefresh: true,
            persistedOccurrence: persistedMeta,
          };
        }
        if (found.state === "paid") {
          if (found.transactionId === transactionId) {
            return { ok: true, persistedOccurrence: persistedMeta };
          }
          return {
            ok: false,
            status: 409,
            errorCode: "OCCURRENCE_ALREADY_PAID",
            shouldRefresh: true,
            persistedOccurrence: persistedMeta,
          };
        }
      } else {
        return {
          ok: false,
          status: createRes.status,
          errorCode: err?.code ?? null,
          shouldRefresh: false,
          persistedOccurrence: null,
        };
      }
    }
  }

  const matchRes = await fetcher(
    `/api/v1/forecast/occurrences/${targetOccurrenceId}/match`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("occ-match"),
      },
      body: JSON.stringify({
        transactionId,
        ...(targetRevision ? { revision: targetRevision } : {}),
      }),
    },
  );

  if (!matchRes.ok) {
    const err = (await matchRes.json().catch(() => null)) as {
      code?: string;
    } | null;
    const errorCode = err?.code ?? null;
    const shouldRefresh =
      errorCode === "REVISION_CONFLICT" ||
      errorCode === "OCCURRENCE_ALREADY_PAID" ||
      errorCode === "OCCURRENCE_CANCELLED";
    return {
      ok: false,
      status: matchRes.status,
      errorCode,
      shouldRefresh,
      persistedOccurrence: persistedMeta,
    };
  }

  const matched = (await matchRes.json().catch(() => null)) as {
    occurrence?: { id: string; revision: string };
  } | null;
  const finalMeta: PersistedOccurrenceMeta = {
    id: matched?.occurrence?.id ?? targetOccurrenceId,
    revision: matched?.occurrence?.revision ?? targetRevision ?? "1",
  };
  return {
    ok: true,
    persistedOccurrence: finalMeta,
  };
}

/**
 * Monotonic session guard + AbortController coordinator for the Forecast
 * "Match Payment" dialog so closing or switching dialogs mid-flight can NEVER
 * leak stale candidate loads, errors, submitting flags, or close actions into
 * a newly opened dialog session.
 */
export class MatchDialogSessionGuard {
  private generation = 0;
  private candidatesAbort: AbortController | null = null;

  current(): number {
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return this.generation === generation;
  }

  beginOpen(): {
    readonly generation: number;
    readonly controller: AbortController;
    readonly signal: AbortSignal;
  } {
    this.generation += 1;
    this.candidatesAbort?.abort();
    const controller = new AbortController();
    this.candidatesAbort = controller;
    return {
      generation: this.generation,
      controller,
      signal: controller.signal,
    };
  }

  invalidate(): number {
    this.generation += 1;
    this.candidatesAbort?.abort();
    this.candidatesAbort = null;
    return this.generation;
  }

  releaseAbortController(controller: AbortController): void {
    if (this.candidatesAbort === controller) {
      this.candidatesAbort = null;
    }
  }
}

export interface OpenMatchDialogLifecycleParams<
  TOcc extends MatchableOccurrence,
  TTx extends MatchCandidateTransaction,
> {
  readonly guard: MatchDialogSessionGuard;
  readonly occurrence: TOcc;
  readonly view: string;
  readonly fetcher?: MatchFetcher;
  readonly setOccurrence: (occurrence: TOcc) => void;
  readonly setCandidates: (candidates: TTx[]) => void;
  readonly setSelectedTxId: (txId: string) => void;
  readonly setError: (error: string | null) => void;
  readonly setSubmitting: (submitting: boolean) => void;
  readonly setLoadingCandidates: (loading: boolean) => void;
}

/**
 * Opens the match dialog under a fresh monotonic generation, aborts any prior
 * in-flight candidate fetch, and guards every async state setter against stale
 * resolutions after close or dialog switch.
 */
export async function openMatchDialogLifecycle<
  TOcc extends MatchableOccurrence,
  TTx extends MatchCandidateTransaction,
>(params: OpenMatchDialogLifecycleParams<TOcc, TTx>): Promise<void> {
  const { guard, occurrence, view } = params;
  const fetcher: MatchFetcher =
    params.fetcher ?? ((input, init) => fetch(input, init));

  const { generation, controller, signal } = guard.beginOpen();
  params.setOccurrence(occurrence);
  params.setCandidates([]);
  params.setSelectedTxId("");
  params.setError(null);
  params.setSubmitting(false);
  params.setLoadingCandidates(true);

  try {
    const qs = new URLSearchParams({ view, limit: "100" });
    const res = await fetcher(`/api/v1/transactions?${qs.toString()}`, {
      credentials: "include",
      cache: "no-store",
      signal,
    });
    if (!guard.isCurrent(generation)) return;

    if (res.ok) {
      const json = (await res.json()) as { transactions?: TTx[] };
      if (!guard.isCurrent(generation)) return;
      const eligible = filterMatchCandidateTransactions(
        json.transactions ?? [],
        occurrence,
      );
      params.setCandidates(eligible);
    } else {
      params.setCandidates([]);
    }
  } catch {
    if (!guard.isCurrent(generation)) return;
    params.setCandidates([]);
  } finally {
    guard.releaseAbortController(controller);
    if (guard.isCurrent(generation)) {
      params.setLoadingCandidates(false);
    }
  }
}

export interface SubmitMatchDialogLifecycleParams<
  TOcc extends MatchableOccurrence,
> {
  readonly guard: MatchDialogSessionGuard;
  readonly occurrence: TOcc;
  readonly transactionId: string;
  readonly view: string;
  readonly fetchCsrfToken: () => Promise<string>;
  readonly createIdempotencyKey: (prefix: string) => string;
  readonly fetcher?: MatchFetcher;
  readonly resolveErrorMessage: (
    result: Extract<ExecuteOccurrenceMatchResult, { readonly ok: false }>,
  ) => string;
  readonly genericErrorMessage: string;
  readonly setSubmitting: (submitting: boolean) => void;
  readonly setError: (error: string | null) => void;
  readonly onListOccurrencePersisted: (
    target: TOcc,
    persisted: PersistedOccurrenceMeta,
  ) => void;
  readonly onDialogOccurrencePersisted: (
    target: TOcc,
    persisted: PersistedOccurrenceMeta,
  ) => void;
  readonly closeDialog: () => void;
  readonly onSuccessToast: () => void;
  readonly refreshForecast: () => Promise<void>;
  readonly isMounted?: () => boolean;
}

/**
 * Executes an occurrence payment match guarded by the active dialog generation
 * and component mount state: stale completions/errors from a closed or
 * superseded dialog NEVER overwrite or close a newly opened dialog, and
 * post-unmount callbacks/refreshes are skipped cleanly.
 */
export async function submitMatchDialogLifecycle<
  TOcc extends MatchableOccurrence,
>(params: SubmitMatchDialogLifecycleParams<TOcc>): Promise<void> {
  const { guard, occurrence, transactionId, view } = params;
  const checkMounted = params.isMounted ?? (() => true);
  const generation = guard.current();
  params.setError(null);
  params.setSubmitting(true);

  try {
    const csrfToken = await params.fetchCsrfToken();
    if (!checkMounted() || !guard.isCurrent(generation)) return;

    const result = await executeOccurrenceMatch({
      occurrence,
      transactionId,
      view,
      csrfToken,
      createIdempotencyKey: params.createIdempotencyKey,
      ...(params.fetcher ? { fetcher: params.fetcher } : {}),
      onOccurrencePersisted: (persisted) => {
        if (!checkMounted()) return;
        params.onListOccurrencePersisted(occurrence, persisted);
        if (guard.isCurrent(generation)) {
          params.onDialogOccurrencePersisted(occurrence, persisted);
        }
      },
    });

    if (!checkMounted()) return;
    const isCurrentGen = guard.isCurrent(generation);
    if (!result.ok) {
      if (isCurrentGen) {
        params.setError(params.resolveErrorMessage(result));
      }
      if (result.shouldRefresh && checkMounted()) {
        await params.refreshForecast();
      }
      return;
    }

    if (isCurrentGen) {
      params.closeDialog();
    }
    if (!checkMounted()) return;
    params.onSuccessToast();
    await params.refreshForecast();
  } catch {
    if (checkMounted() && guard.isCurrent(generation)) {
      params.setError(params.genericErrorMessage);
    }
  } finally {
    if (checkMounted() && guard.isCurrent(generation)) {
      params.setSubmitting(false);
    }
  }
}
