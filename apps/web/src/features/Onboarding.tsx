import {
  getDependentModules,
  getRequiredModules,
  MODULE_CATALOG,
  MODULE_KEYS,
  type ModuleKey,
  RELEASED_MODULES,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  applyDocumentAppearance,
  Badge,
  Button,
  canRenderLocaleNativeScript,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  formatUiLocaleOptionText,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  startThemeRevealTransition,
  StatePanel,
  Switch,
  TresoAvatar,
  type TresoPose,
  UI_COLOR_MODES,
  UI_LAYOUT_VARIANTS,
  UI_LOCALE_OPTIONS,
  UI_THEME_IDS,
  type UiColorMode,
  type UiLayoutVariant,
  type UiLocaleId,
  type UiLocaleOption,
  type UiThemeId,
  useMotionMode,
} from "@tresorium/ui";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Globe,
  Landmark,
  LayoutPanelLeft,
  Monitor,
  Moon,
  PanelTop,
  PiggyBank,
  Receipt,
  Sparkles,
  Sun,
  Target,
  Users,
  Wallet,
} from "lucide-react";
import * as React from "react";
import { Controller, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { changeUiLocale, ensureNamespacesLoaded } from "../i18n.js";
import { detectBrowserTimezone } from "../lib/detectBrowserLocale.js";
import {
  resolveEffectiveOnboardingPreset,
  resolveFrontendPresetModules,
  resolveSafeOnboardingSubmit,
} from "../lib/onboardingPresets.js";
import {
  type OnboardingPresetId,
  saveWorkspacePreferences,
  type WorkspacePreferencesDto,
} from "../preferencesClient.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

const RulePack = React.lazy(() =>
  Promise.all([
    import("./RulePack.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.RulePack })),
);

export {
  type OnboardingPresetId,
  saveWorkspacePreferences,
  type WorkspacePreferencesDto,
};

export type WizardStep = 1 | 2 | 3 | 4;

export interface OnboardingProps {
  readonly initialPreferences?: WorkspacePreferencesDto | null;
  readonly releasedModules?: ReadonlySet<ModuleKey>;
  readonly initialStep?: WizardStep | null;
  readonly onLivePreview?: (next: {
    readonly theme: UiThemeId;
    readonly colorMode: UiColorMode;
    readonly layout: UiLayoutVariant;
    readonly locale: UiLocaleId;
  }) => void;
  readonly onCompleted?: (saved: WorkspacePreferencesDto) => void;
}

interface CountrySuggestion {
  readonly code: string;
  readonly timezone: string;
  readonly currency: string;
  readonly packCode: string | null;
}

const COUNTRY_SUGGESTIONS: readonly CountrySuggestion[] = [
  { code: "PL", timezone: "Europe/Warsaw", currency: "PLN", packCode: "PL" },
  { code: "DE", timezone: "Europe/Berlin", currency: "EUR", packCode: null },
  { code: "GB", timezone: "Europe/London", currency: "GBP", packCode: null },
  { code: "US", timezone: "America/New_York", currency: "USD", packCode: null },
  { code: "FR", timezone: "Europe/Paris", currency: "EUR", packCode: null },
  { code: "CZ", timezone: "Europe/Prague", currency: "CZK", packCode: null },
  { code: "CH", timezone: "Europe/Zurich", currency: "CHF", packCode: null },
  { code: "NL", timezone: "Europe/Amsterdam", currency: "EUR", packCode: null },
  { code: "SE", timezone: "Europe/Stockholm", currency: "SEK", packCode: null },
  { code: "CA", timezone: "America/Toronto", currency: "CAD", packCode: null },
] as const;

const COUNTRY_MAP = new Map<string, CountrySuggestion>(
  COUNTRY_SUGGESTIONS.map((c) => [c.code, c]),
);

const BASE_TIMEZONES: readonly string[] = [
  "Europe/Warsaw",
  "Europe/Berlin",
  "Europe/London",
  "Europe/Paris",
  "Europe/Prague",
  "Europe/Zurich",
  "Europe/Amsterdam",
  "Europe/Stockholm",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Toronto",
  "UTC",
] as const;

const BASE_CURRENCIES: readonly string[] = [
  "PLN",
  "EUR",
  "USD",
  "GBP",
  "CHF",
  "CZK",
  "SEK",
  "CAD",
  "JPY",
] as const;

const PRESET_IDS: readonly OnboardingPresetId[] = [
  "simple",
  "standard",
  "full",
  "custom",
] as const;

const POPULAR_LOCALE_IDS: readonly UiLocaleId[] = [
  "en",
  "pl",
  "de",
  "uk",
  "fr",
  "es",
  "it",
  "cs",
] as const;

interface LifeGoalDef {
  readonly id:
    | "everyday"
    | "savings"
    | "bills"
    | "wealth"
    | "household"
    | "local";
  readonly modules: readonly ModuleKey[];
}

const LIFE_GOALS: readonly LifeGoalDef[] = [
  { id: "everyday", modules: ["budgets"] },
  { id: "savings", modules: ["goals"] },
  { id: "bills", modules: ["subscriptions_cards", "receipts_invoices"] },
  { id: "wealth", modules: ["investments_net_worth"] },
  { id: "household", modules: ["household"] },
  { id: "local", modules: ["country_packs"] },
] as const;

type TimezoneSource = "device" | "country" | "saved" | "manual";

interface OnboardingFormValues {
  locale: UiLocaleId;
  country: string;
  timezone: string;
  baseCurrency: string;
  preset: OnboardingPresetId;
  enabledModules: ModuleKey[];
  theme: UiThemeId;
  colorMode: UiColorMode;
  layout: UiLayoutVariant;
}

function renderGoalIcon(id: LifeGoalDef["id"]): React.JSX.Element {
  const cls = "h-4 w-4 text-[var(--tr-accent)]";
  if (id === "everyday") return <Wallet className={cls} aria-hidden="true" />;
  if (id === "savings") return <Target className={cls} aria-hidden="true" />;
  if (id === "bills") return <Receipt className={cls} aria-hidden="true" />;
  if (id === "wealth") return <Landmark className={cls} aria-hidden="true" />;
  if (id === "household") return <Users className={cls} aria-hidden="true" />;
  return <PiggyBank className={cls} aria-hidden="true" />;
}

function renderLocaleTileLabel(opt: UiLocaleOption): React.ReactNode {
  if (!opt.nonLatinScript) {
    return <span className="truncate">{opt.label}</span>;
  }
  if (canRenderLocaleNativeScript(opt.id)) {
    return (
      <span className="flex min-w-0 flex-col">
        <span lang={opt.id} className="truncate">
          {opt.label}
        </span>
        <span className="tr-muted truncate text-[11px] font-normal">
          {opt.latinName}
        </span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{opt.latinName}</span>
      <span className="tr-muted truncate text-[11px] font-normal uppercase">
        {opt.id}
      </span>
    </span>
  );
}

export function Onboarding(props?: OnboardingProps): React.JSX.Element {
  const initialPreferences = props?.initialPreferences ?? null;
  const activeReleasedModules = props?.releasedModules ?? RELEASED_MODULES;
  const onLivePreview = props?.onLivePreview;
  const onCompleted = props?.onCompleted;
  const isRevisit = Boolean(initialPreferences?.onboardingCompleted);

  const { t, i18n } = useTranslation();
  const motionMode = useMotionMode();

  const resolvedInitialStep: WizardStep =
    props?.initialStep ?? (isRevisit ? 3 : 1);

  const [step, setStep] = React.useState<WizardStep>(resolvedInitialStep);
  const userChangedStepRef = React.useRef(false);
  const [completedSteps, setCompletedSteps] = React.useState<
    ReadonlySet<WizardStep>
  >(() => new Set<WizardStep>());
  const [showAllLanguages, setShowAllLanguages] = React.useState(false);
  const [showTimezoneSelect, setShowTimezoneSelect] = React.useState(false);
  const [showAdvancedPresets, setShowAdvancedPresets] =
    React.useState(isRevisit);
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [savedNotice, setSavedNotice] = React.useState(false);
  const [applyPlRulePack, setApplyPlRulePack] = React.useState(false);
  const [pendingDisable, setPendingDisable] = React.useState<{
    readonly parentKey: ModuleKey;
    readonly dependents: ModuleKey[];
  } | null>(null);

  const onboardingSignals = React.useMemo<readonly TresoSignalId[]>(
    () => (!isRevisit ? ["onboarding_incomplete"] : []),
    [isRevisit],
  );

  useTresoScreen({
    screenId: "onboarding",
    subTab: String(step),
    realSignals: onboardingSignals,
    dataState: "ready",
  });

  const workspaceKind: WorkspaceKind =
    initialPreferences?.workspaceKind ?? "personal";
  const visibleModuleKeys = React.useMemo(
    () => MODULE_KEYS.filter((key) => activeReleasedModules.has(key)),
    [activeReleasedModules],
  );

  const detectedBrowserTz = React.useMemo(() => detectBrowserTimezone(), []);
  const regionalDeviceTz =
    detectedBrowserTz &&
    detectedBrowserTz !== "UTC" &&
    detectedBrowserTz !== "Etc/UTC"
      ? detectedBrowserTz
      : null;
  const defaultCountry = initialPreferences?.country ?? "PL";
  const defaultTimezone = isRevisit
    ? (initialPreferences?.timezone ?? "Europe/Warsaw")
    : (regionalDeviceTz ??
      COUNTRY_MAP.get(defaultCountry.toUpperCase())?.timezone ??
      initialPreferences?.timezone ??
      "Europe/Warsaw");

  const [timezoneSource, setTimezoneSource] = React.useState<TimezoneSource>(
    () => (isRevisit ? "saved" : regionalDeviceTz ? "device" : "country"),
  );

  const defaultPreset: OnboardingPresetId = initialPreferences
    ? resolveEffectiveOnboardingPreset({
        savedPreset: initialPreferences.preset,
        enabledModules: initialPreferences.enabledModules,
        country: defaultCountry,
        workspaceKind,
        releasedModules: activeReleasedModules,
      })
    : "simple";
  const defaultModules: ModuleKey[] =
    initialPreferences && initialPreferences.enabledModules.length > 0
      ? [...initialPreferences.enabledModules]
      : resolveFrontendPresetModules(
          defaultPreset === "custom" ? "simple" : defaultPreset,
          defaultCountry,
          workspaceKind,
          activeReleasedModules,
        );

  const defaultLocale: UiLocaleId = isRevisit
    ? (initialPreferences?.locale ?? "en")
    : ((UI_LOCALE_OPTIONS.find((opt) => opt.id === i18n.language)?.id ??
        initialPreferences?.locale ??
        "en") as UiLocaleId);

  const {
    control,
    handleSubmit,
    watch,
    setValue,
    reset,
    formState: { isSubmitting },
  } = useForm<OnboardingFormValues>({
    defaultValues: {
      locale: defaultLocale,
      country: defaultCountry,
      timezone: defaultTimezone,
      baseCurrency: initialPreferences?.baseCurrency ?? "PLN",
      preset: defaultPreset,
      enabledModules: defaultModules,
      theme: initialPreferences?.theme ?? "emerald",
      colorMode: initialPreferences?.colorMode ?? "system",
      layout: initialPreferences?.layout ?? "sidebar",
    },
  });

  const syncedRevisionRef = React.useRef<string | null>(
    initialPreferences?.revision ?? null,
  );
  React.useEffect(() => {
    if (!initialPreferences) return;
    if (syncedRevisionRef.current === initialPreferences.revision) return;
    syncedRevisionRef.current = initialPreferences.revision;
    const revIsCompleted = Boolean(initialPreferences.onboardingCompleted);
    const revWorkspaceKind = initialPreferences.workspaceKind ?? "personal";
    const revPreset = resolveEffectiveOnboardingPreset({
      savedPreset: initialPreferences.preset,
      enabledModules: initialPreferences.enabledModules,
      country: initialPreferences.country,
      workspaceKind: revWorkspaceKind,
      releasedModules: activeReleasedModules,
    });
    const revModules =
      initialPreferences.enabledModules.length > 0
        ? [...initialPreferences.enabledModules]
        : resolveFrontendPresetModules(
            revPreset === "custom" ? "simple" : revPreset,
            initialPreferences.country,
            revWorkspaceKind,
            activeReleasedModules,
          );
    const revLocale = revIsCompleted
      ? initialPreferences.locale
      : ((UI_LOCALE_OPTIONS.find((opt) => opt.id === i18n.language)?.id ??
          initialPreferences.locale) as UiLocaleId);
    const revTimezone = revIsCompleted
      ? initialPreferences.timezone
      : (regionalDeviceTz ??
        COUNTRY_MAP.get(initialPreferences.country.toUpperCase())?.timezone ??
        initialPreferences.timezone);
    reset({
      locale: revLocale,
      country: initialPreferences.country,
      timezone: revTimezone,
      baseCurrency: initialPreferences.baseCurrency,
      preset: revPreset,
      enabledModules: revModules,
      theme: initialPreferences.theme,
      colorMode: initialPreferences.colorMode,
      layout: initialPreferences.layout,
    });
    setTimezoneSource(
      revIsCompleted ? "saved" : regionalDeviceTz ? "device" : "country",
    );
    if (revIsCompleted && !props?.initialStep && !userChangedStepRef.current) {
      setStep(3);
      setShowAdvancedPresets(true);
    }
  }, [initialPreferences, reset, activeReleasedModules, regionalDeviceTz, i18n.language, props?.initialStep]);

  const currentLocale = watch("locale");
  const currentCountry = watch("country");
  const currentTimezone = watch("timezone");
  const currentCurrency = watch("baseCurrency");
  const currentPreset = watch("preset");
  const currentModules = watch("enabledModules");
  const currentTheme = watch("theme");
  const currentColorMode = watch("colorMode");
  const currentLayout = watch("layout");

  const visibleLocaleTiles = React.useMemo(() => {
    if (showAllLanguages) {
      return UI_LOCALE_OPTIONS;
    }
    const popularSet = new Set<UiLocaleId>(POPULAR_LOCALE_IDS);
    popularSet.add(currentLocale);
    return UI_LOCALE_OPTIONS.filter((opt) => popularSet.has(opt.id));
  }, [showAllLanguages, currentLocale]);

  const timezoneOptions = React.useMemo(() => {
    const set = new Set<string>(BASE_TIMEZONES);
    if (detectedBrowserTz) set.add(detectedBrowserTz);
    if (currentTimezone) set.add(currentTimezone);
    return [...set];
  }, [currentTimezone, detectedBrowserTz]);

  const currencyOptions = React.useMemo(() => {
    const set = new Set<string>(BASE_CURRENCIES);
    if (currentCurrency) set.add(currentCurrency);
    return [...set];
  }, [currentCurrency]);

  const activeCountrySuggestion = COUNTRY_MAP.get(currentCountry.toUpperCase());
  const canOfferPlRulePack =
    currentCountry.toUpperCase() === "PL" &&
    activeReleasedModules.has("country_packs") &&
    (currentPreset !== "custom" || currentModules.includes("country_packs"));

  React.useEffect(() => {
    if (!canOfferPlRulePack && applyPlRulePack) {
      setApplyPlRulePack(false);
    }
  }, [canOfferPlRulePack, applyPlRulePack]);

  const broadcastAppearance = React.useCallback(
    (next: {
      theme: UiThemeId;
      colorMode: UiColorMode;
      layout: UiLayoutVariant;
      locale: UiLocaleId;
    }) => {
      applyDocumentAppearance(next);
      onLivePreview?.(next);
    },
    [onLivePreview],
  );

  const localePickSeqRef = React.useRef(0);

  const handleLanguagePick = (lang: UiLocaleId) => {
    const pickSeq = ++localePickSeqRef.current;
    const prevLocale = currentLocale;
    setValue("locale", lang, { shouldDirty: true });
    broadcastAppearance({
      theme: currentTheme,
      colorMode: currentColorMode,
      layout: currentLayout,
      locale: lang,
    });
    void changeUiLocale(lang, () => pickSeq === localePickSeqRef.current).catch(
      () => {
        if (pickSeq === localePickSeqRef.current) {
          setValue("locale", prevLocale, { shouldDirty: true });
          broadcastAppearance({
            theme: currentTheme,
            colorMode: currentColorMode,
            layout: currentLayout,
            locale: prevLocale,
          });
        }
      },
    );
  };

  const handleCountryChange = (nextCountry: string) => {
    setValue("country", nextCountry, { shouldDirty: true });
    const suggestion = COUNTRY_MAP.get(nextCountry.toUpperCase());
    if (suggestion) {
      setValue("baseCurrency", suggestion.currency, { shouldDirty: true });
      if (timezoneSource !== "manual") {
        setValue("timezone", suggestion.timezone, { shouldDirty: true });
        setTimezoneSource("country");
      }
    }
    if (currentPreset !== "custom") {
      const syncedModules = resolveFrontendPresetModules(
        currentPreset,
        nextCountry,
        workspaceKind,
        activeReleasedModules,
      );
      setValue("enabledModules", syncedModules, { shouldDirty: true });
    }
  };

  const handlePresetChange = (nextPreset: OnboardingPresetId) => {
    setValue("preset", nextPreset, { shouldDirty: true });
    if (nextPreset !== "custom") {
      const syncedModules = resolveFrontendPresetModules(
        nextPreset,
        currentCountry,
        workspaceKind,
        activeReleasedModules,
      );
      setValue("enabledModules", syncedModules, { shouldDirty: true });
    }
  };

  const handleThemePick = (theme: UiThemeId) => {
    startThemeRevealTransition(
      null,
      () => {
        setValue("theme", theme, { shouldDirty: true });
        broadcastAppearance({
          theme,
          colorMode: currentColorMode,
          layout: currentLayout,
          locale: currentLocale,
        });
      },
      motionMode,
    );
  };

  const handleColorModePick = (colorMode: UiColorMode) => {
    startThemeRevealTransition(
      null,
      () => {
        setValue("colorMode", colorMode, { shouldDirty: true });
        broadcastAppearance({
          theme: currentTheme,
          colorMode,
          layout: currentLayout,
          locale: currentLocale,
        });
      },
      motionMode,
    );
  };

  const handleLayoutPick = (layout: UiLayoutVariant) => {
    setValue("layout", layout, { shouldDirty: true });
    broadcastAppearance({
      theme: currentTheme,
      colorMode: currentColorMode,
      layout,
      locale: currentLocale,
    });
  };

  const toggleLifeGoal = (goal: LifeGoalDef) => {
    const next = new Set<ModuleKey>(currentModules);
    const allSelected = goal.modules.every((m) => next.has(m));
    if (allSelected) {
      for (const m of goal.modules) {
        next.delete(m);
      }
    } else {
      for (const m of goal.modules) {
        if (activeReleasedModules.has(m)) {
          next.add(m);
          for (const req of getRequiredModules(m)) {
            if (activeReleasedModules.has(req)) next.add(req);
          }
        }
      }
    }
    const ordered = visibleModuleKeys.filter((k) => next.has(k));
    setValue("preset", "custom", { shouldDirty: true });
    setValue("enabledModules", ordered, { shouldDirty: true });
  };

  const toggleModule = (key: ModuleKey, checked: boolean) => {
    const def = MODULE_CATALOG[key];
    if (checked) {
      if (
        def.requiredWorkspaceKind !== null &&
        def.requiredWorkspaceKind !== workspaceKind
      ) {
        return;
      }
      const set = new Set<ModuleKey>(currentModules);
      set.add(key);
      for (const req of getRequiredModules(key)) {
        if (activeReleasedModules.has(req)) {
          set.add(req);
        }
      }
      const ordered = visibleModuleKeys.filter((k) => set.has(k));
      setValue("enabledModules", ordered, { shouldDirty: true });
      return;
    }

    const activeDependents = getDependentModules(key, currentModules);
    if (activeDependents.length > 0) {
      setPendingDisable({ parentKey: key, dependents: activeDependents });
      return;
    }

    const set = new Set<ModuleKey>(currentModules);
    set.delete(key);
    const ordered = visibleModuleKeys.filter((k) => set.has(k));
    setValue("enabledModules", ordered, { shouldDirty: true });
  };

  const confirmDisableWithDependents = () => {
    if (!pendingDisable) return;
    const set = new Set<ModuleKey>(currentModules);
    set.delete(pendingDisable.parentKey);
    for (const dep of pendingDisable.dependents) {
      set.delete(dep);
    }
    const ordered = visibleModuleKeys.filter((k) => set.has(k));
    setValue("enabledModules", ordered, { shouldDirty: true });
    setPendingDisable(null);
  };

  const goToStep = (next: WizardStep, markCurrentComplete = false) => {
    userChangedStepRef.current = true;
    if (markCurrentComplete) {
      setCompletedSteps((prev) => {
        const copy = new Set(prev);
        copy.add(step);
        return copy;
      });
    }
    setStep(next);
  };

  const onSubmit = async (values: OnboardingFormValues) => {
    setSubmitError(null);
    setSavedNotice(false);
    try {
      const safeModulesSubmission = resolveSafeOnboardingSubmit({
        preset: values.preset,
        enabledModules: values.enabledModules,
        country: values.country,
        workspaceKind,
        releasedModules: activeReleasedModules,
      });
      const payload: Record<string, unknown> = {
        locale: values.locale,
        country: values.country,
        timezone: values.timezone,
        baseCurrency: values.baseCurrency,
        preset: safeModulesSubmission.preset,
        theme: values.theme,
        colorMode: values.colorMode,
        layout: values.layout,
        onboardingCompleted: true,
      };
      if (safeModulesSubmission.enabledModules !== undefined) {
        payload.enabledModules = safeModulesSubmission.enabledModules;
      }

      const saved = await saveWorkspacePreferences(payload);
      if (
        applyPlRulePack &&
        saved.countryPack === "pl" &&
        saved.enabledModules.includes("country_packs")
      ) {
        const { applyStarterRulePackRequest } = await import("./RulePack.js");
        await applyStarterRulePackRequest({
          packId: "pl-merchants",
          mode: "install",
          visibility: "shared",
          createMissingCategories: true,
          locale: saved.locale,
        });
      }
      applyDocumentAppearance({
        theme: saved.theme,
        colorMode: saved.colorMode,
        layout: saved.layout,
        locale: saved.locale,
      });
      try {
        await changeUiLocale(saved.locale);
      } catch {
        // Keep fallback language if lazy locale chunk fails to load after save
      }
      setSavedNotice(true);
      onCompleted?.(saved);
    } catch (err) {
      setSubmitError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : t("onboarding.errorFallback"),
      );
    }
  };

  const stepPose: TresoPose =
    step === 1
      ? "wave"
      : step === 2
        ? "pointing"
        : step === 3
          ? "calm"
          : "happy";

  const stepPromptKey =
    step === 1
      ? "onboarding.tresoStep1"
      : step === 2
        ? "onboarding.tresoStep2"
        : step === 3
          ? "onboarding.tresoStep3"
          : "onboarding.tresoStep4";

  const STEP_TABS: readonly {
    readonly num: WizardStep;
    readonly labelKey: string;
  }[] = [
    { num: 1, labelKey: "onboarding.steps.language" },
    { num: 2, labelKey: "onboarding.steps.region" },
    { num: 3, labelKey: "onboarding.steps.goals" },
    { num: 4, labelKey: "onboarding.steps.appearance" },
  ];

  const timezoneSummaryText =
    timezoneSource === "device"
      ? t("onboarding.timezoneDeviceSummary", { tz: currentTimezone })
      : timezoneSource === "saved"
        ? t("onboarding.timezoneSavedSummary", { tz: currentTimezone })
        : timezoneSource === "manual"
          ? t("onboarding.timezoneManualSummary", { tz: currentTimezone })
          : t("onboarding.timezoneCountrySummary", { tz: currentTimezone });

  const countryPackDisplayName = activeCountrySuggestion?.packCode
    ? t(`onboarding.countryPackNames.${activeCountrySuggestion.packCode}`, {
        defaultValue: t(`countries.${activeCountrySuggestion.code}`),
      })
    : null;

  const sampleVaultBalance = formatMoney(
    { minor: 1245000n, currency: currentCurrency },
    currentLocale,
  );

  const activeModuleCount = currentModules.filter((k) =>
    activeReleasedModules.has(k),
  ).length;

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      data-testid="onboarding-form"
      noValidate
      className="mx-auto max-w-4xl space-y-6 pb-8"
    >
      <Card>
        <CardContent className="space-y-6">
          {/* Treso Header + 4-Step Progress Bar */}
          <div className="space-y-4 border-b border-[var(--tr-border)] pb-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge variant="accent" data-testid="onboarding-mode-badge">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {isRevisit
                    ? t("onboarding.revisitBadge")
                    : t("onboarding.badge")}
                </span>
              </Badge>
              <span className="tr-muted text-xs font-semibold tr-tabular">
                {t("onboarding.stepIndicator", { current: step, total: 4 })}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <TresoAvatar
                pose={stepPose}
                size={72}
                breathing
                alt={isRevisit ? t("onboarding.revisitTitle") : t("onboarding.title")}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <h1 className="tr-heading text-xl font-bold tracking-tight sm:text-2xl">
                  {isRevisit
                    ? t("onboarding.revisitTitle")
                    : t("onboarding.title")}
                </h1>
                <p className="tr-muted text-sm">{t(stepPromptKey)}</p>
              </div>
            </div>

            <div
              role="tablist"
              aria-label={
                isRevisit ? t("onboarding.revisitTitle") : t("onboarding.title")
              }
              className="grid grid-cols-2 gap-2 sm:grid-cols-4"
            >
              {STEP_TABS.map((tab) => {
                const active = step === tab.num;
                const done = !isRevisit && completedSteps.has(tab.num) && !active;
                return (
                  <button
                    key={tab.num}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-current={active ? "step" : undefined}
                    data-testid={`onboarding-step-tab-${tab.num}`}
                    onClick={() => goToStep(tab.num, false)}
                    className={`flex min-h-[44px] items-center gap-2 rounded-[var(--tr-radius-sm)] border px-3 py-2 text-left text-xs font-semibold transition ${
                      active
                        ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                        : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:text-[var(--tr-fg)]"
                    }`}
                  >
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-current text-[11px] tr-tabular">
                      {done ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        tab.num
                      )}
                    </span>
                    <span className="truncate">{t(tab.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {submitError ? (
            <StatePanel
              state="error"
              testId="onboarding-error"
              title={t("onboarding.errorTitle")}
              description={submitError}
              className="py-4"
            />
          ) : null}

          {savedNotice && !onCompleted ? (
            <div
              role="status"
              data-testid="onboarding-saved"
              className="tr-surface-subtle flex items-center gap-2 px-4 py-3 text-sm font-medium"
            >
              <Check
                className="h-4 w-4 text-[var(--tr-success)]"
                aria-hidden="true"
              />
              <span>{t("dashboard.greeting")}</span>
            </div>
          ) : null}

          {/* STEP 1: Language (Unified Quick Picks + 22-Language Selector) */}
          {step === 1 ? (
            <fieldset data-testid="onboarding-step-1" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <legend className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider tr-muted">
                  <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("onboarding.languageLabel")}</span>
                </legend>
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="onboarding-lang-select-input"
                    className="sr-only"
                  >
                    {t("onboarding.allLanguagesLabel")}
                  </label>
                  <select
                    id="onboarding-lang-select-input"
                    aria-label={t("onboarding.languageLabel")}
                    data-testid="onboarding-lang-select"
                    value={currentLocale}
                    onChange={(e) =>
                      handleLanguagePick(e.target.value as UiLocaleId)
                    }
                    className="tr-select-trigger w-auto min-w-[180px] py-1.5 text-xs font-semibold"
                  >
                    {UI_LOCALE_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {formatUiLocaleOptionText(opt)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {visibleLocaleTiles.map((opt) => {
                  const selected = currentLocale === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`onboarding-lang-${opt.id}`}
                      aria-pressed={selected}
                      data-selected={selected ? "true" : "false"}
                      onClick={() => handleLanguagePick(opt.id)}
                      className="tr-option-tile flex min-h-[44px] items-center justify-between gap-2 px-3 py-2.5 text-xs font-semibold"
                    >
                      {renderLocaleTileLabel(opt)}
                      {selected ? (
                        <Check
                          className="h-3.5 w-3.5 shrink-0 text-[var(--tr-accent-soft-fg)]"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div className="flex justify-start">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="onboarding-lang-show-all"
                  aria-expanded={showAllLanguages}
                  onClick={() => setShowAllLanguages((v) => !v)}
                  className="min-h-[44px]"
                >
                  <span>
                    {showAllLanguages
                      ? t("onboarding.showPopularLanguages")
                      : t("onboarding.showAllLanguages", {
                          count: UI_LOCALE_OPTIONS.length,
                        })}
                  </span>
                  {showAllLanguages ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </fieldset>
          ) : null}

          {/* STEP 2: Country & Currency (Honest Timezone Detection) */}
          {step === 2 ? (
            <fieldset data-testid="onboarding-step-2" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <legend className="text-xs font-bold uppercase tracking-wider tr-muted">
                  {t("onboarding.regionSection")}
                </legend>
                {countryPackDisplayName ? (
                  <Badge variant="accent" data-testid="onboarding-pack-hint">
                    {t("onboarding.countryPackAvailable", {
                      pack: countryPackDisplayName,
                    })}
                  </Badge>
                ) : null}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="onboarding-country"
                    className="block text-xs font-semibold"
                  >
                    {t("onboarding.countryLabel")}
                  </label>
                  <Controller
                    control={control}
                    name="country"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={(val) => handleCountryChange(val)}
                      >
                        <SelectTrigger
                          id="onboarding-country"
                          data-testid="onboarding-country-trigger"
                          aria-label={t("onboarding.countryLabel")}
                        >
                          <SelectValue
                            placeholder={t("onboarding.countryPlaceholder")}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {COUNTRY_SUGGESTIONS.map((item) => (
                              <SelectItem key={item.code} value={item.code}>
                                {t(`countries.${item.code}`)}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    )}
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="onboarding-currency"
                    className="block text-xs font-semibold"
                  >
                    {t("onboarding.currencyLabel")}
                  </label>
                  <Controller
                    control={control}
                    name="baseCurrency"
                    render={({ field }) => (
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger
                          id="onboarding-currency"
                          data-testid="onboarding-currency-trigger"
                          aria-label={t("onboarding.currencyLabel")}
                        >
                          <SelectValue
                            placeholder={t("onboarding.currencyPlaceholder")}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {currencyOptions.map((cur) => (
                              <SelectItem key={cur} value={cur}>
                                {cur}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    )}
                  />
                </div>
              </div>

              {/* Honest timezone summary tucked behind disclosure */}
              <div className="tr-surface-subtle space-y-3 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <Clock className="h-3.5 w-3.5 tr-muted" aria-hidden="true" />
                    <span
                      className="tr-muted"
                      data-testid="onboarding-timezone-summary"
                    >
                      {timezoneSummaryText}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="onboarding-timezone-disclosure"
                    aria-expanded={showTimezoneSelect}
                    onClick={() => setShowTimezoneSelect((v) => !v)}
                    className="min-h-[44px]"
                  >
                    <span>{t("onboarding.timezoneChangeToggle")}</span>
                    {showTimezoneSelect ? (
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </Button>
                </div>

                {showTimezoneSelect ? (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="onboarding-timezone"
                      className="block text-xs font-semibold"
                    >
                      {t("onboarding.timezoneLabel")}
                    </label>
                    <Controller
                      control={control}
                      name="timezone"
                      render={({ field }) => (
                        <Select
                          value={field.value}
                          onValueChange={(val) => {
                            setTimezoneSource("manual");
                            field.onChange(val);
                          }}
                        >
                          <SelectTrigger
                            id="onboarding-timezone"
                            data-testid="onboarding-timezone-trigger"
                            aria-label={t("onboarding.timezoneLabel")}
                          >
                            <SelectValue
                              placeholder={t("onboarding.timezonePlaceholder")}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {timezoneOptions.map((tz) => (
                                <SelectItem key={tz} value={tz}>
                                  {tz}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      )}
                    />
                  </div>
                ) : null}
              </div>

              {canOfferPlRulePack ? (
                <React.Suspense fallback={null}>
                  <RulePack
                    context="onboarding"
                    packId="pl-merchants"
                    locale={currentLocale}
                    selected={applyPlRulePack}
                    onSelectedChange={setApplyPlRulePack}
                  />
                </React.Suspense>
              ) : null}
            </fieldset>
          ) : null}

          {/* STEP 3: 6 Plain Life-Goal Tiles Synced With Presets & Manual Switches */}
          {step === 3 ? (
            <fieldset data-testid="onboarding-step-3" className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <legend className="text-xs font-bold uppercase tracking-wider tr-muted">
                    {t("onboarding.goalsSectionTitle")}
                  </legend>
                  <p className="tr-muted text-xs">
                    {t("onboarding.goalsSectionHint")}
                  </p>
                </div>
                <Badge
                  variant="default"
                  data-testid="onboarding-active-modules-count"
                  className="tr-tabular"
                >
                  {t("common.enabledCount", { count: activeModuleCount })}
                </Badge>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {LIFE_GOALS.map((goal) => {
                  const selected = goal.modules.every((m) =>
                    currentModules.includes(m),
                  );
                  return (
                    <button
                      key={goal.id}
                      type="button"
                      data-testid={`onboarding-goal-${goal.id}`}
                      aria-pressed={selected}
                      data-selected={selected ? "true" : "false"}
                      onClick={() => toggleLifeGoal(goal)}
                      className="tr-option-tile flex min-h-[88px] flex-col justify-between gap-2 p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        {renderGoalIcon(goal.id)}
                        {selected ? (
                          <Check
                            className="h-4 w-4 text-[var(--tr-accent-soft-fg)]"
                            aria-hidden="true"
                          />
                        ) : null}
                      </div>
                      <div className="space-y-0.5">
                        <p className="text-sm font-bold">
                          {t(`onboarding.lifeGoals.${goal.id}.title`)}
                        </p>
                        <p className="tr-muted text-xs leading-relaxed">
                          {t(`onboarding.lifeGoals.${goal.id}.desc`)}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="tr-surface-subtle space-y-3 p-3.5">
                <button
                  type="button"
                  aria-expanded={showAdvancedPresets}
                  data-testid="onboarding-advanced-presets-toggle"
                  onClick={() => setShowAdvancedPresets((v) => !v)}
                  className="flex min-h-[44px] w-full items-center justify-between gap-2 text-left text-xs font-semibold"
                >
                  <span>{t("onboarding.advancedPresetsToggle")}</span>
                  {showAdvancedPresets ? (
                    <ChevronUp className="h-4 w-4 tr-muted" aria-hidden="true" />
                  ) : (
                    <ChevronDown
                      className="h-4 w-4 tr-muted"
                      aria-hidden="true"
                    />
                  )}
                </button>

                {showAdvancedPresets ? (
                  <div className="space-y-4 pt-2">
                    <RadioGroup
                      value={currentPreset}
                      onValueChange={(val) =>
                        handlePresetChange(val as OnboardingPresetId)
                      }
                      aria-label={t("onboarding.presetSection")}
                      className="grid gap-3 sm:grid-cols-2"
                    >
                      {PRESET_IDS.map((presetId) => {
                        const selected = currentPreset === presetId;
                        return (
                          <RadioGroupItem
                            key={presetId}
                            value={presetId}
                            data-testid={`onboarding-preset-${presetId}`}
                            className="flex flex-col gap-1 p-3.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-sm font-bold">
                                {t(`onboarding.presets.${presetId}.title`)}
                              </span>
                              {selected ? (
                                <Check
                                  className="h-4 w-4 text-[var(--tr-accent-soft-fg)]"
                                  aria-hidden="true"
                                />
                              ) : null}
                            </div>
                            <span className="tr-muted text-xs leading-relaxed">
                              {t(`onboarding.presets.${presetId}.description`)}
                            </span>
                          </RadioGroupItem>
                        );
                      })}
                    </RadioGroup>

                    {currentPreset === "custom" ? (
                      <div
                        data-testid="onboarding-custom-modules"
                        className="space-y-3 border-t border-[var(--tr-border)] pt-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <p className="text-sm font-bold">
                              {t("onboarding.customModulesTitle")}
                            </p>
                            <p className="tr-muted text-xs">
                              {t("onboarding.customModulesHint")}
                            </p>
                          </div>
                          <Badge variant="default" className="tr-tabular">
                            {t("common.enabledCount", {
                              count: activeModuleCount,
                            })}
                          </Badge>
                        </div>

                        <div className="grid gap-2.5 sm:grid-cols-2">
                          {visibleModuleKeys.map((key) => {
                            const def = MODULE_CATALOG[key];
                            const checked = currentModules.includes(key);
                            const switchId = `onboarding-module-switch-${key}`;
                            const workspaceKindBlocked =
                              def.requiredWorkspaceKind !== null &&
                              def.requiredWorkspaceKind !== workspaceKind;
                            const visibleDependents = getDependentModules(
                              key,
                              visibleModuleKeys,
                            );
                            return (
                              <div
                                key={key}
                                className="flex items-start justify-between gap-3 rounded-lg border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <label
                                      htmlFor={switchId}
                                      className="cursor-pointer text-xs font-bold"
                                    >
                                      {t(`modules.${key}.title`)}
                                    </label>
                                    {def.optIn ? (
                                      <Badge
                                        variant="warn"
                                        className="px-1.5 py-0.5 text-[10px]"
                                      >
                                        {t("common.optIn")}
                                      </Badge>
                                    ) : null}
                                    {def.requiredWorkspaceKind !== null ? (
                                      <Badge
                                        variant="default"
                                        data-testid={`onboarding-module-workspace-kind-${key}`}
                                        className="px-1.5 py-0.5 text-[10px]"
                                      >
                                        {t(
                                          "onboarding.moduleDependencies.workspaceKindOnly",
                                          {
                                            kind: t(
                                              `onboarding.workspaceKinds.${def.requiredWorkspaceKind}`,
                                            ),
                                          },
                                        )}
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <p className="tr-muted text-[11px] leading-snug">
                                    {t(`modules.${key}.description`)}
                                  </p>
                                  {def.requires.length > 0 ? (
                                    <p
                                      data-testid={`onboarding-module-requires-${key}`}
                                      className="tr-muted text-[11px] font-medium"
                                    >
                                      {t(
                                        "onboarding.moduleDependencies.requires",
                                        {
                                          modules: def.requires
                                            .map((dep) =>
                                              t(`modules.${dep}.title`),
                                            )
                                            .join(", "),
                                        },
                                      )}
                                    </p>
                                  ) : null}
                                  {visibleDependents.length > 0 ? (
                                    <p
                                      data-testid={`onboarding-module-used-by-${key}`}
                                      className="tr-muted text-[11px]"
                                    >
                                      {t(
                                        "onboarding.moduleDependencies.usedBy",
                                        {
                                          modules: visibleDependents
                                            .map((dep) =>
                                              t(`modules.${dep}.title`),
                                            )
                                            .join(", "),
                                        },
                                      )}
                                    </p>
                                  ) : null}
                                </div>
                                <Switch
                                  id={switchId}
                                  checked={checked}
                                  disabled={workspaceKindBlocked}
                                  onCheckedChange={(val) =>
                                    toggleModule(key, val)
                                  }
                                  aria-label={t(`modules.${key}.title`)}
                                  data-testid={`onboarding-module-${key}`}
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </fieldset>
          ) : null}

          {/* STEP 4: Live Studio Appearance Preview */}
          {step === 4 ? (
            <fieldset data-testid="onboarding-step-4" className="space-y-4">
              <legend className="text-xs font-bold uppercase tracking-wider tr-muted">
                {t("onboarding.appearanceSection")}
              </legend>

              {/* Realistic live miniature Vault preview */}
              <div
                data-testid="onboarding-vault-preview"
                className="tr-hero space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <span className="tr-hero-muted text-xs font-semibold">
                      {t("onboarding.previewSampleLabel")} ·{" "}
                      {t(`appearance.themes.${currentTheme}`)}
                    </span>
                    <p className="tr-balance-hero tr-tabular">
                      {sampleVaultBalance}
                    </p>
                  </div>
                  <span className="tr-hero-pill">
                    {t(`appearance.modes.${currentColorMode}`)} ·{" "}
                    {t(`appearance.layouts.${currentLayout}`)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="tr-hero-pill text-[11px]">
                    {t("onboarding.previewLiquidBadge")}
                  </span>
                  <span className="tr-hero-pill text-[11px]">
                    {t("onboarding.previewGoalBadge")}
                  </span>
                </div>
              </div>

              <RadioGroup
                value={currentTheme}
                onValueChange={(val) => handleThemePick(val as UiThemeId)}
                aria-label={t("appearance.themeLabel")}
                className="grid grid-cols-2 gap-2 sm:grid-cols-3"
              >
                {UI_THEME_IDS.map((themeId) => (
                  <RadioGroupItem
                    key={themeId}
                    value={themeId}
                    data-testid={`onboarding-theme-${themeId}`}
                    className="flex min-h-[44px] items-center gap-2.5 p-2.5 text-xs font-semibold"
                  >
                    <span
                      className={`h-4 w-4 shrink-0 rounded-full tr-swatch-${themeId}`}
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {t(`appearance.themes.${themeId}`)}
                    </span>
                  </RadioGroupItem>
                ))}
              </RadioGroup>

              <div className="grid gap-3 sm:grid-cols-2">
                <RadioGroup
                  value={currentColorMode}
                  onValueChange={(val) =>
                    handleColorModePick(val as UiColorMode)
                  }
                  aria-label={t("appearance.modeLabel")}
                  className="grid grid-cols-3 gap-2"
                >
                  {UI_COLOR_MODES.map((mode) => (
                    <RadioGroupItem
                      key={mode}
                      value={mode}
                      data-testid={`onboarding-mode-${mode}`}
                      className="flex min-h-[44px] items-center justify-center gap-1.5 px-2 py-2 text-xs font-semibold"
                    >
                      {mode === "light" ? (
                        <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : mode === "dark" ? (
                        <Moon className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>{t(`appearance.modes.${mode}`)}</span>
                    </RadioGroupItem>
                  ))}
                </RadioGroup>

                <div className="space-y-1.5">
                  <RadioGroup
                    value={currentLayout}
                    onValueChange={(val) =>
                      handleLayoutPick(val as UiLayoutVariant)
                    }
                    aria-label={t("appearance.layoutLabel")}
                    className="grid grid-cols-2 gap-2"
                  >
                    {UI_LAYOUT_VARIANTS.map((variant) => (
                      <RadioGroupItem
                        key={variant}
                        value={variant}
                        data-testid={`onboarding-layout-${variant}`}
                        className="flex min-h-[44px] items-center justify-center gap-1.5 px-2 py-2 text-xs font-semibold"
                      >
                        {variant === "sidebar" ? (
                          <LayoutPanelLeft
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        ) : (
                          <PanelTop
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        )}
                        <span>{t(`appearance.layouts.${variant}`)}</span>
                      </RadioGroupItem>
                    ))}
                  </RadioGroup>
                  <p className="tr-muted text-[11px] md:hidden">
                    {t("onboarding.layoutDesktopHint")}
                  </p>
                </div>
              </div>
            </fieldset>
          ) : null}

          {/* Wizard Navigation Footer */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--tr-border)] pt-4">
            <div>
              {step > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  data-testid="onboarding-prev-step"
                  className="min-h-[44px]"
                  onClick={() =>
                    goToStep(
                      step > 1 ? ((step - 1) as WizardStep) : step,
                      false,
                    )
                  }
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  <span>{t("onboarding.prevStep")}</span>
                </Button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {step < 4 ? (
                <>
                  <Button
                    key="wizard-quick-submit"
                    type="submit"
                    variant={isRevisit ? "primary" : "secondary"}
                    size="md"
                    disabled={isSubmitting}
                    data-testid="onboarding-submit"
                    className="min-h-[44px]"
                  >
                    <span>
                      {isSubmitting
                        ? t("onboarding.submitting")
                        : isRevisit
                          ? t("onboarding.saveSettings")
                          : t("onboarding.finishQuick")}
                    </span>
                  </Button>
                  <Button
                    key="wizard-next"
                    type="button"
                    variant={isRevisit ? "secondary" : "primary"}
                    size="md"
                    data-testid="onboarding-next-step"
                    className="min-h-[44px]"
                    onClick={(e) => {
                      e.preventDefault();
                      goToStep(
                        step < 4 ? ((step + 1) as WizardStep) : step,
                        true,
                      );
                    }}
                  >
                    <span>{t("onboarding.nextStep")}</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </>
              ) : (
                <Button
                  key="wizard-final-submit"
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={isSubmitting}
                  data-testid="onboarding-submit"
                  className="min-h-[48px]"
                >
                  <span>
                    {isSubmitting
                      ? t("onboarding.submitting")
                      : isRevisit
                        ? t("onboarding.saveSettings")
                        : t("onboarding.submit")}
                  </span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={pendingDisable !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDisable(null);
        }}
      >
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="onboarding-disable-dependents-dialog"
        >
          {pendingDisable ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {t("onboarding.moduleDependencies.disableConfirmTitle", {
                    module: t(`modules.${pendingDisable.parentKey}.title`),
                  })}
                </DialogTitle>
                <DialogDescription>
                  {t(
                    "onboarding.moduleDependencies.disableConfirmDescription",
                    {
                      module: t(`modules.${pendingDisable.parentKey}.title`),
                      dependents: pendingDisable.dependents
                        .map((dep) => t(`modules.${dep}.title`))
                        .join(", "),
                    },
                  )}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="onboarding-disable-dependents-cancel"
                  onClick={() => setPendingDisable(null)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  data-testid="onboarding-disable-dependents-confirm"
                  onClick={confirmDisableWithDependents}
                >
                  {t("onboarding.moduleDependencies.disableConfirmAction")}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </form>
  );
}
