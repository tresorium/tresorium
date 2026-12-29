import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  StatePanel,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CheckCircle2,
  History,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { presentIssue } from "../lib/presentIssue.js";
import {
  createRollbackFlowController,
  type RollbackBatchStatus,
  type RollbackBlockedItem,
  type RollbackEffectKind,
  type RollbackExecuteDto,
  type RollbackFlowController,
  type RollbackHistoryItem,
  type RollbackPlanDto,
  type RollbackSafeItem,
} from "./rollbackController";

export {
  createRollbackFlowController,
  type RollbackBatchStatus,
  type RollbackBlockedItem,
  type RollbackEffectKind,
  type RollbackExecuteDto,
  type RollbackFlowController,
  type RollbackHistoryItem,
  type RollbackPlanDto,
  type RollbackSafeItem,
};

export interface RollbackProps {
  readonly batchId: string;
  readonly onRollbackComplete?: (result: RollbackExecuteDto) => void;
}

export function Rollback({
  batchId,
  onRollbackComplete,
}: RollbackProps): React.ReactElement {
  const { t } = useTranslation();
  const [plan, setPlan] = React.useState<RollbackPlanDto | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [executing, setExecuting] = React.useState(false);
  const [confirmSafe, setConfirmSafe] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [executed, setExecuted] = React.useState<RollbackExecuteDto | null>(
    null,
  );
  const onRollbackCompleteRef = React.useRef(onRollbackComplete);
  onRollbackCompleteRef.current = onRollbackComplete;
  const tRef = React.useRef(t);
  tRef.current = t;
  const controllerRef = React.useRef<RollbackFlowController | null>(null);

  React.useEffect(() => {
    setPlan(null);
    setExecuted(null);
    setConfirmSafe(false);
    setErrorMessage(null);
    setLoading(false);
    setExecuting(false);

    const ctrl = createRollbackFlowController({
      batchId,
      t: (key) => tRef.current(key),
      sink: {
        setPlan,
        setLoading,
        setExecuting,
        setConfirmSafe,
        setErrorMessage,
        setExecuted,
        onRollbackComplete: (result) =>
          onRollbackCompleteRef.current?.(result),
      },
    });
    controllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (controllerRef.current === ctrl) {
        controllerRef.current = null;
      }
    };
  }, [batchId]);

  const loadPreview = React.useCallback(async () => {
    await controllerRef.current?.loadPreview();
  }, []);

  const executeRollback = React.useCallback(
    async (mode: "full" | "safe") => {
      await controllerRef.current?.executeRollback(mode, plan, confirmSafe);
    },
    [confirmSafe, plan],
  );

  const reasonLabel = (code: string): string =>
    t(`day0.rollback.reasons.${code}`, {
      defaultValue: presentIssue(code, t).title,
    });

  const kindLabel = (kind: RollbackEffectKind | null): string =>
    kind
      ? t(`day0.rollback.kinds.${kind}`, {
          defaultValue: presentIssue(kind, t).title,
        })
      : "";

  const statusBadgeVariant = (
    status: RollbackBatchStatus,
  ): "default" | "accent" | "warn" => {
    if (status === "reversed") return "default";
    if (status === "partially_reversed") return "warn";
    return "accent";
  };

  return (
    <Card data-testid="import-rollback-card">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <RotateCcw
              className="h-4 w-4 text-[var(--tr-fg-muted)]"
              aria-hidden="true"
            />
            <CardTitle className="text-base">
              {t("day0.rollback.title")}
            </CardTitle>
          </div>
          <div className="flex items-center gap-2">
            {plan && (
              <Badge variant={statusBadgeVariant(plan.batch.status)}>
                {t(`day0.rollback.status.${plan.batch.status}`, {
                  defaultValue: presentIssue(plan.batch.status, t).title,
                })}
              </Badge>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || executing}
              onClick={() => void loadPreview()}
              data-testid="rollback-preview-button"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {plan
                ? t("day0.rollback.refreshButton")
                : t("day0.rollback.previewButton")}
            </Button>
          </div>
        </div>
        <CardDescription>{t("day0.rollback.description")}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {errorMessage && (
          <div
            role="alert"
            data-testid="rollback-error-banner"
            className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] p-3 text-xs text-[var(--tr-fg)]"
          >
            <ShieldAlert
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-danger)]"
              aria-hidden="true"
            />
            <p>{errorMessage}</p>
          </div>
        )}

        {executed && (
          <div
            data-testid="rollback-executed-banner"
            className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] p-3 text-xs"
          >
            <div className="flex items-center gap-2 font-semibold">
              <CheckCircle2
                className="h-4 w-4 text-[var(--tr-accent)]"
                aria-hidden="true"
              />
              <span>
                {executed.mode === "full"
                  ? t("day0.rollback.done.titleFull")
                  : t("day0.rollback.done.titleSafe")}
              </span>
            </div>
            <div className="tr-tabular flex flex-wrap gap-3 text-[11px] text-[var(--tr-fg-muted)]">
              <span>
                {t("day0.rollback.done.voided", {
                  count: executed.voidedIds.length,
                })}
              </span>
              {executed.revertedBackfillIds.length > 0 && (
                <span>
                  {t("day0.rollback.done.backfills", {
                    count: executed.revertedBackfillIds.length,
                  })}
                </span>
              )}
              {executed.rejectedProposalIds.length > 0 && (
                <span>
                  {t("day0.rollback.done.proposals", {
                    count: executed.rejectedProposalIds.length,
                  })}
                </span>
              )}
              {executed.blockedCount > 0 && (
                <span>
                  {t("day0.rollback.done.keptBlocked", {
                    count: executed.blockedCount,
                  })}
                </span>
              )}
            </div>
            {executed.revertedOpening && (
              <p className="text-[11px] text-[var(--tr-fg-muted)]">
                {t("day0.rollback.done.openingReverted")}
              </p>
            )}
          </div>
        )}

        {loading && !plan && (
          <p className="tr-muted text-xs">{t("day0.rollback.loading")}</p>
        )}

        {plan &&
          (() => {
            const isCoverageOnly =
              plan.safe.length > 0 && plan.safeItems.length === 0;
            const isConfirmationsOnly =
              !plan.legacyWithoutProvenance &&
              !plan.alreadyReversed &&
              !plan.canFullRollback &&
              !plan.canSafeRollback &&
              plan.blocked.length === 0 &&
              plan.safe.length === 0;
            const safeDisplayCount = isCoverageOnly
              ? plan.safe.length
              : plan.safeItems.length;
            return (
              <div className="space-y-4">
                {/* Summary counters */}
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                    <p className="tr-muted text-xs">
                      {isCoverageOnly
                        ? t("day0.rollback.summary.coverageCount")
                        : t("day0.rollback.summary.safeCount")}
                    </p>
                    <p
                      className="tr-tabular mt-1 text-lg font-bold"
                      data-testid="rollback-safe-count"
                    >
                      {safeDisplayCount}
                    </p>
                  </div>
                  <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                    <p className="tr-muted text-xs">
                      {t("day0.rollback.summary.blockedCount")}
                    </p>
                    <p
                      className="tr-tabular mt-1 text-lg font-bold"
                      data-testid="rollback-blocked-count"
                    >
                      {plan.blocked.length}
                    </p>
                  </div>
                  <div className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3">
                    <p className="tr-muted text-xs">
                      {t("day0.rollback.summary.settledCount")}
                    </p>
                    <p className="tr-tabular mt-1 text-lg font-bold">
                      {plan.reversedEffectCount}
                    </p>
                  </div>
                </div>

                {/* State banners & strict 2-mode controls (NEVER offers force delete!) */}
                {plan.legacyWithoutProvenance ? (
                  <StatePanel
                    state="empty"
                    title={t("day0.rollback.legacy.title")}
                    description={t("day0.rollback.legacy.description")}
                  />
                ) : plan.alreadyReversed ? (
                  <StatePanel
                    state="empty"
                    title={t("day0.rollback.alreadyReversed.title")}
                    description={t("day0.rollback.alreadyReversed.description")}
                  />
                ) : plan.canFullRollback ? (
                  <div
                    className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] p-3.5"
                    data-testid={
                      isCoverageOnly
                        ? "rollback-coverage-only-banner"
                        : "rollback-clean-banner"
                    }
                  >
                    <div className="flex items-start gap-2.5">
                      <ShieldCheck
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                        aria-hidden="true"
                      />
                      <div className="space-y-1 text-xs">
                        <p className="font-semibold">
                          {isCoverageOnly
                            ? t("day0.rollback.coverageOnlyBanner.title")
                            : t("day0.rollback.cleanBanner.title")}
                        </p>
                        <p className="tr-muted">
                          {isCoverageOnly
                            ? t("day0.rollback.coverageOnlyBanner.description", {
                                count: plan.safe.length,
                              })
                            : t("day0.rollback.cleanBanner.description", {
                                count: plan.safeItems.length,
                              })}
                        </p>
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <Button
                        variant="danger"
                        disabled={executing || loading}
                        onClick={() => void executeRollback("full")}
                        data-testid="rollback-full-button"
                      >
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                        {executing
                          ? t("day0.rollback.executing")
                          : isCoverageOnly
                            ? t("day0.rollback.coverageOnlyActionButton")
                            : t("day0.rollback.fullActionButton")}
                      </Button>
                    </div>
                  </div>
                ) : plan.canSafeRollback ? (
                  <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warning)] bg-[var(--tr-surface-subtle)] p-3.5">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warning)]"
                        aria-hidden="true"
                      />
                      <div className="space-y-1 text-xs">
                        <p className="font-semibold">
                          {t("day0.rollback.partialBanner.title")}
                        </p>
                        <p className="tr-muted">
                          {t("day0.rollback.partialBanner.description", {
                            blocked: plan.blocked.length,
                            safe: plan.safeItems.length,
                          })}
                        </p>
                      </div>
                    </div>

                    <label className="flex cursor-pointer items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 text-xs">
                      <input
                        type="checkbox"
                        checked={confirmSafe}
                        onChange={(e) => setConfirmSafe(e.target.checked)}
                        disabled={executing || loading}
                        data-testid="rollback-safe-confirm-checkbox"
                        className="mt-0.5 h-4 w-4 accent-[var(--tr-accent)]"
                      />
                      <span>
                        {t("day0.rollback.confirmSafeLabel", {
                          safe: plan.safeItems.length,
                          blocked: plan.blocked.length,
                        })}
                      </span>
                    </label>

                    <div className="flex justify-end">
                      <Button
                        variant="danger"
                        disabled={!confirmSafe || executing || loading}
                        onClick={() => void executeRollback("safe")}
                        data-testid="rollback-safe-button"
                      >
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                        {executing
                          ? t("day0.rollback.executing")
                          : t("day0.rollback.safeActionButton", {
                              count: plan.safeItems.length,
                            })}
                      </Button>
                    </div>
                  </div>
                ) : isConfirmationsOnly ? (
                  <StatePanel
                    state="empty"
                    title={t("day0.rollback.confirmationsOnlyBanner.title")}
                    description={t(
                      "day0.rollback.confirmationsOnlyBanner.description",
                    )}
                  />
                ) : (
                  <StatePanel
                    state="empty"
                    title={t("day0.rollback.noneSafeBanner.title")}
                    description={t("day0.rollback.noneSafeBanner.description")}
                  />
                )}

            {/* Itemized protected items */}
            {plan.blocked.length > 0 && (
              <div className="space-y-2" data-testid="rollback-blocked-list">
                <p className="text-xs font-semibold">
                  {t("day0.rollback.blockedListTitle", {
                    count: plan.blocked.length,
                  })}
                </p>
                <ul className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                  {plan.blocked.map((item, idx) => (
                    <li
                      key={`${item.id}-${item.effectId ?? "legacy"}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span className="tr-tabular text-[11px] font-medium text-[var(--tr-fg-muted)]">
                          #{idx + 1}
                        </span>
                        {item.kind && (
                          <Badge variant="default" className="text-[10px]">
                            {kindLabel(item.kind)}
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {item.reasons.map((code) => (
                          <Badge
                            key={code}
                            variant="warn"
                            className="text-[10px]"
                          >
                            {reasonLabel(code)}
                          </Badge>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Itemized safe items */}
            {plan.safeItems.length > 0 && (
              <div className="space-y-2" data-testid="rollback-safe-list">
                <p className="text-xs font-semibold">
                  {t("day0.rollback.safeListTitle", {
                    count: plan.safeItems.length,
                  })}
                </p>
                <ul className="divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)]">
                  {plan.safeItems.map((item, idx) => (
                    <li
                      key={item.effectId}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <span className="tr-tabular text-[11px] font-medium text-[var(--tr-fg-muted)]">
                        #{idx + 1}
                      </span>
                      <Badge variant="default" className="text-[10px]">
                        {kindLabel(item.kind)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Reversal history */}
            {plan.reversals.length > 0 && (
              <div className="space-y-2" data-testid="rollback-history-list">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <History
                    className="h-3.5 w-3.5 text-[var(--tr-fg-muted)]"
                    aria-hidden="true"
                  />
                  <span>{t("day0.rollback.historyTitle")}</span>
                </div>
                <ul className="space-y-1.5">
                  {plan.reversals.map((rev) => (
                    <li
                      key={rev.id}
                      className="tr-surface-subtle tr-tabular flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] px-3 py-2 text-[11px]"
                    >
                      <span>
                        {t("day0.rollback.historyItem", {
                          mode: t(`day0.rollback.modes.${rev.mode}`),
                          reversed: rev.reversedCount,
                          blocked: rev.blockedCount,
                        })}
                      </span>
                      <span className="tr-muted">
                        {new Date(rev.createdAt).toLocaleString()}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
              </div>
            );
          })()}
      </CardContent>
    </Card>
  );
}
