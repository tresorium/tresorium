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
  type UiLocaleId,
} from "@tresorium/ui";
import {
  Check,
  Copy,
  Mail,
  MessageCircle,
  MessageSquare,
  Phone,
  ShieldCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { updateBlikPhonePreference } from "../lib/api.js";
import {
  buildReminderComposerState,
  parseBlikPhoneInput,
  recomputeReminderLinks,
  resolveReminderBadgeState,
  shouldInitializeReminderComposer,
} from "../lib/subscriptionSplitsModel.js";

export interface ReminderComposerTarget {
  readonly claimId: string;
  readonly partyAlias: string;
  readonly openMinor: string;
  readonly currency: string;
  readonly dueOn: string | null;
  readonly overdueDays: number;
  readonly label: string | null;
  readonly initialSubject?: string;
  readonly initialBody?: string;
}

export interface ReminderComposerModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ReminderComposerTarget | null;
  readonly initialBlikPhone: string | null;
  readonly today: string;
  readonly locale: UiLocaleId;
  readonly onBlikPhoneSaved?: (savedBlikPhone: string | null) => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const TEXTAREA_CLASS =
  "min-h-[120px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const LINK_BTN_CLASS =
  "inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs font-semibold text-[var(--tr-fg)] transition hover:border-[var(--tr-border-strong)] hover:bg-[var(--tr-surface-2)]";

export function ReminderComposerModal({
  open,
  onOpenChange,
  target,
  initialBlikPhone,
  today,
  locale,
  onBlikPhoneSaved,
}: ReminderComposerModalProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [blikInput, setBlikInput] = React.useState(initialBlikPhone ?? "");
  const [subject, setSubject] = React.useState("");
  const [body, setBody] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const [savingBlik, setSavingBlik] = React.useState(false);
  const [blikNotice, setBlikNotice] = React.useState<string | null>(null);
  const [blikError, setBlikError] = React.useState<string | null>(null);

  const initialBlikPhoneRef = React.useRef<string | null>(initialBlikPhone);
  initialBlikPhoneRef.current = initialBlikPhone;
  const targetRef = React.useRef<ReminderComposerTarget | null>(target);
  targetRef.current = target;
  const initializedClaimIdRef = React.useRef<string | null>(null);
  const copyTimerRef = React.useRef<number | null>(null);

  const regenerateMessage = React.useCallback(
    (
      nextTarget: ReminderComposerTarget,
      blikPhone: string | null,
      preferServerText: boolean,
    ) => {
      if (
        preferServerText &&
        nextTarget.initialSubject &&
        nextTarget.initialBody
      ) {
        setSubject(nextTarget.initialSubject);
        setBody(nextTarget.initialBody);
        return;
      }
      try {
        const state = buildReminderComposerState({
          partyAlias: nextTarget.partyAlias,
          openMinor: BigInt(nextTarget.openMinor),
          currency: nextTarget.currency,
          dueOn: nextTarget.dueOn,
          today,
          label: nextTarget.label,
          blikPhone,
          locale,
        });
        setSubject(state.subject);
        setBody(state.body);
      } catch {
        setSubject("");
        setBody("");
      }
    },
    [locale, today],
  );

  const targetClaimId = target?.claimId ?? null;

  React.useEffect(() => {
    if (!open || !targetClaimId) {
      initializedClaimIdRef.current = null;
      return;
    }
    if (
      !shouldInitializeReminderComposer({
        open,
        targetClaimId,
        initializedClaimId: initializedClaimIdRef.current,
      })
    ) {
      return;
    }
    const currentTarget = targetRef.current;
    if (!currentTarget) return;
    initializedClaimIdRef.current = targetClaimId;
    setBlikInput(initialBlikPhoneRef.current ?? "");
    setCopied(false);
    setBlikNotice(null);
    setBlikError(null);
    regenerateMessage(currentTarget, initialBlikPhoneRef.current, true);
  }, [open, targetClaimId, regenerateMessage]);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const parsedBlik = React.useMemo(
    () => parseBlikPhoneInput(blikInput),
    [blikInput],
  );

  const liveLinksResult = React.useMemo(() => {
    try {
      return {
        links: recomputeReminderLinks(subject, body),
        error: false,
      };
    } catch {
      return {
        links: null,
        error: true,
      };
    }
  }, [subject, body]);

  const handleSaveBlikPhone = async () => {
    setBlikNotice(null);
    setBlikError(null);
    if (parsedBlik.errorCode === "CARD_SECRET_FORBIDDEN") {
      setBlikError(t("personalLoans.reminders.blikCardSecretError"));
      return;
    }
    if (parsedBlik.errorCode === "INVALID_BLIK_PHONE") {
      setBlikError(t("personalLoans.reminders.blikInvalidError"));
      return;
    }

    setSavingBlik(true);
    try {
      const saved = await updateBlikPhonePreference(parsedBlik.normalized);
      const savedPhone = saved.blikPhone ?? parsedBlik.normalized;
      setBlikInput(savedPhone ?? "");
      setBlikNotice(
        savedPhone
          ? t("personalLoans.reminders.blikSavedNotice")
          : t("personalLoans.reminders.blikClearedNotice"),
      );
      if (target) {
        regenerateMessage(target, savedPhone, false);
      }
      onBlikPhoneSaved?.(savedPhone);
    } catch {
      setBlikError(t("personalLoans.reminders.blikSaveError"));
    } finally {
      setSavingBlik(false);
    }
  };

  const handleCopy = async () => {
    if (!body || liveLinksResult.error) return;
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(body);
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 2000);
      }
    } catch {
      // Clipboard API may be restricted in non-HTTPS contexts
    }
  };

  const badgeState = target
    ? resolveReminderBadgeState({
        dueOn: target.dueOn,
        today,
        overdueDays: target.overdueDays,
      })
    : { kind: "none" as const };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t("common.close")}
        data-testid="reminder-composer-modal"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{t("personalLoans.reminders.modalTitle")}</DialogTitle>
            {badgeState.kind === "overdue" ? (
              <Badge variant="danger">
                {t("personalLoans.reminders.overdueBadge", {
                  days: badgeState.overdueDays,
                })}
              </Badge>
            ) : badgeState.kind === "upcoming" ? (
              <Badge variant="accent">
                {t("personalLoans.reminders.upcomingBadge")}
              </Badge>
            ) : null}
          </div>
          <DialogDescription>
            {target
              ? t("personalLoans.reminders.modalDescription", {
                  party: target.partyAlias,
                })
              : ""}
          </DialogDescription>
        </DialogHeader>

        {target ? (
          <div className="space-y-4">
            {/* Summary pill */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs">
              <div className="space-y-0.5">
                <div className="font-semibold text-[var(--tr-fg)]">
                  {target.partyAlias}
                  {target.label ? ` · ${target.label}` : ""}
                </div>
                {target.dueOn ? (
                  <div className="tr-muted tabular-nums">
                    {t("personalLoans.claims.dueLabel", { day: target.dueOn })}
                  </div>
                ) : null}
              </div>
              <MoneyAmount className="text-base font-bold tabular-nums text-[var(--tr-fg)]">
                {formatMoney(
                  { minor: BigInt(target.openMinor), currency: target.currency },
                  fmtLocale,
                )}
              </MoneyAmount>
            </div>

            {/* Optional inline BLIK phone setting */}
            <div className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3">
              <label
                htmlFor="reminder-blik-phone"
                className="flex items-center gap-1.5 text-xs font-semibold text-[var(--tr-fg)]"
              >
                <Phone className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("personalLoans.reminders.blikLabel")}</span>
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="reminder-blik-phone"
                  type="tel"
                  inputMode="tel"
                  maxLength={32}
                  autoComplete="tel"
                  value={blikInput}
                  onChange={(e) => {
                    setBlikInput(e.target.value);
                    setBlikNotice(null);
                    setBlikError(null);
                  }}
                  placeholder={t("personalLoans.reminders.blikPlaceholder")}
                  data-testid="reminder-blik-input"
                  className={INPUT_CLASS}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={savingBlik}
                  data-testid="reminder-blik-save-btn"
                  onClick={() => void handleSaveBlikPhone()}
                  className="shrink-0"
                >
                  {savingBlik
                    ? t("common.saving")
                    : t("personalLoans.reminders.saveBlikButton")}
                </Button>
              </div>
              <p className="tr-muted text-[11px]">
                {t("personalLoans.reminders.blikPrivateHint")}
              </p>
              {blikError ? (
                <p
                  role="alert"
                  className="text-xs font-medium text-[var(--tr-danger)]"
                >
                  {blikError}
                </p>
              ) : null}
              {blikNotice ? (
                <p
                  role="status"
                  className="text-xs font-medium text-[var(--tr-positive)]"
                >
                  {blikNotice}
                </p>
              ) : null}
            </div>

            {/* Editable subject & message */}
            <div className="space-y-3">
              <div className="space-y-1">
                <label
                  htmlFor="reminder-subject"
                  className="block text-xs font-medium text-[var(--tr-fg)]"
                >
                  {t("personalLoans.reminders.subjectLabel")}
                </label>
                <input
                  id="reminder-subject"
                  type="text"
                  maxLength={300}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  data-testid="reminder-subject-input"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="reminder-body"
                  className="block text-xs font-medium text-[var(--tr-fg)]"
                >
                  {t("personalLoans.reminders.messageLabel")}
                </label>
                <textarea
                  id="reminder-body"
                  maxLength={2000}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  data-testid="reminder-body-textarea"
                  className={TEXTAREA_CLASS}
                />
              </div>

              {liveLinksResult.error ? (
                <p
                  role="alert"
                  className="text-xs font-medium text-[var(--tr-danger)]"
                >
                  {t("personalLoans.reminders.blikCardSecretError")}
                </p>
              ) : null}
            </div>

            {/* 4 crisp manual share channels */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="reminder-copy-btn"
                disabled={!body || liveLinksResult.error}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {copied
                    ? t("personalLoans.reminders.copiedAction")
                    : t("personalLoans.reminders.copyAction")}
                </span>
              </Button>

              {liveLinksResult.links ? (
                <>
                  <a
                    href={liveLinksResult.links.whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="reminder-whatsapp-link"
                    className={LINK_BTN_CLASS}
                  >
                    <MessageCircle
                      className="h-3.5 w-3.5"
                      aria-hidden="true"
                    />
                    <span>{t("personalLoans.reminders.whatsappAction")}</span>
                  </a>
                  <a
                    href={liveLinksResult.links.smsUrl}
                    data-testid="reminder-sms-link"
                    className={LINK_BTN_CLASS}
                  >
                    <MessageSquare
                      className="h-3.5 w-3.5"
                      aria-hidden="true"
                    />
                    <span>{t("personalLoans.reminders.smsAction")}</span>
                  </a>
                  <a
                    href={liveLinksResult.links.mailtoUrl}
                    data-testid="reminder-mailto-link"
                    className={LINK_BTN_CLASS}
                  >
                    <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("personalLoans.reminders.emailAction")}</span>
                  </a>
                </>
              ) : null}
            </div>

            {/* Privacy note */}
            <div className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2 text-[11px] text-[var(--tr-fg-muted)]">
              <ShieldCheck
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-positive)]"
                aria-hidden="true"
              />
              <span>{t("personalLoans.reminders.privacyNote")}</span>
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" size="md">
                  {t("common.close")}
                </Button>
              </DialogClose>
            </DialogFooter>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
