import type { View, Visibility } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CheckCircle2,
  Package,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

export type RulePackApplyMode = "install" | "upgrade" | "disable" | "undo";

export interface RulePackCategoryMappingItem {
  readonly categoryKey: string;
  readonly suggestedName: string;
  readonly existingCategoryId: string | null;
  readonly mappedCategoryId: string | null;
  readonly action: "mapped" | "create" | "missing";
}

export interface RulePackPreviewDto {
  readonly packId: string;
  readonly packVersion: string;
  readonly country: string;
  readonly visibility: Visibility;
  readonly mode: RulePackApplyMode;
  readonly installedVersion: string | null;
  readonly status: "not_installed" | "active" | "disabled" | "partial";
  readonly trial: {
    readonly eligible: number;
    readonly matched: number;
    readonly remaining: number;
  };
  readonly diff: {
    readonly toAdd: number;
    readonly toUpdate: number;
    readonly toKeep: number;
    readonly toKeepDetached: number;
    readonly toDisable: number;
    readonly undoableTransactions: number;
    readonly protectedTransactions: number;
  };
  readonly categories: readonly RulePackCategoryMappingItem[];
  readonly missingCategoryKeys: readonly string[];
}

export interface RulePackApplyResponseDto {
  readonly packId: string;
  readonly packVersion: string;
  readonly mode: RulePackApplyMode;
  readonly visibility: Visibility;
  readonly added: number;
  readonly updated: number;
  readonly kept: number;
  readonly disabled: number;
  readonly undone: number;
  readonly categorized: number;
}

export interface RulePackCategoryOption {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly visibility: Visibility;
  readonly archivedAt: string | null;
}

export interface RulePackProps {
  readonly context: "onboarding" | "import" | "rules";
  readonly packId?: string;
  readonly locale?: UiLocaleId;
  readonly view?: View;
  readonly visibility?: Visibility;
  readonly batchId?: string | null;
  readonly categories?: readonly RulePackCategoryOption[];
  /** Controlled opt-in checkbox state for Onboarding (MUST default to false / unchecked). */
  readonly selected?: boolean;
  readonly onSelectedChange?: (checked: boolean) => void;
  readonly onApplied?: (result: RulePackApplyResponseDto) => void;
  /**
   * Optional pre-resolved availability from `/api/v1/preferences`.
   * When omitted in non-onboarding contexts, RulePack queries `/api/v1/preferences`
   * on mount and hides itself if `country_packs` is disabled or `packId` is not available.
   */
  readonly available?: boolean;
}

export interface RulePackPreferencesGate {
  readonly enabledModules?: readonly string[];
  readonly availableRulePacks?: readonly {
    readonly id: string;
    readonly version: string;
  }[];
}

export function isRulePackAvailableInPreferences(
  prefs: RulePackPreferencesGate | null | undefined,
  packId: string = DEFAULT_PACK_ID,
): boolean {
  if (!prefs) return false;
  if (
    !Array.isArray(prefs.enabledModules) ||
    !prefs.enabledModules.includes("country_packs")
  ) {
    return false;
  }
  if (!Array.isArray(prefs.availableRulePacks)) {
    return false;
  }
  return prefs.availableRulePacks.some((pack) => pack.id === packId);
}

const DEFAULT_PACK_ID = "pl-merchants";
const UNMAPPED_OPTION = "__unmapped__";

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: unknown };
  if (typeof data.csrfToken !== "string" || data.csrfToken.length === 0) {
    throw new Error("CSRF_MISSING");
  }
  return data.csrfToken;
}

export async function applyStarterRulePackRequest(params: {
  readonly packId?: string;
  readonly mode: RulePackApplyMode;
  readonly visibility?: Visibility;
  readonly expectedVersion?: string;
  readonly categoryMap?: Readonly<Record<string, string>>;
  readonly createMissingCategories?: boolean;
  readonly locale?: UiLocaleId;
  readonly confirmUndo?: boolean;
  readonly applyToUncategorized?: boolean;
}): Promise<RulePackApplyResponseDto> {
  const csrfToken = await fetchCsrfToken();
  const packId = params.packId ?? DEFAULT_PACK_ID;
  const payload: Record<string, unknown> = {
    mode: params.mode,
    visibility: params.visibility ?? "shared",
  };
  if (params.expectedVersion !== undefined) {
    payload.expectedVersion = params.expectedVersion;
  }
  if (
    params.categoryMap !== undefined &&
    Object.keys(params.categoryMap).length > 0
  ) {
    payload.categoryMap = params.categoryMap;
  }
  if (params.createMissingCategories !== undefined) {
    payload.createMissingCategories = params.createMissingCategories;
  }
  if (params.locale !== undefined) {
    payload.locale = params.locale;
  }
  if (params.confirmUndo !== undefined) {
    payload.confirmUndo = params.confirmUndo;
  }
  if (params.applyToUncategorized !== undefined) {
    payload.applyToUncategorized = params.applyToUncategorized;
  }

  const res = await fetch(
    `/api/v1/rule-packs/${encodeURIComponent(packId)}/apply`,
    {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey(`rulepack-${params.mode}`),
      },
      body: JSON.stringify(payload),
    },
  );

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof data.code === "string" ? data.code : `HTTP_${res.status}`;
    const err = new Error(code) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return data as unknown as RulePackApplyResponseDto;
}

export function RulePack({
  context,
  packId = DEFAULT_PACK_ID,
  locale = "pl",
  view = "all",
  visibility,
  batchId = null,
  categories,
  selected = false,
  onSelectedChange,
  onApplied,
  available,
}: RulePackProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const checkboxId = React.useId();
  const createMissingId = React.useId();
  const applyExistingId = React.useId();

  const resolvedVisibility: Visibility =
    visibility ?? (view === "mine" ? "private" : "shared");

  // Always starts unchecked by default so users opt in consciously
  const [optInChecked, setOptInChecked] = React.useState(false);
  const [preview, setPreview] = React.useState<RulePackPreviewDto | null>(null);
  const [fetchedCategories, setFetchedCategories] = React.useState<
    RulePackCategoryOption[]
  >([]);
  const [categoryMap, setCategoryMap] = React.useState<Record<string, string>>(
    {},
  );
  const [createMissingConfirmed, setCreateMissingConfirmed] =
    React.useState(false);
  const [applyToUncategorized, setApplyToUncategorized] = React.useState(false);
  const [previewing, setPreviewing] = React.useState(false);
  const [applying, setApplying] = React.useState(false);
  const [moduleHidden, setModuleHidden] = React.useState(false);
  const [availability, setAvailability] = React.useState<
    "checking" | "available" | "hidden"
  >(() =>
    context === "onboarding"
      ? "available"
      : available === true
        ? "available"
        : available === false
          ? "hidden"
          : "checking",
  );
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(
    null,
  );
  const [undoDialogOpen, setUndoDialogOpen] = React.useState(false);

  React.useEffect(() => {
    if (context === "onboarding") {
      setAvailability("available");
      return;
    }
    if (available !== undefined) {
      setAvailability(available ? "available" : "hidden");
      return;
    }

    const controller = new AbortController();
    setAvailability("checking");
    void fetch("/api/v1/preferences", {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setAvailability("hidden");
          return;
        }
        const body = (await res
          .json()
          .catch(() => null)) as RulePackPreferencesGate | null;
        if (controller.signal.aborted) return;
        setAvailability(
          isRulePackAvailableInPreferences(body, packId)
            ? "available"
            : "hidden",
        );
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setAvailability("hidden");
      });

    return () => controller.abort();
  }, [available, context, packId]);

  const effectiveCategories = categories ?? fetchedCategories;
  const scopeExpenseCategories = React.useMemo(
    () =>
      effectiveCategories.filter(
        (c) =>
          c.archivedAt === null &&
          c.kind === "expense" &&
          c.visibility === resolvedVisibility,
      ),
    [effectiveCategories, resolvedVisibility],
  );

  const mapError = React.useCallback(
    (status: number | undefined, code: string | undefined): string => {
      if (code === "MODULE_DISABLED") {
        setModuleHidden(true);
        return t("day0.rulePack.errors.moduleDisabled");
      }
      if (status === 403) return t("day0.rulePack.errors.forbidden");
      if (status === 404) return t("day0.rulePack.errors.notFound");
      if (code === "CATEGORY_MAPPING_REQUIRED") {
        return t("day0.rulePack.errors.mappingRequired");
      }
      if (code === "UNDO_CONFIRMATION_REQUIRED") {
        return t("day0.rulePack.errors.undoConfirmRequired");
      }
      if (code === "PACK_VERSION_MISMATCH") {
        return t("day0.rulePack.errors.versionMismatch");
      }
      return t("day0.rulePack.errors.generic");
    },
    [t],
  );

  const runPreview = React.useCallback(
    async (overrides?: {
      readonly categoryMap?: Record<string, string>;
      readonly createMissingCategories?: boolean;
      readonly mode?: RulePackApplyMode;
    }) => {
      setPreviewing(true);
      setErrorMessage(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const activeMap = overrides?.categoryMap ?? categoryMap;
        const payload: Record<string, unknown> = {
          visibility: resolvedVisibility,
          createMissingCategories:
            overrides?.createMissingCategories ?? createMissingConfirmed,
          locale,
        };
        if (overrides?.mode !== undefined) {
          payload.mode = overrides.mode;
        }
        if (batchId) {
          payload.batchId = batchId;
        }
        if (Object.keys(activeMap).length > 0) {
          payload.categoryMap = activeMap;
        }

        const previewReq = fetch(
          `/api/v1/rule-packs/${encodeURIComponent(packId)}/preview`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrfToken,
            },
            body: JSON.stringify(payload),
          },
        );
        const categoriesReq =
          categories === undefined
            ? fetch(
                `/api/v1/categories?${new URLSearchParams({ view }).toString()}`,
                { credentials: "include" },
              )
            : null;
        const [res, catRes] = await Promise.all([previewReq, categoriesReq]);
        if (catRes?.ok) {
          const catBody = (await catRes.json().catch(() => null)) as {
            categories?: RulePackCategoryOption[];
          } | null;
          if (Array.isArray(catBody?.categories)) {
            setFetchedCategories(catBody.categories);
          }
        }
        const body = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!res.ok) {
          const code =
            typeof body.code === "string" ? body.code : `HTTP_${res.status}`;
          setErrorMessage(mapError(res.status, code));
          return;
        }
        setModuleHidden(false);
        setPreview(body as unknown as RulePackPreviewDto);
      } catch {
        setErrorMessage(t("day0.rulePack.errors.network"));
      } finally {
        setPreviewing(false);
      }
    },
    [
      batchId,
      categories,
      categoryMap,
      createMissingConfirmed,
      locale,
      mapError,
      packId,
      resolvedVisibility,
      t,
      view,
    ],
  );

  // Onboarding: strictly opt-in checkbox (unchecked by default), zero eager mutation
  if (context === "onboarding") {
    return (
      <div
        data-testid="onboarding-rule-pack-optin"
        className="tr-surface-subtle rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] p-4 space-y-2"
      >
        <label
          htmlFor={checkboxId}
          className="flex cursor-pointer items-start gap-3"
        >
          <input
            id={checkboxId}
            type="checkbox"
            checked={Boolean(selected)}
            onChange={(e) => onSelectedChange?.(e.target.checked)}
            data-testid="rule-pack-optin-checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
          />
          <span className="min-w-0 space-y-1">
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              <span>{t("day0.rulePack.optInLabel")}</span>
              <Badge variant="outline" className="text-[10px]">
                {packId}
              </Badge>
            </span>
            <span className="tr-muted block text-xs leading-relaxed">
              {t("day0.rulePack.optInHint")}
            </span>
          </span>
        </label>
      </div>
    );
  }

  if (moduleHidden || availability !== "available") {
    return null;
  }

  const handleToggleOptIn = (checked: boolean) => {
    setOptInChecked(checked);
    setSuccessMessage(null);
    setErrorMessage(null);
    if (checked && preview === null && !previewing) {
      void runPreview();
    }
  };

  const handleApply = async (mode: RulePackApplyMode, confirmUndo = false) => {
    if (applying) return;
    setApplying(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const result = await applyStarterRulePackRequest({
        packId,
        mode,
        visibility: resolvedVisibility,
        ...(preview?.packVersion
          ? { expectedVersion: preview.packVersion }
          : {}),
        categoryMap,
        createMissingCategories: createMissingConfirmed,
        locale,
        confirmUndo,
        applyToUncategorized:
          (mode === "install" || mode === "upgrade") && applyToUncategorized,
      });
      setUndoDialogOpen(false);
      setSuccessMessage(
        t("day0.rulePack.applySuccess", {
          added: result.added,
          kept: result.kept,
          undone: result.undone,
        }),
      );
      onApplied?.(result);
      await runPreview();
    } catch (err) {
      const typed = err as { status?: number; code?: string };
      setErrorMessage(mapError(typed.status, typed.code));
    } finally {
      setApplying(false);
    }
  };

  const missingCount = preview?.missingCategoryKeys.length ?? 0;
  const unmappedCreateCount =
    preview?.categories.filter(
      (c) => c.action === "missing" || c.action === "create",
    ).length ?? 0;
  const isInstalled =
    preview !== null && preview.installedVersion !== null;
  const hasUpgradeAvailable =
    preview !== null &&
    preview.installedVersion !== null &&
    preview.installedVersion !== preview.packVersion;
  const canInstallOrUpgrade =
    preview !== null &&
    (missingCount === 0 || createMissingConfirmed) &&
    !applying;

  return (
    <Card data-testid={`rule-pack-card-${context}`}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Package
              className="h-4 w-4 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <CardTitle className="text-base">
              {t("day0.rulePack.title")}
            </CardTitle>
            {preview ? (
              <Badge variant="outline" className="tr-mono text-[11px]">
                {t("day0.rulePack.versionBadge", {
                  version: preview.packVersion,
                })}
              </Badge>
            ) : null}
            {preview ? (
              <Badge
                variant={preview.status === "active" ? "accent" : "default"}
                className="text-[11px]"
              >
                {t(`day0.rulePack.status.${preview.status}`)}
              </Badge>
            ) : null}
          </div>
          {preview?.installedVersion ? (
            <span className="tr-muted tr-mono text-xs">
              {t("day0.rulePack.installedVersionBadge", {
                version: preview.installedVersion,
              })}
            </span>
          ) : null}
        </div>
        <CardDescription>{t("day0.rulePack.description")}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <label
          htmlFor={checkboxId}
          className="flex cursor-pointer items-start gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
        >
          <input
            id={checkboxId}
            type="checkbox"
            checked={optInChecked}
            onChange={(e) => handleToggleOptIn(e.target.checked)}
            data-testid={`rule-pack-optin-${context}`}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
          />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-sm font-semibold">
              {t("day0.rulePack.optInLabel")}
            </span>
            <span className="tr-muted block text-xs leading-relaxed">
              {t("day0.rulePack.optInHint")}
            </span>
          </span>
        </label>

        {errorMessage ? (
          <div
            role="alert"
            data-testid="rule-pack-error"
            className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {successMessage ? (
          <div
            role="status"
            data-testid="rule-pack-success"
            className="flex items-center gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)] px-3.5 py-2.5 text-xs font-medium"
          >
            <CheckCircle2
              className="h-4 w-4 shrink-0 text-[var(--tr-success)]"
              aria-hidden="true"
            />
            <span>{successMessage}</span>
          </div>
        ) : null}

        {optInChecked || preview !== null ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={previewing || applying}
                onClick={() => void runPreview()}
                data-testid="rule-pack-preview-button"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${previewing ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {previewing
                    ? t("day0.rulePack.previewing")
                    : t("day0.rulePack.previewButton")}
                </span>
              </Button>
            </div>

            {preview ? (
              <div className="space-y-4">
                {/* Real trial match summary */}
                <div
                  data-testid="rule-pack-trial-summary"
                  className="tr-surface-subtle rounded-[var(--tr-radius-sm)] p-3 text-xs space-y-1.5"
                >
                  <p className="flex items-center gap-1.5 font-semibold">
                    <Sparkles
                      className="h-3.5 w-3.5 text-[var(--tr-accent)]"
                      aria-hidden="true"
                    />
                    <span className="tr-tabular">
                      {preview.trial.eligible > 0
                        ? t("day0.rulePack.trialSummary", {
                            matched: preview.trial.matched,
                            eligible: preview.trial.eligible,
                            remaining: preview.trial.remaining,
                          })
                        : t("day0.rulePack.trialNoRows")}
                    </span>
                  </p>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Badge variant="accent" className="tr-tabular text-[11px]">
                      {t("day0.rulePack.diffAdd", { count: preview.diff.toAdd })}
                    </Badge>
                    <Badge variant="default" className="tr-tabular text-[11px]">
                      {t("day0.rulePack.diffUpdate", {
                        count: preview.diff.toUpdate,
                      })}
                    </Badge>
                    <Badge variant="outline" className="tr-tabular text-[11px]">
                      {t("day0.rulePack.diffKeepDetached", {
                        count: preview.diff.toKeepDetached,
                      })}
                    </Badge>
                    {preview.diff.toDisable > 0 ? (
                      <Badge variant="warn" className="tr-tabular text-[11px]">
                        {t("day0.rulePack.diffDisable", {
                          count: preview.diff.toDisable,
                        })}
                      </Badge>
                    ) : null}
                  </div>
                </div>

                {/* Explicit category mapping or confirmed creation */}
                {preview.categories.length > 0 ? (
                  <div className="space-y-2">
                    <div>
                      <p className="text-xs font-bold">
                        {t("day0.rulePack.categoriesTitle")}
                      </p>
                      <p className="tr-muted text-[11px]">
                        {t("day0.rulePack.categoriesHint")}
                      </p>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {preview.categories.map((cat) => {
                        const selectedId =
                          categoryMap[cat.categoryKey] ??
                          cat.mappedCategoryId ??
                          UNMAPPED_OPTION;
                        return (
                          <div
                            key={cat.categoryKey}
                            className="flex flex-col gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-2.5 text-xs"
                          >
                            <span className="font-semibold">
                              {cat.suggestedName}
                            </span>
                            <Select
                              value={selectedId}
                              onValueChange={(val) => {
                                const nextMap = { ...categoryMap };
                                if (val === UNMAPPED_OPTION) {
                                  delete nextMap[cat.categoryKey];
                                } else {
                                  nextMap[cat.categoryKey] = val;
                                }
                                setCategoryMap(nextMap);
                                void runPreview({ categoryMap: nextMap });
                              }}
                            >
                              <SelectTrigger className="h-8 text-xs">
                                <SelectValue
                                  placeholder={t(
                                    "day0.rulePack.categorySelectPlaceholder",
                                  )}
                                />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  <SelectItem value={UNMAPPED_OPTION}>
                                    {t("day0.rulePack.categoryMissingOption", {
                                      name: cat.suggestedName,
                                    })}
                                  </SelectItem>
                                  {scopeExpenseCategories.map((opt) => (
                                    <SelectItem key={opt.id} value={opt.id}>
                                      {opt.name}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {unmappedCreateCount > 0 ? (
                  <label
                    htmlFor={createMissingId}
                    className="flex cursor-pointer items-center gap-2 text-xs font-medium"
                  >
                    <input
                      id={createMissingId}
                      type="checkbox"
                      checked={createMissingConfirmed}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setCreateMissingConfirmed(next);
                        void runPreview({ createMissingCategories: next });
                      }}
                      data-testid="rule-pack-create-missing-checkbox"
                      className="h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
                    />
                    <span>
                      {t("day0.rulePack.createMissingCheckbox", {
                        count: unmappedCreateCount,
                      })}
                    </span>
                  </label>
                ) : null}

                {context === "rules" && preview.trial.matched > 0 ? (
                  <label
                    htmlFor={applyExistingId}
                    className="flex cursor-pointer items-center gap-2 text-xs font-medium"
                  >
                    <input
                      id={applyExistingId}
                      type="checkbox"
                      checked={applyToUncategorized}
                      onChange={(e) =>
                        setApplyToUncategorized(e.target.checked)
                      }
                      data-testid="rule-pack-apply-existing-checkbox"
                      className="h-4 w-4 shrink-0 accent-[var(--tr-accent)]"
                    />
                    <span>{t("day0.rulePack.applyToUncategorizedCheckbox")}</span>
                  </label>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  {hasUpgradeAvailable ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={!canInstallOrUpgrade}
                      onClick={() => void handleApply("upgrade")}
                      data-testid="rule-pack-upgrade-button"
                    >
                      <span>
                        {applying
                          ? t("day0.rulePack.applying")
                          : t("day0.rulePack.upgradeButton")}
                      </span>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={!canInstallOrUpgrade}
                      onClick={() => void handleApply("install")}
                      data-testid="rule-pack-install-button"
                    >
                      <span>
                        {applying
                          ? t("day0.rulePack.applying")
                          : t("day0.rulePack.installButton")}
                      </span>
                    </Button>
                  )}

                  {isInstalled && context === "rules" ? (
                    <>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={applying}
                        onClick={() => void handleApply("disable")}
                        data-testid="rule-pack-disable-button"
                      >
                        <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("day0.rulePack.disableButton")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={applying}
                        onClick={() => setUndoDialogOpen(true)}
                        data-testid="rule-pack-undo-button"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("day0.rulePack.undoButton")}</span>
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>

      <Dialog open={undoDialogOpen} onOpenChange={setUndoDialogOpen}>
        <DialogContent
          closeLabel={t("common.close")}
          data-testid="rule-pack-undo-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t("day0.rulePack.undoConfirmTitle")}</DialogTitle>
            <DialogDescription>
              {t("day0.rulePack.undoConfirmDescription", {
                undoable: preview?.diff.undoableTransactions ?? 0,
                protected: preview?.diff.protectedTransactions ?? 0,
                packId: preview?.packId ?? packId,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setUndoDialogOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={applying}
              onClick={() => void handleApply("undo", true)}
              data-testid="rule-pack-undo-confirm-button"
            >
              {t("day0.rulePack.undoConfirmAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
