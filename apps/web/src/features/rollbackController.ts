export type RollbackEffectKind =
  | "created"
  | "source_backfill"
  | "proposal"
  | "opening"
  | "restored"
  | "bank_match";

export type RollbackBatchStatus =
  | "preview"
  | "committed"
  | "expired"
  | "failed"
  | "reversed"
  | "partially_reversed";

export interface RollbackSafeItem {
  readonly id: string;
  readonly effectId: string;
  readonly kind: RollbackEffectKind;
}

export interface RollbackBlockedItem {
  readonly id: string;
  readonly reason: string;
  readonly reasons: readonly string[];
  readonly effectId: string | null;
  readonly kind: RollbackEffectKind | null;
}

export interface RollbackHistoryItem {
  readonly id: string;
  readonly batchId: string;
  readonly actorId: string;
  readonly mode: "full" | "safe";
  readonly digest: string;
  readonly reversedCount: number;
  readonly blockedCount: number;
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly createdAt: string;
  readonly revision: string;
}

export interface RollbackPlanDto {
  readonly batch: {
    readonly id: string;
    readonly status: RollbackBatchStatus;
    readonly revision: string;
  };
  readonly digest: string;
  readonly safe: readonly string[];
  readonly blocked: readonly RollbackBlockedItem[];
  readonly safeItems: readonly RollbackSafeItem[];
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly canFullRollback: boolean;
  readonly canSafeRollback: boolean;
  readonly alreadyReversed: boolean;
  readonly legacyWithoutProvenance: boolean;
  readonly remainingEffectCount: number;
  readonly reversedEffectCount: number;
  readonly reversals: readonly RollbackHistoryItem[];
}

export interface RollbackExecuteDto {
  readonly batch: {
    readonly id: string;
    readonly status: RollbackBatchStatus;
    readonly revision: string;
  };
  readonly reversalId: string;
  readonly mode: "full" | "safe";
  readonly digest: string;
  readonly safe: readonly string[];
  readonly blocked: readonly RollbackBlockedItem[];
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly voidedIds: readonly string[];
  readonly revertedBackfillIds: readonly string[];
  readonly rejectedProposalIds: readonly string[];
  readonly revertedOpening: boolean;
  readonly reversedCount: number;
  readonly blockedCount: number;
  readonly alreadyReversed: boolean;
}

export interface RollbackFlowSink {
  readonly setPlan: (plan: RollbackPlanDto | null) => void;
  readonly setLoading: (loading: boolean) => void;
  readonly setExecuting: (executing: boolean) => void;
  readonly setConfirmSafe: (confirmSafe: boolean) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setExecuted: (result: RollbackExecuteDto | null) => void;
  readonly onRollbackComplete?: (result: RollbackExecuteDto) => void;
}

export interface RollbackFlowControllerOptions {
  readonly batchId: string;
  readonly t: (key: string) => string;
  readonly sink: RollbackFlowSink;
  readonly fetchFn?: typeof globalThis.fetch;
}

export interface RollbackFlowController {
  loadPreview(): Promise<RollbackPlanDto | null>;
  executeRollback(
    mode: "full" | "safe",
    plan: RollbackPlanDto | null,
    confirmSafe: boolean,
  ): Promise<void>;
  dispose(): void;
}

function makeIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

async function fetchCsrfToken(
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchFn("/api/security/csrf", {
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_TOKEN_MISSING");
  }
  return data.csrfToken;
}

/**
 * Manages the preview and execution lifecycle for `Rollback.tsx` using dedicated
 * `previewAbort` and `executeAbort` controllers plus a `mounted` flag so that
 * refreshing the preview after a 409 (`ROLLBACK_DIGEST_MISMATCH` / `ROLLBACK_BLOCKED`)
 * or 200 OK rollback never aborts the execution controller or traps `executing = true`.
 */
export function createRollbackFlowController(
  options: RollbackFlowControllerOptions,
): RollbackFlowController {
  const { batchId, t, sink } = options;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let mounted = true;
  let previewAbort: AbortController | null = null;
  let executeAbort: AbortController | null = null;

  async function loadPreview(): Promise<RollbackPlanDto | null> {
    if (!mounted) return null;
    previewAbort?.abort();
    const controller = new AbortController();
    previewAbort = controller;
    sink.setLoading(true);
    sink.setConfirmSafe(false);
    sink.setErrorMessage(null);
    try {
      const res = await fetchFn(
        `/api/v1/imports/${encodeURIComponent(batchId)}/rollback`,
        {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (!mounted || controller.signal.aborted) return null;
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!mounted || controller.signal.aborted) return null;
        if (res.status === 403 || errBody?.code === "FORBIDDEN_ROLE") {
          sink.setErrorMessage(t("day0.rollback.errors.forbidden"));
        } else {
          sink.setErrorMessage(t("day0.rollback.errors.generic"));
        }
        return null;
      }
      const nextPlan = (await res.json()) as RollbackPlanDto;
      if (!mounted || controller.signal.aborted) return null;
      sink.setPlan(nextPlan);
      return nextPlan;
    } catch (err) {
      if (!mounted || controller.signal.aborted) return null;
      if (isAbortError(err)) return null;
      sink.setErrorMessage(t("day0.rollback.errors.generic"));
      return null;
    } finally {
      if (previewAbort === controller) {
        previewAbort = null;
        if (mounted) {
          sink.setLoading(false);
        }
      }
    }
  }

  async function executeRollback(
    mode: "full" | "safe",
    plan: RollbackPlanDto | null,
    confirmSafe: boolean,
  ): Promise<void> {
    if (!mounted || !plan) return;
    if (mode === "safe" && !confirmSafe) return;

    previewAbort?.abort();
    executeAbort?.abort();
    const controller = new AbortController();
    executeAbort = controller;
    sink.setExecuting(true);
    sink.setErrorMessage(null);
    try {
      const csrfToken = await fetchCsrfToken(fetchFn, controller.signal);
      if (!mounted || controller.signal.aborted) return;
      const res = await fetchFn(
        `/api/v1/imports/${encodeURIComponent(batchId)}/rollback`,
        {
          method: "POST",
          credentials: "include",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": makeIdempotencyKey(`rollback-${mode}`),
          },
          body: JSON.stringify({
            digest: plan.digest,
            mode,
          }),
        },
      );
      if (!mounted || controller.signal.aborted) return;
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        if (!mounted || controller.signal.aborted) return;
        if (errBody?.code === "ROLLBACK_DIGEST_MISMATCH") {
          sink.setConfirmSafe(false);
          await loadPreview();
          if (mounted && !controller.signal.aborted) {
            sink.setErrorMessage(t("day0.rollback.errors.staleDigest"));
          }
          return;
        }
        if (errBody?.code === "ROLLBACK_BLOCKED") {
          sink.setConfirmSafe(false);
          await loadPreview();
          if (mounted && !controller.signal.aborted) {
            sink.setErrorMessage(t("day0.rollback.errors.blocked"));
          }
          return;
        }
        if (errBody?.code === "LEGACY_NO_PROVENANCE") {
          sink.setErrorMessage(t("day0.rollback.errors.legacy"));
          return;
        }
        if (res.status === 403) {
          sink.setErrorMessage(t("day0.rollback.errors.forbidden"));
          return;
        }
        sink.setErrorMessage(t("day0.rollback.errors.generic"));
        return;
      }
      const result = (await res.json()) as RollbackExecuteDto;
      if (!mounted || controller.signal.aborted) return;
      sink.setExecuted(result);
      sink.setConfirmSafe(false);
      sink.onRollbackComplete?.(result);
      await loadPreview();
    } catch (err) {
      if (!mounted || controller.signal.aborted) return;
      if (isAbortError(err)) return;
      sink.setErrorMessage(t("day0.rollback.errors.generic"));
    } finally {
      if (executeAbort === controller) {
        executeAbort = null;
        if (mounted) {
          sink.setExecuting(false);
        }
      }
    }
  }

  function dispose(): void {
    mounted = false;
    previewAbort?.abort();
    previewAbort = null;
    executeAbort?.abort();
    executeAbort = null;
  }

  return {
    loadPreview,
    executeRollback,
    dispose,
  };
}
