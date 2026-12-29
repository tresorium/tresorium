import {
  isRegisteredProposalKind,
  isWave2ProposalKind,
  isWave3ProposalKind,
  type View,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  Badge,
  Button,
  CoinGlintBurst,
  formatMoney,
  MoneyAmount,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Pencil,
  RefreshCw,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  subscribeSessionClear,
  subscribeSessionUserChange,
} from "../session.js";
import {
  ActionPreviewCard,
  redactMonetaryTextForPrivacy,
  type TresoReferenceData,
} from "./ActionPreviewCard.js";
import { usePrivacyMode } from "./PrivacyModeContext.js";
import {
  approveProposalAndInvalidate,
  rejectProposalAction,
} from "./proposalHandoff.js";
import type {
  AiProposalViewDto,
  TresoReceiptStageMeta,
} from "./tresoChatStore.js";

export interface ProposalCardProps {
  readonly proposal: AiProposalViewDto;
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly canWrite: boolean;
  readonly view?: View;
  readonly workspaceKind?: WorkspaceKind;
  readonly referenceData?: TresoReferenceData;
  readonly categoryNameById?: ReadonlyMap<string, string>;
  readonly receiptMeta?: TresoReceiptStageMeta | null;
  /** Compact container-width layout (true inside narrow 400px drawer, false on full /assistant). */
  readonly compact?: boolean;
  readonly onBeginEdit?: () => void;
  readonly onApproved?: (updated: AiProposalViewDto) => void;
  readonly onRejected?: (updated: AiProposalViewDto) => void;
  readonly onEdit?: (proposal: AiProposalViewDto) => void;
  readonly onNavigate?: (path: string) => void;
  readonly onRefresh?: () => void;
}

function formatDateTimeDisplay(iso: string | null, fmtLocale: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function formatMinorSafe(
  minorStr: string,
  currency: string,
  fmtLocale: string,
): string {
  try {
    return formatMoney({ minor: BigInt(minorStr), currency }, fmtLocale);
  } catch {
    return `${minorStr} ${currency}`;
  }
}

function isProposalExpired(proposal: AiProposalViewDto): boolean {
  if (proposal.status !== "pending") return false;
  const expiresMs = Date.parse(proposal.expiresAt);
  return !Number.isNaN(expiresMs) && expiresMs <= Date.now();
}

export function ProposalCard(props: ProposalCardProps): React.JSX.Element {
  const {
    proposal,
    locale,
    baseCurrency,
    canWrite,
    view,
    workspaceKind,
    referenceData,
    categoryNameById,
    receiptMeta,
    compact = false,
    onBeginEdit,
    onApproved,
    onRejected,
    onEdit,
    onNavigate,
    onRefresh,
  } = props;

  // Delegate to the full inline-editable ActionPreviewCard for all Wave 2-3 kinds
  // and Wave 1 kinds whenever metadata, actionPayload, deterministicSummary, or referenceData is present.
  const useActionPreviewCard =
    isWave2ProposalKind(proposal.proposalKind) ||
    isWave3ProposalKind(proposal.proposalKind) ||
    (isRegisteredProposalKind(proposal.proposalKind) &&
      (proposal.proposalKind === "propose_transaction" ||
        proposal.proposalKind === "propose_transaction_update" ||
        proposal.proposalKind === "propose_receipt_commit" ||
        proposal.proposalKind === "propose_refresh_free_quotes" ||
        proposal.deterministicSummary !== undefined ||
        proposal.actionPayload !== undefined ||
        referenceData !== undefined));

  if (useActionPreviewCard) {
    return (
      <ActionPreviewCard
        proposal={proposal}
        locale={locale}
        baseCurrency={baseCurrency}
        view={view}
        workspaceKind={workspaceKind}
        canWrite={canWrite}
        referenceData={referenceData}
        categoryNameById={categoryNameById}
        receiptMeta={receiptMeta}
        compact={compact}
        onBeginEdit={onBeginEdit}
        onApproved={onApproved}
        onRejected={onRejected}
        onEdit={onEdit}
        onNavigate={onNavigate}
        onRefresh={onRefresh}
      />
    );
  }

  return (
    <LegacyProposalCard
      proposal={proposal}
      locale={locale}
      baseCurrency={baseCurrency}
      canWrite={canWrite}
      categoryNameById={categoryNameById}
      onApproved={onApproved}
      onRejected={onRejected}
      onEdit={onEdit}
      onRefresh={onRefresh}
    />
  );
}

function LegacyProposalCard({
  proposal,
  locale,
  baseCurrency,
  canWrite,
  categoryNameById,
  onApproved,
  onRejected,
  onEdit,
  onRefresh,
}: ProposalCardProps): React.JSX.Element {
  const { t } = useTranslation();
  const { masked } = usePrivacyMode();
  const fmtLocale = getFormattingLocale(locale);
  const [busyAction, setBusyAction] = React.useState<
    "approve" | "reject" | null
  >(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [justApproved, setJustApproved] = React.useState<boolean>(false);
  const [privacyRevealed, setPrivacyRevealed] = React.useState<boolean>(false);

  React.useEffect(() => {
    setPrivacyRevealed(false);
  }, [masked, proposal.id, proposal.revision]);

  React.useEffect(() => {
    const resetReveal = () => setPrivacyRevealed(false);
    const unsubClear = subscribeSessionClear(resetReveal);
    const unsubUser = subscribeSessionUserChange(resetReveal);
    return () => {
      unsubClear();
      unsubUser();
    };
  }, []);

  const hasMonetaryContent = Boolean(
    proposal.budgetProposal || proposal.goalProposal,
  );
  const isPrivacyHidden = masked && !privacyRevealed;
  const confirmBlockedByPrivacy = isPrivacyHidden && hasMonetaryContent;

  const expired = isProposalExpired(proposal);
  const statusKey = expired ? "expired" : proposal.status;
  const canDecide = canWrite && proposal.status === "pending" && !expired;

  const badgeVariant: "default" | "accent" | "warn" | "outline" =
    statusKey === "approved"
      ? "accent"
      : statusKey === "rejected" || statusKey === "expired"
        ? "default"
        : "warn";

  const mapError = (code: string | null | undefined): string => {
    if (code === "AI_PROPOSAL_EXPIRED") {
      return t("assistant.errors.proposalExpired");
    }
    if (code === "AI_PROPOSAL_ALREADY_DECIDED") {
      return t("assistant.errors.alreadyDecided");
    }
    if (code === "MODULE_DISABLED") {
      return t("assistant.errors.moduleDisabled");
    }
    if (code === "FORBIDDEN") {
      return t("assistant.errors.forbidden");
    }
    return t("assistant.errors.decisionFailed");
  };

  const handleApprove = async () => {
    if (!canDecide || busyAction !== null || confirmBlockedByPrivacy) return;
    setErrorMessage(null);
    setBusyAction("approve");
    const result = await approveProposalAndInvalidate(proposal);
    setBusyAction(null);
    if (!result.ok || !result.proposal) {
      setErrorMessage(mapError(result.errorCode));
      return;
    }
    setJustApproved(true);
    onApproved?.(result.proposal);
  };

  const handleReject = async () => {
    if (!canDecide || busyAction !== null) return;
    setErrorMessage(null);
    setBusyAction("reject");
    const result = await rejectProposalAction(proposal);
    setBusyAction(null);
    if (!result.ok || !result.proposal) {
      setErrorMessage(mapError(result.errorCode));
      return;
    }
    onRejected?.(result.proposal);
  };

  const ruleCategoryName = proposal.ruleProposal
    ? (categoryNameById?.get(proposal.ruleProposal.categoryId) ??
      t("pickers.selectedCategory", { defaultValue: "Selected category" }))
    : null;
  const budgetCategoryName = proposal.budgetProposal
    ? (categoryNameById?.get(proposal.budgetProposal.categoryId) ??
      t("pickers.selectedCategory", { defaultValue: "Selected category" }))
    : null;

  return (
    <article
      data-testid={`proposal-card-${proposal.id}`}
      data-status={statusKey}
      className={`relative space-y-2.5 rounded-[var(--tr-radius-md)] border p-3.5 text-xs transition ${
        statusKey === "approved"
          ? "border-[var(--tr-success)]/45 bg-[var(--tr-success-soft)]/50"
          : "border-[var(--tr-border)] bg-[var(--tr-surface)] shadow-[var(--tr-elev-1)]"
      }`}
    >
      {justApproved ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center">
          <CoinGlintBurst active={justApproved} />
        </div>
      ) : null}

      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="accent" className="text-[10px]">
              {t(`assistant.proposalKinds.${proposal.proposalKind}`, {
                defaultValue: proposal.proposalKind,
              })}
            </Badge>
            <Badge variant={badgeVariant} className="text-[10px]">
              {t(`assistant.proposalStatus.${statusKey}`, {
                defaultValue: statusKey,
              })}
            </Badge>
            <Badge variant="outline" className="text-[10px]">
              {proposal.visibility === "shared"
                ? t("assistant.proposalFields.scopeShared")
                : t("assistant.proposalFields.scopePrivate")}
            </Badge>
          </div>
          <h3 className="text-sm font-semibold leading-snug text-[var(--tr-fg)]">
            {isPrivacyHidden && hasMonetaryContent
              ? redactMonetaryTextForPrivacy(proposal.title)
              : proposal.title}
          </h3>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--tr-fg-muted)]">
          <Clock className="h-3 w-3" aria-hidden="true" />
          <span>
            {t("assistant.proposalFields.expiresAt", {
              time: formatDateTimeDisplay(proposal.expiresAt, fmtLocale),
            })}
          </span>
        </span>
      </div>

      {masked && hasMonetaryContent ? (
        <div
          data-testid="proposal-privacy-gate"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-2.5 py-1.5 text-[11px]"
        >
          <span className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]">
            {isPrivacyHidden ? (
              <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
            )}
            <span>
              {isPrivacyHidden && canDecide
                ? t("tresoPrivacy.confirmBlockedHint")
                : t("tresoPrivacy.maskedNotice")}
            </span>
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="proposal-privacy-reveal-btn"
            aria-pressed={privacyRevealed}
            onClick={() => setPrivacyRevealed((prev) => !prev)}
            className="min-h-[44px] px-2.5 text-xs md:h-7 md:min-h-0 md:px-2 md:text-[11px]"
          >
            {isPrivacyHidden ? (
              <>
                <Eye className="h-3 w-3" aria-hidden="true" />
                <span>{t("tresoPrivacy.revealAction")}</span>
              </>
            ) : (
              <>
                <EyeOff className="h-3 w-3" aria-hidden="true" />
                <span>{t("tresoPrivacy.hideAction")}</span>
              </>
            )}
          </Button>
        </div>
      ) : null}

      <p className="leading-relaxed text-[var(--tr-fg-muted)]">
        {isPrivacyHidden && hasMonetaryContent
          ? redactMonetaryTextForPrivacy(proposal.rationale)
          : proposal.rationale}
      </p>

      {proposal.affectedCount !== null &&
      proposal.affectedCount !== undefined ? (
        <p
          data-testid="proposal-affected-count"
          className="inline-flex items-center gap-1.5 rounded-[var(--tr-radius-xs)] bg-[var(--tr-accent-soft)]/60 px-2 py-1 text-[11px] font-semibold text-[var(--tr-accent-soft-fg)]"
        >
          <span>
            {t("tresoProposal.affectedCount", {
              count: proposal.affectedCount,
            })}
          </span>
        </p>
      ) : null}

      {proposal.ruleProposal ? (
        <dl className="grid grid-cols-2 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-[11px]">
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("assistant.proposalFields.pattern")}
            </dt>
            <dd className="mt-0.5 truncate font-mono font-medium text-[var(--tr-fg)]">
              {proposal.ruleProposal.pattern}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("tresoProposal.categoryLabel")}
            </dt>
            <dd className="mt-0.5 truncate font-medium text-[var(--tr-fg)]">
              {ruleCategoryName}
            </dd>
          </div>
        </dl>
      ) : null}

      {proposal.budgetProposal ? (
        <dl className="grid grid-cols-2 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-[11px]">
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("assistant.proposalFields.limit")}
            </dt>
            <dd className="mt-0.5 font-mono font-semibold text-[var(--tr-fg)]">
              {/^-?\d+$/.test(proposal.budgetProposal.limitMinor.trim()) ? (
                <MoneyAmount
                  minor={BigInt(proposal.budgetProposal.limitMinor)}
                  currency={proposal.budgetProposal.currency || baseCurrency}
                  locale={fmtLocale}
                  privacyMasked={isPrivacyHidden}
                />
              ) : (
                formatMinorSafe(
                  proposal.budgetProposal.limitMinor,
                  proposal.budgetProposal.currency || baseCurrency,
                  fmtLocale,
                )
              )}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("tresoProposal.categoryLabel")}
            </dt>
            <dd className="mt-0.5 truncate font-medium text-[var(--tr-fg)]">
              {budgetCategoryName}
            </dd>
          </div>
        </dl>
      ) : null}

      {proposal.goalProposal ? (
        <dl className="grid grid-cols-2 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5 text-[11px]">
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("assistant.proposalFields.goalName")}
            </dt>
            <dd className="mt-0.5 truncate font-medium text-[var(--tr-fg)]">
              {proposal.goalProposal.name}
            </dd>
          </div>
          <div>
            <dt className="text-[var(--tr-fg-subtle)]">
              {t("assistant.proposalFields.target")}
            </dt>
            <dd className="mt-0.5 font-mono font-semibold text-[var(--tr-fg)]">
              {/^-?\d+$/.test(proposal.goalProposal.targetMinor.trim()) ? (
                <MoneyAmount
                  minor={BigInt(proposal.goalProposal.targetMinor)}
                  currency={proposal.goalProposal.currency || baseCurrency}
                  locale={fmtLocale}
                  privacyMasked={isPrivacyHidden}
                />
              ) : (
                formatMinorSafe(
                  proposal.goalProposal.targetMinor,
                  proposal.goalProposal.currency || baseCurrency,
                  fmtLocale,
                )
              )}
            </dd>
          </div>
        </dl>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          data-testid={`proposal-error-${proposal.id}`}
          className="flex items-start gap-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)]/50 px-2.5 py-1.5 text-[11px] text-[var(--tr-danger)]"
        >
          <AlertTriangle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {statusKey === "approved" ? (
        <div
          role="status"
          data-testid={`proposal-approved-banner-${proposal.id}`}
          className="flex items-center gap-1.5 font-semibold text-[var(--tr-success-fg)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t("tresoProposal.approvedTitle")}</span>
        </div>
      ) : statusKey === "applying" ? (
        <div
          role="status"
          data-testid={`proposal-applying-banner-${proposal.id}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)]/50 px-2.5 py-2 text-xs text-[var(--tr-warn-fg)]"
        >
          <span className="inline-flex items-center gap-1.5 font-medium">
            <RefreshCw
              className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{t("tresoAction.applyingBanner")}</span>
          </span>
          {onRefresh ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`proposal-applying-refresh-${proposal.id}`}
              onClick={onRefresh}
              className="min-h-[44px] md:h-7 md:min-h-0"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>{t("tresoAction.applyingRefreshAction")}</span>
            </Button>
          ) : null}
        </div>
      ) : statusKey === "rejected" ? (
        <div
          role="status"
          data-testid={`proposal-rejected-banner-${proposal.id}`}
          className="flex items-center gap-1.5 text-[var(--tr-fg-muted)]"
        >
          <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("tresoProposal.rejectedTitle")}</span>
        </div>
      ) : canDecide ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null || confirmBlockedByPrivacy}
            onClick={() => void handleApprove()}
            data-testid={`proposal-approve-${proposal.id}`}
            className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2.5"
          >
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === "approve"
                ? t("assistant.approvingButton")
                : t("tresoProposal.approveAction")}
            </span>
          </Button>

          {onEdit ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => onEdit(proposal)}
              data-testid={`proposal-edit-${proposal.id}`}
              className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2.5"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("tresoProposal.editAction")}</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busyAction !== null}
            onClick={() => void handleReject()}
            data-testid={`proposal-reject-${proposal.id}`}
            className="min-h-[44px] px-3 text-xs md:min-h-[34px] md:px-2"
          >
            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === "reject"
                ? t("assistant.rejectingButton")
                : t("tresoProposal.rejectAction")}
            </span>
          </Button>
        </div>
      ) : null}
    </article>
  );
}
