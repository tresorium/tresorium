import { Badge, Button, type UiLocaleId } from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Info,
  KeyRound,
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  CONNECTION_PROVIDER_GUIDES,
  type ConnectionGuideProviderId,
  type GuideTestState,
  resolveGuidePose,
} from "../../features/connectionsModel.js";
import type { TresoFocusId } from "../context/focusRegistry.js";
import {
  INTERACTIVE_GUIDES,
  type InteractiveGuideCopyBoxMeta,
  type InteractiveGuideId,
} from "./guideRegistry.js";
import {
  isLoopbackCallbackUrl,
  isSafeStaticCopyBox,
  isTrustedGuideExternalUrl,
} from "./guideSafety.js";
import {
  type InteractiveGuideLocaleCatalog,
  loadInteractiveGuide,
  type LocalizedInteractiveGuide,
} from "./loadGuideCatalog.js";

export interface InteractiveGuideProps {
  readonly guideId: InteractiveGuideId;
  readonly locale: UiLocaleId;
  readonly initialStepId?: string | null;
  readonly activeSignals?: ReadonlySet<string>;
  readonly callbackUrl?: string | null;
  readonly testState?: GuideTestState;
  readonly preloadedGuide?: LocalizedInteractiveGuide | null;
  readonly preloadedCatalog?: InteractiveGuideLocaleCatalog | null;
  readonly onCloseGuide?: () => void;
  readonly onFocusTarget?: (targetId: TresoFocusId) => void;
  readonly onFocusProviderForm?: (provider: ConnectionGuideProviderId) => void;
  readonly onNavigate?: (path: string) => void;
  /** Optional override testId so ConnectionGuide preserves legacy `treso-connection-guide`. */
  readonly rootTestId?: string;
  readonly backButtonTestId?: string;
}

/**
 * Generalized, deterministic Mode A (without AI) interactive procedure engine (`G01`–`G16`).
 *
 * Design & security invariants:
 * - Zero AI requests, zero web storage, zero inline `style={{` attributes.
 * - Copy-boxes are validated by `isSafeStaticCopyBox` and NEVER carry secrets/tokens/keys.
 * - Copy failure displays a clear manual-copy fallback hint instead of failing silently (P2-08).
 * - Primary jump-to-form CTA lives in a pinned bottom footer bar with >=44px mobile target (P1-04/P2-08).
 */
export function InteractiveGuide({
  guideId,
  locale,
  initialStepId = null,
  activeSignals,
  callbackUrl = null,
  testState = "idle",
  preloadedGuide = null,
  preloadedCatalog = null,
  onCloseGuide,
  onFocusTarget,
  onFocusProviderForm,
  onNavigate,
  rootTestId,
  backButtonTestId = "treso-guide-back-btn",
}: InteractiveGuideProps): React.JSX.Element {
  const { t } = useTranslation();
  const spec = INTERACTIVE_GUIDES[guideId];
  const connectionSpec = spec.connectionProvider
    ? CONNECTION_PROVIDER_GUIDES[spec.connectionProvider]
    : null;
  const pose = spec.connectionProvider
    ? resolveGuidePose(testState)
    : "pointing";

  const initialLocalized =
    preloadedGuide ??
    (preloadedCatalog && preloadedCatalog.locale === locale
      ? (preloadedCatalog.guides[guideId] ?? null)
      : null);

  const [localized, setLocalized] =
    React.useState<LocalizedInteractiveGuide | null>(initialLocalized);
  const [selectedVariantId, setSelectedVariantId] = React.useState<string>(
    () => spec.variantIds?.[0] ?? "",
  );
  const [copiedBoxId, setCopiedBoxId] = React.useState<string | null>(null);
  const [copyErrorBoxId, setCopyErrorBoxId] = React.useState<string | null>(
    null,
  );
  const copyTimerRef = React.useRef<number | null>(null);
  const guideLoadSeqRef = React.useRef<number>(0);

  React.useEffect(() => {
    setSelectedVariantId(spec.variantIds?.[0] ?? "");
    setCopiedBoxId(null);
    setCopyErrorBoxId(null);
  }, [guideId, spec.variantIds]);

  // Lazy per-guide chunk loading with monotonic sequence race protection on locale/guide changes
  React.useEffect(() => {
    const seq = ++guideLoadSeqRef.current;
    if (preloadedGuide) {
      setLocalized(preloadedGuide);
      return;
    }
    if (preloadedCatalog && preloadedCatalog.locale === locale) {
      setLocalized(preloadedCatalog.guides[guideId] ?? null);
      return;
    }
    let active = true;
    void loadInteractiveGuide(locale, guideId)
      .then((loaded) => {
        if (!active || guideLoadSeqRef.current !== seq) return;
        setLocalized(loaded);
      })
      .catch(() => {
        if (!active || guideLoadSeqRef.current !== seq) return;
        setLocalized(null);
      });
    return () => {
      active = false;
    };
  }, [locale, guideId, preloadedGuide, preloadedCatalog]);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyText = React.useCallback(
    async (boxId: string, content: string) => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (
        !content ||
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== "function"
      ) {
        setCopiedBoxId(null);
        setCopyErrorBoxId(boxId);
        return;
      }
      try {
        await navigator.clipboard.writeText(content);
        setCopyErrorBoxId(null);
        setCopiedBoxId(boxId);
        if (typeof window !== "undefined") {
          copyTimerRef.current = window.setTimeout(() => {
            setCopiedBoxId(null);
            copyTimerRef.current = null;
          }, 2200);
        }
      } catch {
        setCopiedBoxId(null);
        setCopyErrorBoxId(boxId);
      }
    },
    [],
  );

  const handlePrimaryJump = () => {
    if (spec.connectionProvider) {
      if (
        spec.connectionProvider === "ai_byok" &&
        connectionSpec?.internalRoutePath &&
        onNavigate
      ) {
        onNavigate(connectionSpec.internalRoutePath);
        return;
      }
      if (onFocusProviderForm) {
        onFocusProviderForm(spec.connectionProvider);
        return;
      }
    }
    onFocusTarget?.(spec.primaryFocusTarget);
  };

  // Resolve title, summary, steps, caveat — connection guides cleanly support instant
  // i18next keys while lazy guide locale JSON loads, guaranteeing zero raw-key flash!
  const titleText =
    localized?.title ??
    (connectionSpec ? t(connectionSpec.nameKey) : spec.code);
  const badgeText =
    localized?.badge ??
    (connectionSpec
      ? t(connectionSpec.planLabelKey)
      : t("tresoGuide.interactiveBadge"));
  const summaryText =
    localized?.summary ??
    (connectionSpec ? t(connectionSpec.shortDescriptionKey) : "");
  const caveatText =
    localized?.caveat ?? (connectionSpec ? t(connectionSpec.caveatKey) : "");
  const primaryCtaText =
    localized?.primaryCtaLabel ??
    (spec.connectionProvider === "ai_byok"
      ? t("connections.guide.openAiSettingsButton")
      : t("connections.guide.focusFormButton"));

  const resolvedSteps = React.useMemo(() => {
    if (localized?.steps && localized.steps.length > 0) {
      return localized.steps;
    }
    if (connectionSpec) {
      return connectionSpec.steps.map((s) => ({
        id: s.id,
        title: t(s.titleKey),
        body: t(s.bodyKey),
      }));
    }
    return [];
  }, [localized, connectionSpec, t]);

  const localizedCopyBoxesById = React.useMemo(() => {
    const map = new Map<
      string,
      { readonly label: string; readonly hint?: string; readonly content?: string }
    >();
    for (const box of localized?.copyBoxes ?? []) {
      map.set(box.id, box);
    }
    return map;
  }, [localized]);

  const localizedWarningsById = React.useMemo(() => {
    const map = new Map<
      string,
      { readonly title: string; readonly body: string }
    >();
    for (const w of localized?.conditionalWarnings ?? []) {
      map.set(w.id, w);
    }
    return map;
  }, [localized]);

  const localizedLinkLabelById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const l of localized?.externalLinks ?? []) {
      map.set(l.id, l.label);
    }
    return map;
  }, [localized]);

  const renderCopyBox = (boxMeta: InteractiveGuideCopyBoxMeta) => {
    if (boxMeta.kind === "verified_callback_url") {
      if (!callbackUrl) return null;
      const isLoopback = isLoopbackCallbackUrl(callbackUrl);
      const isCopied = copiedBoxId === boxMeta.id;
      const hasCopyErr = copyErrorBoxId === boxMeta.id;
      return (
        <section
          key={boxMeta.id}
          data-testid="treso-guide-callback-box"
          className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
        >
          <p className="text-xs font-semibold text-[var(--tr-fg)]">
            {t("connections.guide.copyCallbackHeading")}
          </p>
          <p className="select-all break-all rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 font-mono text-[11px] text-[var(--tr-fg)]">
            {callbackUrl}
          </p>
          {isLoopback ? (
            <p
              data-testid="treso-guide-callback-loopback-note"
              className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] px-2.5 py-1.5 text-[11px] text-[var(--tr-warn-fg)]"
            >
              {t("tresoGuide.loopbackCallbackWarning")}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="tr-muted text-[11px] leading-snug">
              {t("connections.guide.copyCallbackHint")}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleCopyText(boxMeta.id, callbackUrl)}
              data-testid="treso-guide-copy-callback-btn"
              className="min-h-[44px] md:min-h-[34px]"
            >
              {isCopied ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {isCopied
                  ? t("connections.actions.copied")
                  : t("connections.actions.copyCallbackUrl")}
              </span>
            </Button>
          </div>
          {hasCopyErr ? (
            <p
              role="alert"
              data-testid="treso-guide-copy-error"
              className="text-[11px] font-medium text-[var(--tr-warn-fg)]"
            >
              {t("tresoGuide.copyFailedManualHint")}
            </p>
          ) : null}
        </section>
      );
    }

    const localizedBox = localizedCopyBoxesById.get(boxMeta.id);
    const content = boxMeta.literalContent ?? localizedBox?.content ?? "";
    if (!content || !isSafeStaticCopyBox(content)) {
      return null;
    }
    const isCopied = copiedBoxId === boxMeta.id;
    const hasCopyErr = copyErrorBoxId === boxMeta.id;

    return (
      <div
        key={boxMeta.id}
        data-testid={`treso-guide-copybox-${boxMeta.id}`}
        className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] font-semibold text-[var(--tr-fg)]">
            {localizedBox?.label ?? t("tresoGuide.copyTemplateLabel")}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleCopyText(boxMeta.id, content)}
            data-testid={`treso-guide-copy-btn-${boxMeta.id}`}
            className="min-h-[44px] shrink-0 px-2.5 md:min-h-[32px]"
          >
            {isCopied ? (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {isCopied
                ? t("connections.actions.copied")
                : t("tresoGuide.copyButton")}
            </span>
          </Button>
        </div>
        <pre className="select-all overflow-x-auto whitespace-pre-wrap break-words rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--tr-fg)]">
          {content}
        </pre>
        {localizedBox?.hint ? (
          <p className="tr-muted text-[11px] leading-snug">
            {localizedBox.hint}
          </p>
        ) : null}
        {hasCopyErr ? (
          <p
            role="alert"
            data-testid={`treso-guide-copy-error-${boxMeta.id}`}
            className="text-[11px] font-medium text-[var(--tr-warn-fg)]"
          >
            {t("tresoGuide.copyFailedManualHint")}
          </p>
        ) : null}
      </div>
    );
  };

  const topCopyBoxes = spec.copyBoxes.filter((b) => !b.stepId);
  const stepCopyBoxMap = React.useMemo(() => {
    const map = new Map<string, InteractiveGuideCopyBoxMeta[]>();
    for (const box of spec.copyBoxes) {
      if (!box.stepId) continue;
      const list = map.get(box.stepId) ?? [];
      list.push(box);
      map.set(box.stepId, list);
    }
    return map;
  }, [spec.copyBoxes]);

  const warningItems = React.useMemo(() => {
    return (spec.conditionalWarnings ?? [])
      .map((meta) => {
        const text = localizedWarningsById.get(meta.id);
        if (!text) return null;
        const matchedSignal = Boolean(
          meta.activeOnSignals?.some((sig) => activeSignals?.has(sig)),
        );
        const highlighted = meta.alwaysHighlighted === true || matchedSignal;
        return {
          ...meta,
          title: text.title,
          body: text.body,
          highlighted,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [spec.conditionalWarnings, localizedWarningsById, activeSignals]);

  const highlightedWarnings = warningItems.filter((w) => w.highlighted);
  const referenceWarnings = warningItems.filter((w) => !w.highlighted);

  const validExternalLinks = (spec.externalLinks ?? []).filter((link) =>
    isTrustedGuideExternalUrl(link.url),
  );

  const variants = localized?.variants ?? [];
  const activeVariant =
    variants.find((v) => v.id === selectedVariantId) ?? variants[0] ?? null;

  return (
    <div
      data-testid={rootTestId ?? "treso-interactive-guide"}
      data-guide-id={guideId}
      data-guide-code={spec.code}
      data-guide-provider={spec.connectionProvider ?? undefined}
      data-guide-pose={pose}
      data-guide-test-state={spec.connectionProvider ? testState : undefined}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--tr-surface)]"
    >
      {/* Explicit Back Bar + Time Estimate */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onCloseGuide?.()}
          data-testid={backButtonTestId}
          className="min-h-[44px] px-2.5 md:min-h-[34px]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>{t("connections.guide.backToTreso")}</span>
        </Button>
        <Badge
          variant="default"
          className="inline-flex shrink-0 items-center gap-1 text-[11px]"
        >
          <Clock className="h-3 w-3" aria-hidden="true" />
          <span>
            {t("connections.guide.estimatedTime", {
              minutes: spec.estimatedMinutes,
            })}
          </span>
        </Badge>
      </div>

      {/* Scrollable Guide Content (opaque surface — no dashboard bleed-through) */}
      <div className="flex-1 space-y-4 overflow-y-auto bg-[var(--tr-surface)] px-4 py-4">
        {/* Summary Card */}
        <section className="space-y-2 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 shadow-[var(--tr-elev-1)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="tr-heading text-sm font-bold text-[var(--tr-fg)]">
              {titleText}
            </h3>
            <Badge variant="outline" className="text-[11px]">
              {badgeText}
            </Badge>
          </div>
          {summaryText ? (
            <p className="tr-muted text-xs leading-relaxed">{summaryText}</p>
          ) : null}
          {validExternalLinks.length > 0 ? (
            <div className="space-y-1.5 pt-1">
              {validExternalLinks.map((link) => {
                const label =
                  localizedLinkLabelById.get(link.id) ??
                  (connectionSpec ? t(connectionSpec.signupLabelKey) : link.url);
                return (
                  <a
                    key={link.id}
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid={
                      spec.connectionProvider && link.id === "signup"
                        ? `treso-guide-signup-link-${spec.connectionProvider}`
                        : `treso-guide-external-${link.id}`
                    }
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-accent-soft)] px-3 py-2 text-xs font-semibold text-[var(--tr-accent-soft-fg)] transition hover:bg-[var(--tr-accent)] hover:text-[var(--tr-accent-fg)] md:min-h-[36px]"
                  >
                    <span>{label}</span>
                    <ExternalLink
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                    />
                  </a>
                );
              })}
            </div>
          ) : null}
        </section>

        {/* Live Connection Test Banner (G12–G16 only) */}
        {spec.connectionProvider && testState !== "idle" ? (
          <div
            role={testState === "error" ? "alert" : "status"}
            data-testid="treso-guide-test-banner"
            className={
              testState === "ok"
                ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-3 py-2.5 text-xs text-[var(--tr-success-fg)]"
                : testState === "error"
                  ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3 py-2.5 text-xs text-[var(--tr-warn-fg)]"
                  : "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs text-[var(--tr-fg)]"
            }
          >
            {testState === "testing" ? (
              <Loader2
                className="mt-0.5 h-4 w-4 shrink-0 animate-spin"
                aria-hidden="true"
              />
            ) : testState === "ok" ? (
              <CheckCircle2
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
            ) : (
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
            )}
            <span>
              {testState === "testing"
                ? t("connections.guide.statusTesting")
                : testState === "ok"
                  ? t("connections.guide.statusOk")
                  : t("connections.guide.statusError")}
            </span>
          </div>
        ) : null}

        {/* Highlighted Conditional Warnings (e.g. PIT-38 draftOnly / rules_mismatch, OKI status, Emergency no-secrets) */}
        {highlightedWarnings.length > 0 ? (
          <div className="space-y-2" data-testid="treso-guide-warnings">
            {highlightedWarnings.map((w) => (
              <div
                key={w.id}
                role={w.tone === "danger" ? "alert" : "status"}
                data-testid={`treso-guide-warning-${w.id}`}
                className={
                  w.tone === "danger"
                    ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/50 bg-[var(--tr-danger-soft)]/70 px-3 py-2.5 text-xs text-[var(--tr-danger)]"
                    : w.tone === "warn"
                      ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)]/50 bg-[var(--tr-warn-soft)] px-3 py-2.5 text-xs text-[var(--tr-warn-fg)]"
                      : w.tone === "success"
                        ? "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)]/50 bg-[var(--tr-success-soft)] px-3 py-2.5 text-xs text-[var(--tr-success-fg)]"
                        : "flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3 py-2.5 text-xs text-[var(--tr-fg)]"
                }
              >
                {w.tone === "danger" ? (
                  <ShieldAlert
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                ) : w.tone === "warn" ? (
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                ) : w.tone === "success" ? (
                  <CheckCircle2
                    className="mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Info
                    className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0 space-y-0.5">
                  <p className="font-semibold">{w.title}</p>
                  <p className="leading-relaxed opacity-90">{w.body}</p>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Top-level Copy Boxes (e.g. Enable Banking callback URL above steps, or checklists) */}
        {topCopyBoxes
          .filter((b) => b.kind === "verified_callback_url")
          .map((box) => renderCopyBox(box))}

        {/* Numbered 3–5 Deterministic Steps */}
        <section
          className="space-y-2.5"
          aria-label={t("tresoGuide.stepsHeadingCount", {
            count: resolvedSteps.length,
          })}
        >
          <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
            {t("tresoGuide.stepsHeadingCount", {
              count: resolvedSteps.length,
            })}
          </p>
          <ol className="space-y-2.5">
            {resolvedSteps.map((step, idx) => {
              const isHighlighted =
                initialStepId !== null && initialStepId === step.id;
              const stepBoxes = stepCopyBoxMap.get(step.id) ?? [];
              return (
                <li
                  key={step.id}
                  data-testid={`treso-guide-step-${idx + 1}`}
                  data-step-id={step.id}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  className={`space-y-2.5 rounded-[var(--tr-radius-sm)] border p-3 ${
                    isHighlighted
                      ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)]/30 ring-1 ring-[var(--tr-accent)]/40"
                      : "border-[var(--tr-border)] bg-[var(--tr-surface-2)]"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--tr-accent-soft)] text-xs font-bold text-[var(--tr-accent-soft-fg)]"
                    >
                      {idx + 1}
                    </span>
                    <div className="min-w-0 space-y-1">
                      <p className="text-xs font-semibold text-[var(--tr-fg)]">
                        {step.title}
                      </p>
                      <p className="tr-muted text-xs leading-relaxed">
                        {step.body}
                      </p>
                    </div>
                  </div>
                  {stepBoxes.length > 0 ? (
                    <div className="space-y-2 pl-8">
                      {stepBoxes.map((box) => renderCopyBox(box))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </section>

        {/* Interactive Variants (e.g. G02 MacroDroid / Tasker / Apple Shortcuts / Custom, G07 Mine / Ours / All) */}
        {variants.length > 0 && activeVariant ? (
          <section
            data-testid="treso-guide-variants"
            className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
          >
            <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
              {t("tresoGuide.variantsHeading")}
            </p>
            <div className="flex flex-wrap gap-1.5" role="group">
              {variants.map((variant) => {
                const selected = variant.id === activeVariant.id;
                return (
                  <button
                    key={variant.id}
                    type="button"
                    aria-pressed={selected}
                    data-testid={`treso-guide-variant-${variant.id}`}
                    onClick={() => setSelectedVariantId(variant.id)}
                    className={`inline-flex min-h-[44px] items-center rounded-full border px-3 py-1 text-xs font-semibold transition md:min-h-[32px] ${
                      selected
                        ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                        : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    {variant.label}
                  </button>
                );
              })}
            </div>
            <p
              data-testid="treso-guide-variant-body"
              className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 text-xs leading-relaxed text-[var(--tr-fg)]"
            >
              {activeVariant.body}
            </p>
          </section>
        ) : null}

        {/* Checklist / Non-Callback Top Copy Boxes */}
        {topCopyBoxes
          .filter((b) => b.kind !== "verified_callback_url")
          .map((box) => renderCopyBox(box))}

        {/* Reference Conditional Statuses (e.g. OKI simulation|incomplete|provisional|estimated|final) */}
        {referenceWarnings.length > 0 ? (
          <section
            data-testid="treso-guide-status-reference"
            className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          >
            <p className="tr-muted text-[11px] font-bold uppercase tracking-wider">
              {t("tresoGuide.statusMeaningsHeading")}
            </p>
            <dl className="space-y-2">
              {referenceWarnings.map((w) => (
                <div
                  key={w.id}
                  data-testid={`treso-guide-status-ref-${w.id}`}
                  className="rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2"
                >
                  <dt className="font-semibold text-[var(--tr-fg)]">
                    {w.title}
                  </dt>
                  <dd className="tr-muted mt-0.5 leading-relaxed">{w.body}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {/* Honest Caveat Callout */}
        {caveatText ? (
          <section
            data-testid="treso-guide-caveat"
            className="flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs"
          >
            <Info
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <div className="min-w-0 space-y-1">
              <p className="font-semibold text-[var(--tr-fg)]">
                {t("connections.guide.caveatHeading")}
              </p>
              <p className="tr-muted leading-relaxed">{caveatText}</p>
            </div>
          </section>
        ) : null}
      </div>

      {/* Pinned Bottom CTA Bar (always accessible without scrolling; safe-area aware) */}
      <div
        data-testid="treso-guide-cta-bar"
        className="shrink-0 space-y-2 border-t border-[var(--tr-border)] bg-[var(--tr-surface)] px-4 py-3"
      >
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="min-h-[44px] w-full"
          onClick={handlePrimaryJump}
          data-testid="treso-guide-focus-form-btn"
        >
          <KeyRound className="h-4 w-4" aria-hidden="true" />
          <span>{primaryCtaText}</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Button>
        <p className="tr-muted flex items-start gap-1.5 text-[11px] leading-snug">
          <ShieldCheck
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tr-accent)]"
            aria-hidden="true"
          />
          <span>{t("connections.guide.zeroAiNotice")}</span>
        </p>
      </div>
    </div>
  );
}
