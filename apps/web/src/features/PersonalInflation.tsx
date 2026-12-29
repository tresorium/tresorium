import {
  formatRatioPercentExact,
  type PersonalInflationExclusionReason,
  type PersonalInflationSourceKind,
  roundRatio,
  type View,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  formatHumanDateRange,
  MoneyAmount,
  StatePanel,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  ArrowRight,
  ChevronDown,
  Lock,
  Percent,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { formatMinorString } from "./analyticsClient.js";

interface RatioStringDto {
  readonly n: string;
  readonly d: string;
}

interface QtyStringDto {
  readonly atoms: string;
  readonly scale: number;
}

interface PersonalInflationContributionPayload {
  readonly key: string;
  readonly label: string;
  readonly sourceKind: PersonalInflationSourceKind;
  readonly cadence: string | null;
  readonly unit: string;
  readonly currency: string;
  readonly calculationCurrency?: string;
  readonly sourceCurrency?: string;
  readonly basePrice: RatioStringDto;
  readonly currentPrice: RatioStringDto;
  readonly baseQty: QtyStringDto;
  readonly currentQty: QtyStringDto;
  readonly baseSpendMinor: string;
  readonly currentSpendMinor: string;
  readonly priceDeltaMinor: string;
  readonly quantityDeltaMinor: string;
  readonly rate: RatioStringDto;
  readonly shrinkflation?: boolean;
  readonly basePack?: QtyStringDto | null;
  readonly currentPack?: QtyStringDto | null;
  readonly packSizeChangeRatio?: RatioStringDto | null;
}

interface BasketItemPayload {
  readonly id: string;
  readonly receiptItemId: string;
  readonly receiptItemScopeId: string;
  readonly documentId: string;
  readonly documentType: "receipt" | "invoice";
  readonly documentCapturedOn: string | null;
  readonly documentVendorName: string | null;
  readonly receiptItemLabel: string;
  readonly receiptItemQuantityMilli: number;
  readonly receiptItemAmountMinor: string;
  readonly receiptCurrency: string | null;
  readonly productKey: string;
  readonly packAtoms: string;
  readonly packScale: number;
  readonly unit: "g" | "kg" | "ml" | "l" | "piece";
  readonly confirmed: boolean;
  readonly needsReconfirmation?: boolean;
  readonly revision: string;
}

interface BasketPayload {
  readonly exists: boolean;
  readonly basketId: string | null;
  readonly consentGranted: boolean;
  readonly consentGrantedAt: string | null;
  readonly basketVersion: string;
  readonly sharedSummaryOptIn: boolean;
  readonly revision: string;
  readonly items: readonly BasketItemPayload[];
}

interface PersonalInflationExclusionPayload {
  readonly key: string;
  readonly label: string;
  readonly sourceKind: PersonalInflationSourceKind;
  readonly reason: PersonalInflationExclusionReason;
  readonly detail: string | null;
}

interface PersonalInflationSourceRefPayload {
  readonly id: string;
  readonly kind: PersonalInflationSourceKind;
  readonly label: string;
  readonly day: string;
  readonly version: string;
}

interface PersonalInflationPayload {
  readonly level: 1 | 2;
  readonly view: View;
  readonly base: { readonly from: string; readonly to: string };
  readonly current: { readonly from: string; readonly to: string };
  readonly includeTotalChange: boolean;
  readonly report: {
    readonly value: {
      readonly rate: RatioStringDto | null;
      readonly priceDelta: string;
      readonly quantityDelta: string;
      readonly mixDelta: string | null;
      readonly matched: number;
      readonly excluded: number;
    } | null;
    readonly period: { readonly from: string; readonly to: string };
    readonly currency: string;
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly asOf: string;
    readonly version: string;
    readonly assumptions: readonly string[];
  };
  readonly coverage: {
    readonly matchedCount: number;
    readonly excludedCount: number;
    readonly baseMatchedSpendMinor: string;
    readonly currentMatchedSpendMinor: string;
    readonly baseTotalSpendMinor: string | null;
    readonly currentTotalSpendMinor: string | null;
    readonly coverageRatio: RatioStringDto | null;
  };
  readonly contributions: readonly PersonalInflationContributionPayload[];
  readonly exclusions: readonly PersonalInflationExclusionPayload[];
  readonly sources: readonly PersonalInflationSourceRefPayload[];
}

export interface PersonalInflationProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly personalInflationEnabled: boolean;
  readonly receiptsModuleEnabled?: boolean;
  readonly subscriptionsCardsEnabled?: boolean;
  readonly onOpenSetup: () => void;
  readonly onApplyInForecast?: (rate: RatioStringDto) => void;
}

const INPUT_CLASS =
  "tr-input min-h-[40px] w-full rounded-[var(--tr-radius-sm)] px-3 py-2 text-sm";

function formatQtyExact(qty: QtyStringDto): string {
  const atoms = BigInt(qty.atoms);
  if (qty.scale <= 0) return atoms.toString(10);
  const neg = atoms < 0n;
  const abs = neg ? -atoms : atoms;
  const raw = abs.toString(10);
  let dec: string;
  if (raw.length <= qty.scale) {
    dec = `0.${raw.padStart(qty.scale, "0")}`;
  } else {
    const split = raw.length - qty.scale;
    dec = `${raw.slice(0, split)}.${raw.slice(split)}`;
  }
  const trimmed = dec.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  return neg ? `-${trimmed}` : trimmed;
}

function formatRatioAsMoney(
  ratio: RatioStringDto,
  currency: string,
  fmtLocale: string,
): string {
  const minorVal = roundRatio(BigInt(ratio.n), BigInt(ratio.d));
  return formatMinorString(minorVal.toString(10), currency, fmtLocale);
}

function computeYoYRange(monthsCount: 1 | 3): {
  readonly baseFrom: string;
  readonly baseTo: string;
  readonly currentFrom: string;
  readonly currentTo: string;
} {
  const now = new Date();
  const thisMonthIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const fmt = (idx: number): string => {
    const y = Math.floor(idx / 12);
    const m = ((idx % 12) + 12) % 12 + 1;
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`;
  };
  return {
    currentFrom: fmt(thisMonthIdx - monthsCount),
    currentTo: fmt(thisMonthIdx),
    baseFrom: fmt(thisMonthIdx - monthsCount - 12),
    baseTo: fmt(thisMonthIdx - 12),
  };
}

function isAnnualEquivalentYoYPeriod(
  base: { readonly from: string; readonly to: string },
  current: { readonly from: string; readonly to: string },
): boolean {
  const parse = (d: string): readonly [number, number, number] | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    const y = Number.parseInt(d.slice(0, 4), 10);
    const m = Number.parseInt(d.slice(5, 7), 10);
    const day = Number.parseInt(d.slice(8, 10), 10);
    return [y, m, day];
  };
  const isOneYearLater = (a: string, b: string): boolean => {
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return false;
    if (pb[0] !== pa[0] + 1 || pb[1] !== pa[1]) return false;
    if (pb[2] === pa[2]) return true;
    // Allow leap-day boundary Feb 29 -> Feb 28 (or Feb 28 -> Feb 29)
    return pa[1] === 2 && ((pa[2] === 29 && pb[2] === 28) || (pa[2] === 28 && pb[2] === 29));
  };
  return (
    base.from < base.to &&
    current.from < current.to &&
    isOneYearLater(base.from, current.from) &&
    isOneYearLater(base.to, current.to)
  );
}

export function PersonalInflation({
  locale,
  baseCurrency,
  view = "all",
  personalInflationEnabled,
  receiptsModuleEnabled = true,
  subscriptionsCardsEnabled = false,
  onOpenSetup,
  onApplyInForecast,
}: PersonalInflationProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const initialPreset = React.useMemo(() => computeYoYRange(1), []);
  const [baseFrom, setBaseFrom] = React.useState(initialPreset.baseFrom);
  const [baseTo, setBaseTo] = React.useState(initialPreset.baseTo);
  const [currentFrom, setCurrentFrom] = React.useState(
    initialPreset.currentFrom,
  );
  const [currentTo, setCurrentTo] = React.useState(initialPreset.currentTo);
  const [includeTotalChange, setIncludeTotalChange] = React.useState(true);
  const [level, setLevel] = React.useState<1 | 2>(1);

  const [status, setStatus] = React.useState<
    "loading" | "ready" | "disabled" | "receipts_disabled" | "consent_required" | "error"
  >("loading");
  const [data, setData] = React.useState<PersonalInflationPayload | null>(null);
  const [loadedQueryKey, setLoadedQueryKey] = React.useState<string | null>(null);
  const [basket, setBasket] = React.useState<BasketPayload | null>(null);
  const [basketBusy, setBasketBusy] = React.useState(false);
  const [basketError, setBasketError] = React.useState<string | null>(null);

  const inflationSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!personalInflationEnabled) return [];
    const out: TresoSignalId[] = [];
    if (status === "consent_required") {
      out.push("inflation_consent_missing");
    }
    if (status === "ready" && data?.report.value?.rate) {
      const n = Number(data.report.value.rate.n);
      const d = Number(data.report.value.rate.d);
      if (Number.isFinite(n) && Number.isFinite(d) && d > 0 && n / d >= 0.05) {
        out.push("personal_inflation_high");
      }
    }
    return out;
  }, [personalInflationEnabled, status, data]);

  useTresoScreen({
    screenId: "personal_inflation",
    subTab: level === 2 ? "basket" : "categories",
    realSignals: inflationSignals,
    dataState:
      !personalInflationEnabled ||
      status === "disabled" ||
      status === "receipts_disabled"
        ? "disabled"
        : status === "consent_required"
          ? "ready"
          : status,
  });
  const [customDatesOpen, setCustomDatesOpen] = React.useState(false);
  const datesSectionRef = React.useRef<HTMLDivElement | null>(null);
  const handleRevealCustomDates = React.useCallback(() => {
    setCustomDatesOpen(true);
    window.requestAnimationFrame(() => {
      const target = datesSectionRef.current;
      if (!target) return;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      const firstInput = target.querySelector<HTMLInputElement>("input[type='date']");
      firstInput?.focus({ preventScroll: true });
    });
  }, []);
  const [rangeError, setRangeError] = React.useState(false);

  const abortRef = React.useRef<AbortController | null>(null);
  const requestSeqRef = React.useRef(0);
  const basketAbortRef = React.useRef<AbortController | null>(null);
  const basketSeqRef = React.useRef(0);
  const basketMutAbortRef = React.useRef<AbortController | null>(null);
  const basketAccessEpochRef = React.useRef(0);

  const canUsePrivateBasket =
    view !== "ours" && personalInflationEnabled && receiptsModuleEnabled;
  const canUsePrivateBasketRef = React.useRef(canUsePrivateBasket);
  canUsePrivateBasketRef.current = canUsePrivateBasket;

  const makeQueryKey = React.useCallback(
    (p: {
      readonly level: 1 | 2;
      readonly baseFrom: string;
      readonly baseTo: string;
      readonly currentFrom: string;
      readonly currentTo: string;
      readonly includeTotalChange: boolean;
    }) =>
      `${view}|${p.level}|${p.baseFrom}|${p.baseTo}|${p.currentFrom}|${p.currentTo}|${p.includeTotalChange ? "1" : "0"}`,
    [view],
  );

  // Immediately wipe private basket state and abort any in-flight private mutations
  // whenever view or module access changes (including entering shared 'ours' view).
  React.useEffect(() => {
    basketAccessEpochRef.current += 1;
    basketMutAbortRef.current?.abort();
    basketMutAbortRef.current = null;
    if (!canUsePrivateBasket) {
      basketAbortRef.current?.abort();
      basketSeqRef.current += 1;
      setBasket(null);
      setBasketError(null);
      setBasketBusy(false);
    }
    return () => {
      basketAccessEpochRef.current += 1;
      basketMutAbortRef.current?.abort();
      basketMutAbortRef.current = null;
    };
  }, [canUsePrivateBasket, view]);

  const fetchBasket = React.useCallback(
    async (externalSignal?: AbortSignal): Promise<BasketPayload | null> => {
      basketAbortRef.current?.abort();
      const seq = ++basketSeqRef.current;

      if (!canUsePrivateBasket) {
        setBasket(null);
        return null;
      }

      const controller = new AbortController();
      basketAbortRef.current = controller;
      const onExternalAbort = () => controller.abort();
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

      try {
        const res = await fetch("/api/v1/personal-inflation/basket", {
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });
        if (controller.signal.aborted || seq !== basketSeqRef.current) {
          return null;
        }
        if (!res.ok) return null;
        const json = (await res.json()) as BasketPayload;
        if (controller.signal.aborted || seq !== basketSeqRef.current) {
          return null;
        }
        setBasket(json);
        return json;
      } catch {
        return null;
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort);
      }
    },
    [canUsePrivateBasket],
  );

  const fetchInflation = React.useCallback(
    async (params: {
      readonly level: 1 | 2;
      readonly baseFrom: string;
      readonly baseTo: string;
      readonly currentFrom: string;
      readonly currentTo: string;
      readonly includeTotalChange: boolean;
      readonly knownBasket?: BasketPayload | null;
    }) => {
      abortRef.current?.abort();
      const seq = ++requestSeqRef.current;
      const qKey = makeQueryKey(params);

      if (!personalInflationEnabled) {
        setRangeError(false);
        setStatus("disabled");
        setData(null);
        setLoadedQueryKey(null);
        return;
      }

      if (params.level === 2 && !receiptsModuleEnabled) {
        setRangeError(false);
        setStatus("receipts_disabled");
        setData(null);
        setLoadedQueryKey(null);
        return;
      }

      if (
        !params.baseFrom ||
        !params.baseTo ||
        !params.currentFrom ||
        !params.currentTo ||
        params.baseFrom >= params.baseTo ||
        params.currentFrom >= params.currentTo
      ) {
        setRangeError(true);
        return;
      }

      setRangeError(false);
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("loading");
      try {
        // In non-shared views with receipts enabled, check basket consent first
        // on Level 2 to avoid guaranteed 403 console noise when switching tabs
        // (direct API calls still enforce 403 server-side).
        if (params.level === 2 && canUsePrivateBasket) {
          const latestBasket =
            params.knownBasket !== undefined
              ? params.knownBasket
              : await fetchBasket(controller.signal);
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          if (latestBasket && !latestBasket.consentGranted) {
            setStatus("consent_required");
            setData(null);
            setLoadedQueryKey(null);
            return;
          }
        }

        const qs = new URLSearchParams({
          view,
          level: String(params.level),
          baseFrom: params.baseFrom,
          baseTo: params.baseTo,
          currentFrom: params.currentFrom,
          currentTo: params.currentTo,
          includeTotalChange: params.includeTotalChange ? "true" : "false",
        });

        const inflationPromise = fetch(
          `/api/v1/personal-inflation?${qs.toString()}`,
          {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          },
        );
        const basketPromise =
          canUsePrivateBasket && params.level === 1
            ? fetchBasket(controller.signal)
            : Promise.resolve(null);

        const [res] = await Promise.all([inflationPromise, basketPromise]);
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (res.status === 403) {
          const errJson = (await res.json().catch(() => null)) as {
            readonly code?: string;
          } | null;
          if (errJson?.code === "PERSONAL_INFLATION_LEVEL2_CONSENT_REQUIRED") {
            setStatus("consent_required");
            setData(null);
            setLoadedQueryKey(null);
            return;
          }
          if (params.level === 2 && !receiptsModuleEnabled) {
            setStatus("receipts_disabled");
          } else {
            setStatus("disabled");
          }
          setData(null);
          setLoadedQueryKey(null);
          return;
        }
        if (!res.ok) {
          setStatus("error");
          setLoadedQueryKey(null);
          return;
        }
        const json = (await res.json()) as PersonalInflationPayload;
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setData(json);
        setLoadedQueryKey(qKey);
        setStatus("ready");
      } catch {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setStatus("error");
        setLoadedQueryKey(null);
      }
    },
    [
      personalInflationEnabled,
      receiptsModuleEnabled,
      canUsePrivateBasket,
      view,
      fetchBasket,
      makeQueryKey,
    ],
  );

  React.useEffect(() => {
    void fetchInflation({
      level,
      baseFrom,
      baseTo,
      currentFrom,
      currentTo,
      includeTotalChange,
    });
    return () => {
      abortRef.current?.abort();
      basketAbortRef.current?.abort();
    };
  }, [
    fetchInflation,
    level,
    baseFrom,
    baseTo,
    currentFrom,
    currentTo,
    includeTotalChange,
  ]);

  const updateBasketConsent = async (opts: {
    readonly consentGranted: boolean;
    readonly sharedSummaryOptIn?: boolean;
  }) => {
    if (!canUsePrivateBasketRef.current) return;
    basketMutAbortRef.current?.abort();
    const controller = new AbortController();
    basketMutAbortRef.current = controller;
    const epoch = basketAccessEpochRef.current;
    setBasketBusy(true);
    setBasketError(null);
    try {
      const csrfRes = await fetch("/api/security/csrf", {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      if (!csrfRes.ok) throw new Error("CSRF");
      const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      const currentBasket = basket ?? (await fetchBasket(controller.signal));
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      const expectedRevision = currentBasket?.revision ?? "0";
      const res = await fetch("/api/v1/personal-inflation/basket", {
        method: "PUT",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `pi-basket-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          expectedRevision,
          consentGranted: opts.consentGranted,
          ...(opts.sharedSummaryOptIn !== undefined
            ? { sharedSummaryOptIn: opts.sharedSummaryOptIn }
            : {}),
        }),
      });
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      if (!res.ok) {
        setBasketError(t("personalInflation.basketSaveError"));
        return;
      }
      const updated = (await res.json()) as BasketPayload;
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      basketSeqRef.current += 1;
      setBasket(updated);
      await fetchInflation({
        level,
        baseFrom,
        baseTo,
        currentFrom,
        currentTo,
        includeTotalChange,
        knownBasket: updated,
      });
    } catch {
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      setBasketError(t("personalInflation.basketSaveError"));
    } finally {
      if (epoch === basketAccessEpochRef.current) {
        setBasketBusy(false);
      }
    }
  };

  const revokeBasketConsent = async () => {
    if (!canUsePrivateBasketRef.current) return;
    basketMutAbortRef.current?.abort();
    const controller = new AbortController();
    basketMutAbortRef.current = controller;
    const epoch = basketAccessEpochRef.current;
    setBasketBusy(true);
    setBasketError(null);
    try {
      const csrfRes = await fetch("/api/security/csrf", {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      if (!csrfRes.ok) throw new Error("CSRF");
      const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      const res = await fetch("/api/v1/personal-inflation/basket/consent", {
        method: "DELETE",
        credentials: "include",
        signal: controller.signal,
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": `pi-revoke-${crypto.randomUUID()}`,
        },
      });
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      if (!res.ok) {
        setBasketError(t("personalInflation.basketSaveError"));
        return;
      }
      const revoked = (await res.json()) as {
        readonly consentGranted: false;
        readonly sharedSummaryOptIn: false;
        readonly revision: string;
      };
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      basketSeqRef.current += 1;
      const nextRevokedBasket: BasketPayload | null = basket
        ? {
            ...basket,
            consentGranted: false,
            consentGrantedAt: null,
            sharedSummaryOptIn: false,
            revision: revoked.revision,
          }
        : null;
      setBasket(nextRevokedBasket);
      await fetchInflation({
        level,
        baseFrom,
        baseTo,
        currentFrom,
        currentTo,
        includeTotalChange,
        knownBasket: nextRevokedBasket,
      });
    } catch {
      if (
        controller.signal.aborted ||
        epoch !== basketAccessEpochRef.current ||
        !canUsePrivateBasketRef.current
      ) {
        return;
      }
      setBasketError(t("personalInflation.basketSaveError"));
    } finally {
      if (epoch === basketAccessEpochRef.current) {
        setBasketBusy(false);
      }
    }
  };

  const applyPreset = (monthsCount: 1 | 3) => {
    const range = computeYoYRange(monthsCount);
    setBaseFrom(range.baseFrom);
    setBaseTo(range.baseTo);
    setCurrentFrom(range.currentFrom);
    setCurrentTo(range.currentTo);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void fetchInflation({
      level,
      baseFrom,
      baseTo,
      currentFrom,
      currentTo,
      includeTotalChange,
    });
  };

  if (!personalInflationEnabled || status === "disabled") {
    return (
      <StatePanel
        state="empty"
        testId="personal-inflation-disabled"
        title={t("personalInflation.disabledTitle")}
        description={t("personalInflation.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("personalInflation.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  const activeCurrency = data?.report.currency ?? baseCurrency;
  const val = data?.report.value ?? null;
  const rateObj = val?.rate
    ? { n: BigInt(val.rate.n), d: BigInt(val.rate.d) }
    : null;
  const coverageObj = data?.coverage.coverageRatio
    ? {
        n: BigInt(data.coverage.coverageRatio.n),
        d: BigInt(data.coverage.coverageRatio.d),
      }
    : null;
  const currentQueryKey = makeQueryKey({
    level,
    baseFrom,
    baseTo,
    currentFrom,
    currentTo,
    includeTotalChange,
  });
  const queryIsFresh =
    status === "ready" &&
    !rangeError &&
    loadedQueryKey === currentQueryKey &&
    data !== null;
  const isAnnualYoY = isAnnualEquivalentYoYPeriod(
    { from: baseFrom, to: baseTo },
    { from: currentFrom, to: currentTo },
  );
  const canApplyForecast = Boolean(
    queryIsFresh && val?.rate && rateObj && isAnnualYoY,
  );

  return (
    <div className="space-y-6" data-testid="personal-inflation-page">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Percent
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="text-2xl font-bold tracking-tight">
              {t("personalInflation.title")}
            </h1>
            <Badge
              variant="accent"
              data-testid={
                level === 2
                  ? "personal-inflation-level2-badge"
                  : "personal-inflation-level1-badge"
              }
            >
              <ShieldCheck className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {level === 2
                ? t("personalInflation.level2Badge")
                : t("personalInflation.level1Badge")}
            </Badge>
          </div>
          <p className="tr-muted text-sm">
            {t("personalInflation.description")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            value={String(level)}
            onValueChange={(v) => setLevel(v === "2" ? 2 : 1)}
            data-testid="personal-inflation-level-tabs"
          >
            <TabsList aria-label={t("personalInflation.title")}>
              <TabsTrigger
                value="1"
                data-testid="personal-inflation-level-1-btn"
              >
                {t("personalInflation.level1Tab")}
              </TabsTrigger>
              <TabsTrigger
                value="2"
                data-testid="personal-inflation-level-2-btn"
              >
                {t("personalInflation.level2Tab")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {subscriptionsCardsEnabled &&
          val?.rate &&
          onApplyInForecast ? (
            <div className="flex flex-col items-end gap-1">
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!canApplyForecast}
                data-testid="personal-inflation-apply-forecast-btn"
                onClick={() => {
                  if (canApplyForecast && val?.rate) {
                    onApplyInForecast(val.rate);
                  }
                }}
              >
                <span>{t("personalInflation.applyToForecast")}</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              {!isAnnualYoY ? (
                <span
                  className="tr-muted text-[11px]"
                  data-testid="personal-inflation-non-yoy-hint"
                >
                  {t("personalInflation.nonYoYForecastHint")}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-6">
      {/* Period & Mix Controls — below results/empty guide on mobile, above on desktop */}
      <div ref={datesSectionRef} className="order-2 lg:order-1">
      <Card data-testid="personal-inflation-controls-card">
        <CardContent className="pt-5">
          <form
            onSubmit={handleSubmit}
            className="space-y-4"
            data-testid="personal-inflation-controls-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p
                  className="text-xs font-semibold text-[var(--tr-fg)]"
                  data-testid="personal-inflation-period-human"
                >
                  {t("personalInflation.controls.comparingHuman", {
                    current: formatHumanDateRange(
                      currentFrom,
                      currentTo,
                      fmtLocale,
                    ),
                    base: formatHumanDateRange(baseFrom, baseTo, fmtLocale),
                  })}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => applyPreset(1)}
                >
                  {t("personalInflation.controls.presetLastMonthYoY")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => applyPreset(3)}
                >
                  {t("personalInflation.controls.presetLastQuarterYoY")}
                </Button>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={rangeError}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("personalInflation.controls.recalculate")}</span>
                </Button>
              </div>
            </div>

            <Collapsible
              open={customDatesOpen || rangeError}
              onOpenChange={setCustomDatesOpen}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--tr-border)] pt-3">
                <label className="inline-flex items-center gap-2 text-xs font-medium">
                  <Switch
                    checked={includeTotalChange}
                    onCheckedChange={setIncludeTotalChange}
                    data-testid="personal-inflation-include-total-toggle"
                  />
                  <span>
                    {t("personalInflation.controls.includeTotalChange")}
                  </span>
                </label>

                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="personal-inflation-custom-period-toggle"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("personalInflation.controls.customPeriodToggle")}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition-transform ${
                        customDatesOpen || rangeError ? "rotate-180" : ""
                      }`}
                      aria-hidden="true"
                    />
                  </Button>
                </CollapsibleTrigger>
              </div>

              <CollapsibleContent className="pt-3">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label
                      htmlFor="pi-base-from"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("personalInflation.controls.baseFrom")}
                    </label>
                    <input
                      id="pi-base-from"
                      type="date"
                      value={baseFrom}
                      onChange={(e) => setBaseFrom(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pi-base-to"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("personalInflation.controls.baseTo")}
                    </label>
                    <input
                      id="pi-base-to"
                      type="date"
                      value={baseTo}
                      onChange={(e) => setBaseTo(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pi-current-from"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("personalInflation.controls.currentFrom")}
                    </label>
                    <input
                      id="pi-current-from"
                      type="date"
                      value={currentFrom}
                      onChange={(e) => setCurrentFrom(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="pi-current-to"
                      className="mb-1 block text-xs font-medium"
                    >
                      {t("personalInflation.controls.currentTo")}
                    </label>
                    <input
                      id="pi-current-to"
                      type="date"
                      value={currentTo}
                      onChange={(e) => setCurrentTo(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>

            {rangeError ? (
              <p
                className="text-xs text-[var(--tr-danger)]"
                role="alert"
                aria-live="polite"
                data-testid="personal-inflation-range-error"
              >
                {t("personalInflation.controls.invalidRange")}
              </p>
            ) : null}
          </form>
        </CardContent>
      </Card>
      </div>

      <div className="order-1 space-y-6 lg:order-2">

      {status === "receipts_disabled" ? (
        <StatePanel
          state="empty"
          testId="personal-inflation-l2-receipts-disabled"
          title={t("personalInflation.receiptsDisabledLevel2Title")}
          description={t("personalInflation.receiptsDisabledLevel2Description")}
          action={
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" size="sm" onClick={onOpenSetup}>
                {t("personalInflation.enableModuleAction")}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setLevel(1)}>
                {t("personalInflation.level1Tab")}
              </Button>
            </div>
          }
        />
      ) : status === "consent_required" ? (
        <Card data-testid="personal-inflation-l2-consent-card">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Lock
                className="h-4 w-4 text-[var(--tr-fg-muted)]"
                aria-hidden="true"
              />
              <CardTitle>
                {t("personalInflation.level2ConsentRequiredTitle")}
              </CardTitle>
            </div>
            <CardDescription>
              {view === "ours"
                ? t("personalInflation.sharedViewPrivateBasketHidden")
                : t("personalInflation.level2ConsentRequiredDescription")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {basketError ? (
              <p className="text-xs text-[var(--tr-danger)]" role="alert">
                {basketError}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {canUsePrivateBasket ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={basketBusy}
                  data-testid="personal-inflation-grant-consent-btn"
                  onClick={() =>
                    void updateBasketConsent({
                      consentGranted: true,
                      sharedSummaryOptIn: false,
                    })
                  }
                >
                  {t("personalInflation.grantConsentAction")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setLevel(1)}
              >
                {t("personalInflation.level1Tab")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : status === "loading" && !data ? (
        <StatePanel
          state="loading"
          testId="personal-inflation-loading"
          title={t("personalInflation.loadingTitle")}
          description={t("personalInflation.loadingDescription")}
        />
      ) : status === "error" || !data ? (
        <StatePanel
          state="error"
          testId="personal-inflation-error"
          title={t("personalInflation.errorTitle")}
          description={t("personalInflation.errorDescription")}
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() =>
                void fetchInflation({
                  level,
                  baseFrom,
                  baseTo,
                  currentFrom,
                  currentTo,
                  includeTotalChange,
                })
              }
            >
              {t("common.retry")}
            </Button>
          }
        />
      ) : (
        <>
          {/* Headline & Decomposition KPIs — never present missing basket as two 0,00 zł results */}
          {data.coverage.matchedCount === 0 && !rateObj ? (
            <Card data-testid="personal-inflation-empty-basket">
              <CardContent className="space-y-3 pt-5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="tr-heading text-base font-bold">
                    {t("personalInflation.emptyTitle")}
                  </h2>
                  <Badge
                    variant="outline"
                    data-testid="personal-inflation-rate-value"
                  >
                    {t("personalInflation.kpi.rateUnavailable")}
                  </Badge>
                </div>
                <p className="tr-muted text-sm">
                  {t("personalInflation.emptyDescription")}
                </p>
                <p className="tr-muted text-xs tr-tabular">
                  {t("personalInflation.kpi.coverageCounts", {
                    matched: data.coverage.matchedCount,
                    excluded: data.coverage.excludedCount,
                  })}
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="personal-inflation-change-period-cta"
                    onClick={handleRevealCustomDates}
                  >
                    {t("personalInflation.controls.changePeriodCta")}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <Card>
                <CardContent className="pt-4">
                  <p className="tr-muted text-xs font-medium">
                    {t("personalInflation.kpi.rate")}
                  </p>
                  <p
                    className="tr-balance-kpi tr-mono tr-tabular mt-1 text-2xl"
                    data-testid="personal-inflation-rate-value"
                  >
                    {rateObj
                      ? formatRatioPercentExact(rateObj, 2, { signed: true })
                      : t("personalInflation.kpi.rateUnavailable")}
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-4">
                  <p className="tr-muted text-xs font-medium">
                    {t("personalInflation.kpi.priceDelta")}
                  </p>
                  <p
                    className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl"
                    data-testid="personal-inflation-price-delta"
                  >
                    {val ? (
                      <MoneyAmount>
                        {formatMinorString(
                          val.priceDelta,
                          activeCurrency,
                          fmtLocale,
                          { signed: true },
                        )}
                      </MoneyAmount>
                    ) : (
                      "—"
                    )}
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-4">
                  <p className="tr-muted text-xs font-medium">
                    {t("personalInflation.kpi.quantityDelta")}
                  </p>
                  <p
                    className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl"
                    data-testid="personal-inflation-quantity-delta"
                  >
                    {val ? (
                      <MoneyAmount>
                        {formatMinorString(
                          val.quantityDelta,
                          activeCurrency,
                          fmtLocale,
                          { signed: true },
                        )}
                      </MoneyAmount>
                    ) : (
                      "—"
                    )}
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-4">
                  <p className="tr-muted text-xs font-medium">
                    {t("personalInflation.kpi.mixDelta")}
                  </p>
                  <p
                    className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl"
                    data-testid="personal-inflation-mix-delta"
                  >
                    {val?.mixDelta !== null && val?.mixDelta !== undefined ? (
                      <MoneyAmount>
                        {formatMinorString(
                          val.mixDelta,
                          activeCurrency,
                          fmtLocale,
                          { signed: true },
                        )}
                      </MoneyAmount>
                    ) : (
                      t("personalInflation.kpi.mixUnavailable")
                    )}
                  </p>
                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-4">
                  <p className="tr-muted text-xs font-medium">
                    {t("personalInflation.kpi.coverage")}
                  </p>
                  <p className="tr-balance-kpi tr-mono tr-tabular mt-1 text-xl">
                    {coverageObj ? formatRatioPercentExact(coverageObj, 1) : "—"}
                  </p>
                  <p className="tr-muted mt-1 text-xs">
                    {t("personalInflation.kpi.coverageCounts", {
                      matched: data.coverage.matchedCount,
                      excluded: data.coverage.excludedCount,
                    })}
                  </p>
                </CardContent>
              </Card>
            </div>
          )}

          {/* Matched Contributions */}
          <Card data-testid="personal-inflation-contributions-card">
            <CardHeader>
              <CardTitle>{t("personalInflation.contributions.title")}</CardTitle>
              <CardDescription>
                {t("personalInflation.contributions.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              {data.contributions.length === 0 ? (
                <p className="tr-muted text-sm">
                  {t("personalInflation.contributions.empty")}
                </p>
              ) : (
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.item")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.source")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.qty")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.basePrice")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.currentPrice")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.rate")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.priceDelta")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.contributions.quantityDelta")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.contributions.map((item) => (
                      <tr
                        key={item.key}
                        className="border-b border-[var(--tr-border)] last:border-b-0"
                      >
                        <td className="px-2 py-2 font-medium">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span>{item.label}</span>
                            {item.shrinkflation ? (
                              <Badge
                                variant="warn"
                                data-testid="personal-inflation-shrinkflation-badge"
                              >
                                {t("personalInflation.shrinkflationBadge")}
                              </Badge>
                            ) : null}
                          </div>
                          {item.shrinkflation &&
                          item.basePack &&
                          item.currentPack ? (
                            <div className="tr-muted tr-mono text-[11px]">
                              {t("personalInflation.shrinkflationPackChange", {
                                base: formatQtyExact(item.basePack),
                                current: formatQtyExact(item.currentPack),
                                unit: t(`personalInflation.units.${item.unit}`, {
                                  defaultValue: item.unit,
                                }),
                              })}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline">
                              {t(
                                `personalInflation.sources.kinds.${item.sourceKind}`,
                              )}
                            </Badge>
                            {item.sourceCurrency &&
                            item.sourceCurrency !==
                              (item.calculationCurrency ?? activeCurrency) ? (
                              <Badge variant="outline">
                                {item.sourceCurrency} →{" "}
                                {item.calculationCurrency ?? activeCurrency}
                              </Badge>
                            ) : null}
                          </div>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2">
                          {formatQtyExact(item.baseQty)} →{" "}
                          {formatQtyExact(item.currentQty)}{" "}
                          {t(`personalInflation.units.${item.unit}`, {
                            defaultValue: item.unit,
                          })}
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2">
                          <MoneyAmount>
                            {formatRatioAsMoney(
                              item.basePrice,
                              item.calculationCurrency ?? activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2">
                          <MoneyAmount>
                            {formatRatioAsMoney(
                              item.currentPrice,
                              item.calculationCurrency ?? activeCurrency,
                              fmtLocale,
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2 font-semibold">
                          {formatRatioPercentExact(
                            {
                              n: BigInt(item.rate.n),
                              d: BigInt(item.rate.d),
                            },
                            2,
                            { signed: true },
                          )}
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2">
                          <MoneyAmount>
                            {formatMinorString(
                              item.priceDeltaMinor,
                              item.calculationCurrency ?? activeCurrency,
                              fmtLocale,
                              { signed: true },
                            )}
                          </MoneyAmount>
                        </td>
                        <td className="tr-mono tr-tabular px-2 py-2">
                          <MoneyAmount>
                            {formatMinorString(
                              item.quantityDeltaMinor,
                              item.calculationCurrency ?? activeCurrency,
                              fmtLocale,
                              { signed: true },
                            )}
                          </MoneyAmount>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>

          {/* Exclusions */}
          <Card data-testid="personal-inflation-exclusions-card">
            <CardHeader>
              <CardTitle>{t("personalInflation.exclusions.title")}</CardTitle>
              <CardDescription>
                {t("personalInflation.exclusions.description")}
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              {data.exclusions.length === 0 ? (
                <p className="tr-muted text-sm">
                  {t("personalInflation.exclusions.empty")}
                </p>
              ) : (
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.exclusions.item")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.exclusions.source")}
                      </th>
                      <th className="px-2 py-2 font-semibold">
                        {t("personalInflation.exclusions.reason")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.exclusions.map((ex) => (
                      <tr
                        key={`${ex.key}:${ex.reason}`}
                        className="border-b border-[var(--tr-border)] last:border-b-0"
                      >
                        <td className="px-2 py-2 font-medium">{ex.label}</td>
                        <td className="px-2 py-2">
                          <Badge variant="outline">
                            {t(
                              `personalInflation.sources.kinds.${ex.sourceKind}`,
                            )}
                          </Badge>
                        </td>
                        <td className="px-2 py-2">
                          <Badge variant="warn">
                            {t(
                              `personalInflation.exclusions.reasons.${ex.reason}`,
                            )}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>

          {/* Sources + Level 2 Locked Notice */}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card data-testid="personal-inflation-sources-card">
              <CardHeader>
                <CardTitle>{t("personalInflation.sources.title")}</CardTitle>
                <CardDescription>
                  {t("personalInflation.sources.description")}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {data.sources.length === 0 ? (
                  <p className="tr-muted text-sm">
                    {t("personalInflation.sources.empty")}
                  </p>
                ) : (
                  <ul className="divide-y divide-[var(--tr-border)] text-xs">
                    {data.sources.map((src) => (
                      <li
                        key={`${src.id}:${src.day}:${src.version}`}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0">
                          <span className="font-medium">{src.label}</span>
                          <span className="tr-muted tr-mono ml-2 text-[11px]">
                            {src.id}
                          </span>
                        </div>
                        <span className="tr-muted tr-mono shrink-0">
                          {src.day} · v{src.version}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            {canUsePrivateBasket ? (
              <Card data-testid="personal-inflation-basket-card">
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck
                        className="h-4 w-4 text-[var(--tr-accent)]"
                        aria-hidden="true"
                      />
                      <CardTitle className="text-base">
                        {t("personalInflation.level2Title")}
                      </CardTitle>
                    </div>
                    <Badge
                      variant={basket?.consentGranted ? "accent" : "outline"}
                      data-testid="personal-inflation-consent-badge"
                    >
                      {basket?.consentGranted
                        ? t("personalInflation.consentGrantedLabel", {
                            version: basket.basketVersion,
                          })
                        : basket?.exists
                          ? t("personalInflation.consentRevokedLabel")
                          : t("personalInflation.consentNotGrantedLabel")}
                    </Badge>
                  </div>
                  <CardDescription>
                    {t("personalInflation.level2Description")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {basketError ? (
                    <p className="text-xs text-[var(--tr-danger)]" role="alert">
                      {basketError}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    {basket?.consentGranted ? (
                      <>
                        <label className="inline-flex items-center gap-2 text-xs font-medium">
                          <Switch
                            checked={basket.sharedSummaryOptIn}
                            disabled={basketBusy}
                            data-testid="personal-inflation-shared-optin-toggle"
                            onCheckedChange={(checked) =>
                              void updateBasketConsent({
                                consentGranted: true,
                                sharedSummaryOptIn: checked,
                              })
                            }
                          />
                          <span>
                            {t("personalInflation.sharedSummaryOptInLabel")}
                          </span>
                        </label>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={basketBusy}
                          data-testid="personal-inflation-revoke-consent-btn"
                          onClick={() => void revokeBasketConsent()}
                        >
                          {t("personalInflation.revokeConsentAction")}
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={basketBusy}
                        data-testid="personal-inflation-grant-consent-btn"
                        onClick={() =>
                          void updateBasketConsent({
                            consentGranted: true,
                            sharedSummaryOptIn: false,
                          })
                        }
                      >
                        {t("personalInflation.grantConsentAction")}
                      </Button>
                    )}
                  </div>
                  <p className="tr-muted text-[11px]">
                    {t("personalInflation.sharedSummaryOptInHint")}
                  </p>

                  {basket && basket.items.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-[var(--tr-border)] text-[var(--tr-fg-muted)]">
                            <th className="px-2 py-1.5 font-semibold">
                              {t("personalInflation.basketColProduct")}
                            </th>
                            <th className="px-2 py-1.5 font-semibold">
                              {t("personalInflation.basketColReceipt")}
                            </th>
                            <th className="px-2 py-1.5 font-semibold">
                              {t("personalInflation.basketColPack")}
                            </th>
                            <th className="px-2 py-1.5 font-semibold">
                              {t("personalInflation.basketColStatus")}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {basket.items.map((bi) => (
                            <tr
                              key={bi.id}
                              className="border-b border-[var(--tr-border)] last:border-b-0"
                            >
                              <td className="px-2 py-1.5 font-medium">
                                {bi.productKey}
                              </td>
                              <td className="px-2 py-1.5">
                                {bi.receiptItemLabel}
                              </td>
                              <td className="tr-mono tr-tabular px-2 py-1.5">
                                {formatQtyExact({
                                  atoms: bi.packAtoms,
                                  scale: bi.packScale,
                                })}{" "}
                                {t(`personalInflation.units.${bi.unit}`, {
                                  defaultValue: bi.unit,
                                })}
                              </td>
                              <td className="px-2 py-1.5">
                                <Badge
                                  variant={
                                    bi.needsReconfirmation
                                      ? "warn"
                                      : bi.confirmed
                                        ? "accent"
                                        : "outline"
                                  }
                                >
                                  {bi.needsReconfirmation
                                    ? t("personalInflation.basketNeedsReconfirm")
                                    : bi.confirmed
                                      ? t("personalInflation.basketConfirmed")
                                      : t("personalInflation.basketUnconfirmed")}
                                </Badge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="tr-muted text-xs">
                      {t("personalInflation.basketEmpty")}
                    </p>
                  )}
                </CardContent>
              </Card>
            ) : (
              <Card data-testid="personal-inflation-basket-hidden-card">
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <Lock
                      className="h-4 w-4 text-[var(--tr-fg-muted)]"
                      aria-hidden="true"
                    />
                    <CardTitle className="text-base">
                      {t("personalInflation.level2Title")}
                    </CardTitle>
                  </div>
                  <CardDescription>
                    {view === "ours"
                      ? t("personalInflation.sharedViewPrivateBasketHidden")
                      : t("personalInflation.receiptsDisabledLevel2Description")}
                  </CardDescription>
                </CardHeader>
              </Card>
            )}
          </div>
        </>
      )}
      </div>
      </div>
    </div>
  );
}
