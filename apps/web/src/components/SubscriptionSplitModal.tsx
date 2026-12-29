import {
  DEFAULT_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
  formatMinorDecimal,
  MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
  SUBSCRIPTION_SPLIT_MODES,
  type SubscriptionSplitMode,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  MoneyAmount,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  CalendarClock,
  Plus,
  ShieldCheck,
  Trash2,
  Users,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import {
  ApiClientError,
  deleteSubscriptionSplit,
  getSubscriptionSplit,
  type SubscriptionSplitDto,
  upsertSubscriptionSplit,
} from "../lib/api.js";
import {
  evaluateSubscriptionSplitDraft,
  type SplitDraftValidationError,
  type SplitParticipantDraftRow,
} from "../lib/subscriptionSplitsModel.js";

export interface SplitSubscriptionTarget {
  readonly id: string;
  readonly scopeId: string;
  readonly label: string;
  readonly payee: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly nextDueOn: string;
}

export interface SplitLocalPartyOption {
  readonly id: string;
  readonly scopeId: string;
  readonly alias: string;
}

export interface SubscriptionSplitModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly subscription: SplitSubscriptionTarget | null;
  readonly existingSplit: SubscriptionSplitDto | null;
  readonly localParties: readonly SplitLocalPartyOption[];
  readonly locale: UiLocaleId;
  readonly canWrite: boolean;
  readonly onSaved: (split: SubscriptionSplitDto) => void;
  readonly onDeleted: (subscriptionId: string) => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function buildInitialRows(
  existingSplit: SubscriptionSplitDto | null,
  currency: string,
): SplitParticipantDraftRow[] {
  if (existingSplit && existingSplit.participants.length > 0) {
    return existingSplit.participants.map((p, idx) => ({
      key: `row-${idx + 1}-${p.partyId}`,
      partyId: p.partyId,
      partyAlias: p.partyAlias,
      exactText:
        p.exactMinor !== null
          ? formatMinorDecimal(BigInt(p.exactMinor), currency)
          : "",
      shareWeightText:
        p.shareWeight !== null && p.shareWeight !== undefined
          ? String(p.shareWeight)
          : "1",
    }));
  }
  return [
    {
      key: "row-1",
      partyId: null,
      partyAlias: "",
      exactText: "",
      shareWeightText: "1",
    },
  ];
}

export function SubscriptionSplitModal({
  open,
  onOpenChange,
  subscription,
  existingSplit,
  localParties,
  locale,
  canWrite,
  onSaved,
  onDeleted,
}: SubscriptionSplitModalProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [splitMode, setSplitMode] =
    React.useState<SubscriptionSplitMode>("equal");
  const [ownerIncluded, setOwnerIncluded] = React.useState(true);
  const [ownerShareWeightText, setOwnerShareWeightText] = React.useState("1");
  const [dueOffsetDaysText, setDueOffsetDaysText] = React.useState(
    String(DEFAULT_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS),
  );
  const [autoAccrue, setAutoAccrue] = React.useState(true);
  const [enabled, setEnabled] = React.useState(true);
  const [participants, setParticipants] = React.useState<
    readonly SplitParticipantDraftRow[]
  >([]);
  const [loadedSplit, setLoadedSplit] =
    React.useState<SubscriptionSplitDto | null>(existingSplit);
  const [loadStatus, setLoadStatus] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [reloadCounter, setReloadCounter] = React.useState(0);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [apiError, setApiError] = React.useState<string | null>(null);

  const hydrateFromSplit = React.useCallback(
    (split: SubscriptionSplitDto | null, currency: string) => {
      setLoadedSplit(split);
      setSplitMode(split?.splitMode ?? "equal");
      setOwnerIncluded(split?.ownerIncluded ?? true);
      setOwnerShareWeightText(
        split?.ownerShareWeight !== null &&
          split?.ownerShareWeight !== undefined
          ? String(split.ownerShareWeight)
          : "1",
      );
      setDueOffsetDaysText(
        String(
          split?.dueOffsetDays ?? DEFAULT_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
        ),
      );
      setAutoAccrue(split?.autoAccrue ?? true);
      setEnabled(split?.enabled ?? true);
      setParticipants(buildInitialRows(split, currency));
      setConfirmDelete(false);
      setApiError(null);
    },
    [],
  );

  React.useEffect(() => {
    if (!open || !subscription) return;
    const controller = new AbortController();
    let active = true;
    setLoadStatus("loading");
    setApiError(null);
    setConfirmDelete(false);

    void getSubscriptionSplit(subscription.id, controller.signal)
      .then((res) => {
        if (!active) return;
        hydrateFromSplit(res.split ?? null, subscription.currency);
        setLoadStatus("ready");
      })
      .catch((err) => {
        if (
          !active ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        // Fail closed: never show a blank overwrite modal when fresh fetch fails!
        setLoadStatus("error");
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [open, subscription, reloadCounter, hydrateFromSplit]);

  const sameScopeParties = React.useMemo(() => {
    if (!subscription) return [];
    return localParties.filter((p) => p.scopeId === subscription.scopeId);
  }, [localParties, subscription]);

  const partyByLowerAlias = React.useMemo(() => {
    const map = new Map<string, SplitLocalPartyOption>();
    for (const party of sameScopeParties) {
      map.set(party.alias.trim().toLowerCase(), party);
    }
    return map;
  }, [sameScopeParties]);

  const totalMinor = React.useMemo(() => {
    if (!subscription) return 0n;
    try {
      return BigInt(subscription.amountMinor);
    } catch {
      return 0n;
    }
  }, [subscription]);

  const evaluation = React.useMemo(
    () =>
      evaluateSubscriptionSplitDraft({
        totalMinor,
        currency: subscription?.currency ?? "PLN",
        splitMode,
        ownerIncluded,
        ownerShareWeightText,
        dueOffsetDaysText,
        participants,
      }),
    [
      totalMinor,
      subscription?.currency,
      splitMode,
      ownerIncluded,
      ownerShareWeightText,
      dueOffsetDaysText,
      participants,
    ],
  );

  const fmt = React.useCallback(
    (minorVal: bigint, ccy: string) =>
      formatMoney({ minor: minorVal, currency: ccy }, fmtLocale),
    [fmtLocale],
  );

  const validationMessage = React.useCallback(
    (code: SplitDraftValidationError | null): string | null => {
      if (!code) return null;
      switch (code) {
        case "EMPTY_PARTICIPANTS":
          return t("subscriptions.split.errors.emptyParticipants");
        case "TOO_MANY_PARTICIPANTS":
          return t("subscriptions.split.errors.tooManyParticipants");
        case "DUPLICATE_PARTICIPANT":
          return t("subscriptions.split.errors.duplicateParticipant");
        case "CARD_SECRET_FORBIDDEN":
          return t("subscriptions.errors.cardSecretForbidden");
        case "INVALID_DUE_OFFSET_DAYS":
          return t("subscriptions.split.errors.invalidDueOffset", {
            max: MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
          });
        case "INVALID_SHARE_WEIGHT":
          return t("subscriptions.split.errors.invalidShareWeight");
        case "INVALID_EXACT_AMOUNT":
          return t("subscriptions.split.errors.invalidExactAmount");
        case "EXACT_SUM_EXCEEDS_TOTAL":
          return t("subscriptions.split.errors.exactExceedsTotal");
        case "EXACT_SUM_MISMATCH":
          return t("subscriptions.split.errors.exactSumMismatch");
        default:
          return t("subscriptions.split.errors.generic");
      }
    },
    [t],
  );

  const mapApiError = React.useCallback(
    (err: unknown): string => {
      if (err instanceof ApiClientError) {
        switch (err.code) {
          case "CARD_SECRET_FORBIDDEN":
            return t("subscriptions.errors.cardSecretForbidden");
          case "SPLIT_SUM_MISMATCH":
            return t("subscriptions.split.errors.exactExceedsTotal");
          case "DUPLICATE_SPLIT_PARTICIPANT":
            return t("subscriptions.split.errors.duplicateParticipant");
          case "SCOPE_MISMATCH":
            return t("subscriptions.errors.scopeMismatch");
          case "FORBIDDEN_ROLE":
          case "FORBIDDEN":
            return t("subscriptions.errors.forbidden");
          case "REVISION_CONFLICT":
            return t("subscriptions.split.errors.revisionConflict");
          case "MODULE_DISABLED":
            return t("subscriptions.split.errors.moduleDisabled");
          default:
            return t("subscriptions.split.errors.generic");
        }
      }
      return t("subscriptions.split.errors.generic");
    },
    [t],
  );

  const handleAddRow = () => {
    setParticipants((prev) => [
      ...prev,
      {
        key: `row-${Date.now()}-${prev.length + 1}`,
        partyId: null,
        partyAlias: "",
        exactText: "",
        shareWeightText: "1",
      },
    ]);
  };

  const handleRemoveRow = (key: string) => {
    setParticipants((prev) =>
      prev.length > 1 ? prev.filter((item) => item.key !== key) : prev,
    );
  };

  const handleAliasChange = (key: string, nextAlias: string) => {
    const matched = partyByLowerAlias.get(nextAlias.trim().toLowerCase());
    setParticipants((prev) =>
      prev.map((row) =>
        row.key === key
          ? {
              ...row,
              partyAlias: nextAlias,
              partyId: matched ? matched.id : null,
            }
          : row,
      ),
    );
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!subscription || !canWrite || loadStatus !== "ready" || !evaluation.canSubmit) return;
    setSaving(true);
    setApiError(null);
    try {
      const payload = {
        splitMode,
        ownerIncluded,
        ownerShareWeight:
          splitMode === "shares" && ownerIncluded
            ? evaluation.ownerShareWeight
            : null,
        dueOffsetDays:
          evaluation.dueOffsetDays ??
          DEFAULT_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
        autoAccrue,
        enabled,
        expectedSplitId: loadedSplit ? loadedSplit.id : null,
        ...(loadedSplit ? { expectedRevision: loadedSplit.revision } : {}),
        participants: evaluation.payloadParticipants.map((p) => ({
          ...(p.partyId ? { partyId: p.partyId } : { partyAlias: p.partyAlias }),
          ...(p.exactMinor !== undefined ? { exactMinor: p.exactMinor } : {}),
          ...(p.shareWeight !== undefined
            ? { shareWeight: p.shareWeight }
            : {}),
        })),
      };
      const res = await upsertSubscriptionSplit(subscription.id, payload);
      if (res.split) {
        onSaved(res.split);
      }
      onOpenChange(false);
    } catch (err) {
      setApiError(mapApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!subscription || !canWrite || loadStatus !== "ready") return;
    setDeleting(true);
    setApiError(null);
    try {
      await deleteSubscriptionSplit(subscription.id, {
        ...(loadedSplit
          ? {
              expectedRevision: loadedSplit.revision,
              expectedSplitId: loadedSplit.id,
            }
          : {}),
      });
      onDeleted(subscription.id);
      onOpenChange(false);
    } catch (err) {
      setApiError(mapApiError(err));
    } finally {
      setDeleting(false);
    }
  };

  const activeError =
    apiError ??
    (participants.some((p) => p.partyAlias.trim().length > 0) ||
    evaluation.errorCode === "INVALID_DUE_OFFSET_DAYS"
      ? validationMessage(evaluation.errorCode)
      : null);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving && !deleting) {
          onOpenChange(nextOpen);
        }
      }}
    >
      <DialogContent
        closeLabel={t("common.close")}
        data-testid="subscription-split-modal"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Users
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <span>
              {loadedSplit ?? existingSplit
                ? t("subscriptions.split.dialogEditTitle")
                : t("subscriptions.split.dialogTitle")}
            </span>
          </DialogTitle>
          <DialogDescription>
            {subscription
              ? t("subscriptions.split.dialogDescription", {
                  name: subscription.label,
                  amount: fmt(totalMinor, subscription.currency),
                })
              : ""}
          </DialogDescription>
        </DialogHeader>

        {subscription && loadStatus === "loading" ? (
          <div
            data-testid="subscription-split-loading"
            className="tr-muted py-6 text-center text-xs"
          >
            {t("common.loading")}
          </div>
        ) : subscription && loadStatus === "error" ? (
          <div
            role="alert"
            data-testid="subscription-split-load-error"
            className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] p-3 text-xs text-[var(--tr-danger-fg)]"
          >
            <p>{t("subscriptions.split.errors.loadFailed")}</p>
            <div className="flex items-center justify-end gap-2">
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="sm">
                  {t("common.close")}
                </Button>
              </DialogClose>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="subscription-split-retry-btn"
                onClick={() => setReloadCounter((c) => c + 1)}
              >
                {t("common.retry")}
              </Button>
            </div>
          </div>
        ) : subscription ? (
          <form onSubmit={handleSubmit} className="space-y-4">
            {activeError ? (
              <div
                role="alert"
                data-testid="subscription-split-error"
                className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
              >
                {activeError}
              </div>
            ) : null}

            {/* Split mode segmented buttons */}
            <div className="space-y-1.5">
              <span className="block text-xs font-medium">
                {t("subscriptions.split.modeLabel")}
              </span>
              <div
                className="grid grid-cols-3 gap-2"
                role="group"
                aria-label={t("subscriptions.split.modeLabel")}
              >
                {SUBSCRIPTION_SPLIT_MODES.map((mode) => (
                  <Button
                    key={mode}
                    type="button"
                    size="sm"
                    variant={splitMode === mode ? "primary" : "secondary"}
                    data-testid={`split-mode-${mode}`}
                    disabled={!canWrite}
                    onClick={() => setSplitMode(mode)}
                  >
                    {t(`subscriptions.split.modes.${mode}`)}
                  </Button>
                ))}
              </div>
            </div>

            {/* Owner participation toggle + optional owner weight */}
            <div className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <span className="text-xs font-semibold text-[var(--tr-fg)]">
                    {t("subscriptions.split.ownerIncludedLabel")}
                  </span>
                  <p className="tr-muted text-[11px]">
                    {t("subscriptions.split.ownerIncludedHint")}
                  </p>
                </div>
                <Switch
                  checked={ownerIncluded}
                  disabled={!canWrite}
                  onCheckedChange={setOwnerIncluded}
                  aria-label={t("subscriptions.split.ownerIncludedLabel")}
                  data-testid="split-owner-included-switch"
                />
              </div>

              {ownerIncluded && splitMode === "shares" ? (
                <div className="space-y-1">
                  <label
                    htmlFor="split-owner-weight"
                    className="block text-xs font-medium"
                  >
                    {t("subscriptions.split.ownerWeightLabel")}
                  </label>
                  <input
                    id="split-owner-weight"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWrite}
                    value={ownerShareWeightText}
                    onChange={(e) => setOwnerShareWeightText(e.target.value)}
                    data-testid="split-owner-weight-input"
                    className={INPUT_CLASS}
                  />
                </div>
              ) : null}
            </div>

            {/* Participants rows */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--tr-fg)]">
                  {t("subscriptions.split.participantsLabel")}
                </span>
                {canWrite ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleAddRow}
                    data-testid="split-add-participant-btn"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("subscriptions.split.addParticipant")}</span>
                  </Button>
                ) : null}
              </div>

              <datalist id="sub-split-local-parties">
                {sameScopeParties.map((party) => (
                  <option key={party.id} value={party.alias} />
                ))}
              </datalist>

              <div className="space-y-2">
                {participants.map((row, idx) => {
                  const computedShare = evaluation.shareByRowKey[row.key];
                  return (
                    <div
                      key={row.key}
                      className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 sm:grid-cols-12 sm:items-center"
                    >
                      <div
                        className={
                          splitMode === "equal"
                            ? "sm:col-span-7"
                            : "sm:col-span-5"
                        }
                      >
                        <input
                          type="text"
                          list="sub-split-local-parties"
                          maxLength={120}
                          autoComplete="off"
                          disabled={!canWrite}
                          value={row.partyAlias}
                          aria-label={t(
                            "subscriptions.split.participantPlaceholder",
                          )}
                          placeholder={t(
                            "subscriptions.split.participantPlaceholder",
                          )}
                          data-testid={`split-participant-alias-${idx}`}
                          onChange={(e) =>
                            handleAliasChange(row.key, e.target.value)
                          }
                          className={INPUT_CLASS}
                        />
                      </div>

                      {splitMode === "exact" ? (
                        <div className="sm:col-span-3">
                          <input
                            type="text"
                            inputMode="decimal"
                            disabled={!canWrite}
                            value={row.exactText}
                            aria-label={t(
                              "subscriptions.split.participantExactPlaceholder",
                              { currency: subscription.currency },
                            )}
                            placeholder={t(
                              "subscriptions.split.participantExactPlaceholder",
                              { currency: subscription.currency },
                            )}
                            data-testid={`split-participant-exact-${idx}`}
                            onChange={(e) =>
                              setParticipants((prev) =>
                                prev.map((item) =>
                                  item.key === row.key
                                    ? { ...item, exactText: e.target.value }
                                    : item,
                                ),
                              )
                            }
                            className={`${INPUT_CLASS} font-mono tabular-nums`}
                          />
                        </div>
                      ) : null}

                      {splitMode === "shares" ? (
                        <div className="sm:col-span-3">
                          <input
                            type="text"
                            inputMode="numeric"
                            disabled={!canWrite}
                            value={row.shareWeightText}
                            aria-label={t(
                              "subscriptions.split.participantWeightPlaceholder",
                            )}
                            placeholder={t(
                              "subscriptions.split.participantWeightPlaceholder",
                            )}
                            data-testid={`split-participant-weight-${idx}`}
                            onChange={(e) =>
                              setParticipants((prev) =>
                                prev.map((item) =>
                                  item.key === row.key
                                    ? {
                                        ...item,
                                        shareWeightText: e.target.value,
                                      }
                                    : item,
                                ),
                              )
                            }
                            className={`${INPUT_CLASS} font-mono tabular-nums`}
                          />
                        </div>
                      ) : null}

                      <div className="flex items-center justify-between gap-2 sm:col-span-4 sm:justify-end">
                        {computedShare !== undefined ? (
                          <Badge
                            variant="outline"
                            className="font-mono tabular-nums"
                          >
                            <MoneyAmount>
                              {fmt(computedShare, subscription.currency)}
                            </MoneyAmount>
                          </Badge>
                        ) : null}
                        {canWrite ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={participants.length <= 1}
                            onClick={() => handleRemoveRow(row.key)}
                            aria-label={t(
                              "subscriptions.split.removeParticipant",
                            )}
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Due offset & auto-accrue settings */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="split-due-offset"
                  className="block text-xs font-medium"
                >
                  {t("subscriptions.split.dueOffsetLabel")}
                </label>
                <input
                  id="split-due-offset"
                  type="number"
                  min={0}
                  max={MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS}
                  disabled={!canWrite}
                  value={dueOffsetDaysText}
                  onChange={(e) => setDueOffsetDaysText(e.target.value)}
                  data-testid="split-due-offset-input"
                  className={`${INPUT_CLASS} tabular-nums`}
                />
                <p className="tr-muted text-[11px]">
                  {t("subscriptions.split.dueOffsetHint")}
                </p>
              </div>

              <div className="flex flex-col justify-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium">
                    {t("subscriptions.split.autoAccrueLabel")}
                  </span>
                  <Switch
                    checked={autoAccrue}
                    disabled={!canWrite}
                    onCheckedChange={setAutoAccrue}
                    aria-label={t("subscriptions.split.autoAccrueLabel")}
                    data-testid="split-auto-accrue-switch"
                  />
                </div>
                {loadedSplit ? (
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--tr-border)] pt-2">
                    <span className="text-xs font-medium">
                      {t("subscriptions.split.enabledLabel")}
                    </span>
                    <Switch
                      checked={enabled}
                      disabled={!canWrite}
                      onCheckedChange={setEnabled}
                      aria-label={t("subscriptions.split.enabledLabel")}
                      data-testid="split-enabled-switch"
                    />
                  </div>
                ) : null}
              </div>
            </div>

            {/* Live exact-BigInt preview */}
            {evaluation.computed ? (
              <div
                data-testid="subscription-split-preview"
                className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
              >
                <div className="font-semibold text-[var(--tr-fg)]">
                  {t("subscriptions.split.previewTitle")}
                </div>
                <div className="grid grid-cols-2 gap-2 tabular-nums">
                  <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2">
                    <span className="tr-muted block text-[11px]">
                      {t("subscriptions.split.previewOwnLabel")}
                    </span>
                    <MoneyAmount className="font-semibold text-sm">
                      {fmt(evaluation.computed.ownMinor, subscription.currency)}
                    </MoneyAmount>
                  </div>
                  <div className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2">
                    <span className="tr-muted block text-[11px]">
                      {t("subscriptions.split.previewReceivableLabel")}
                    </span>
                    <MoneyAmount className="font-semibold text-sm text-[var(--tr-positive)]">
                      {fmt(
                        evaluation.computed.receivableMinor,
                        subscription.currency,
                      )}
                    </MoneyAmount>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Recent accruals history */}
            {loadedSplit && loadedSplit.recentAccruals.length > 0 ? (
              <div className="space-y-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--tr-fg)]">
                  <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("subscriptions.split.recentAccrualsTitle")}</span>
                </div>
                <ul className="space-y-1">
                  {loadedSplit.recentAccruals.slice(0, 4).map((acc) => (
                    <li
                      key={acc.id}
                      className="tr-muted flex flex-wrap items-center justify-between gap-2 tabular-nums"
                    >
                      <span>
                        {t("subscriptions.split.accrualRow", {
                          period: acc.periodKey,
                          dueOn: acc.dueOn,
                          count: acc.items.length,
                        })}
                      </span>
                      <MoneyAmount className="font-medium text-[var(--tr-fg)]">
                        {fmt(BigInt(acc.totalMinor), acc.currency)}
                      </MoneyAmount>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Privacy note */}
            <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-[11px] text-[var(--tr-fg-muted)]">
              <ShieldCheck
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-positive)]"
                aria-hidden="true"
              />
              <span>{t("subscriptions.split.privacyNote")}</span>
            </div>

            {loadedSplit && canWrite && confirmDelete ? (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3 text-xs text-[var(--tr-warn-fg)]"
              >
                <p>{t("subscriptions.split.deleteConfirmNote")}</p>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    data-testid="subscription-split-delete-confirm"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    {deleting
                      ? t("common.saving")
                      : t("subscriptions.split.deleteConfirmButton")}
                  </Button>
                </div>
              </div>
            ) : null}

            <DialogFooter>
              {loadedSplit && canWrite && !confirmDelete ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  data-testid="subscription-split-delete-btn"
                  disabled={saving || deleting}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  <span>{t("subscriptions.split.deleteButton")}</span>
                </Button>
              ) : null}
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  disabled={saving || deleting}
                >
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              {canWrite ? (
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  data-testid="subscription-split-save-btn"
                  disabled={!evaluation.canSubmit || saving || deleting}
                >
                  {saving ? t("common.saving") : t("common.save")}
                </Button>
              ) : null}
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
