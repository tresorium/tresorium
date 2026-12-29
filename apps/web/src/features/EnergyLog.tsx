import {
  type EnergyCarrier,
  MAX_ENERGY_QUANTITY_SCALE,
  roundRatio,
} from "@tresorium/core";
import {
  Badge,
  Button,
  ConfirmDestructiveDialog,
  formatMoney,
  getLocaleDecimalSeparator,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  Fuel,
  Pencil,
  Plus,
  Trash2,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { extractApiErrorCode } from "./metalsChartUtils.js";
import {
  type AssetHttpMethod,
  buildAssetRequestHeaders,
} from "./propertyClient.js";

export interface EnergyCostPartOption {
  readonly id: string;
  readonly transactionId: string;
  readonly splitId: string | null;
  readonly minor: string;
  readonly currency: string;
  readonly kind: string;
  readonly bookedOn: string;
  readonly payee: string;
  readonly title: string;
}

export interface EnergyLogProps {
  readonly assetId: string;
  readonly assetName: string;
  readonly assetCurrency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly locale: UiLocaleId;
  readonly costParts: readonly EnergyCostPartOption[];
  readonly onMutated?: () => void;
}

interface RatioDto {
  readonly n: string;
  readonly d: string;
}

interface QtyDto {
  readonly atoms: string;
  readonly scale: number;
}

interface MoneyDto {
  readonly minor: string;
  readonly currency: string;
}

interface VehicleEnergyEntryDto {
  readonly id: string;
  readonly assetId: string;
  readonly day: string;
  readonly odometerKm: string;
  readonly carrier: EnergyCarrier;
  readonly quantity: QtyDto;
  readonly fullFill: boolean;
  readonly meterReset: boolean;
  readonly transactionId: string;
  readonly splitId: string | null;
  readonly cost: MoneyDto;
  readonly unitPrice: RatioDto;
  readonly revision: string;
}

interface VehicleEnergyRejectedFragmentDto {
  readonly reason:
    | "missing_opening_full"
    | "missing_closing_full"
    | "odometer_decrease"
    | "odometer_unrecovered"
    | "non_positive_distance"
    | "meter_reset";
  readonly startDay: string;
  readonly endDay: string;
  readonly startKm: string;
  readonly endKm: string;
  readonly entryIds: readonly string[];
}

interface VehicleEnergyUnitPriceSummaryDto {
  readonly currency: string;
  readonly weightedUnitPrice: RatioDto;
  readonly totalCostMinor: string;
  readonly totalQuantity: QtyDto;
  readonly count: number;
}

interface VehicleEnergyCarrierSummaryDto {
  readonly carrier: EnergyCarrier;
  readonly metricKind:
    | "fuel_consumption_per_100km"
    | "energy_purchased_per_100km";
  readonly ratePer100Km: RatioDto | null;
  readonly validCycleCount: number;
  readonly totalDistanceKm: string;
  readonly totalQuantity: QtyDto | null;
  readonly rejectedFragments: readonly VehicleEnergyRejectedFragmentDto[];
  readonly incompleteData: boolean;
  readonly entryCount: number;
  readonly unitPricesByCurrency: readonly VehicleEnergyUnitPriceSummaryDto[];
}

interface VehicleEnergyResponseDto {
  readonly assetId: string;
  readonly assetName: string;
  readonly currency: string;
  readonly acquiredOn: string;
  readonly disposedOn: string | null;
  readonly entries: readonly VehicleEnergyEntryDto[];
  readonly carriers: {
    readonly fuel: VehicleEnergyCarrierSummaryDto;
    readonly electric: VehicleEnergyCarrierSummaryDto;
  };
}

class EnergyApiError extends Error {
  readonly code: string | undefined;
  readonly status: number;

  constructor(code: string | undefined, status: number) {
    super(code ?? `HTTP_${status}`);
    this.code = code;
    this.status = status;
  }
}

const INPUT_CLASS =
  "min-h-[36px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-1.5 text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new EnergyApiError("CSRF_FETCH_FAILED", res.status);
  const body = (await res.json()) as { csrfToken?: string };
  if (typeof body.csrfToken !== "string" || body.csrfToken.length === 0) {
    throw new EnergyApiError("CSRF_FETCH_FAILED", 500);
  }
  return body.csrfToken;
}

async function requestEnergyApi<T>(
  url: string,
  options?: {
    readonly method?: AssetHttpMethod;
    readonly idempotencyPrefix?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  },
): Promise<T> {
  const method = options?.method ?? "GET";
  const headers = await buildAssetRequestHeaders({
    method,
    ...(options?.idempotencyPrefix !== undefined
      ? { idempotencyPrefix: options.idempotencyPrefix }
      : {}),
    getCsrfToken: fetchCsrfToken,
  });
  const res = await fetch(url, {
    method,
    credentials: "include",
    cache: "no-store",
    headers,
    ...(options?.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 204) {
    return undefined as T;
  }
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new EnergyApiError(extractApiErrorCode(parsed), res.status);
  }
  return parsed as T;
}

/**
 * Formats a positive rational ratio to fixed decimal places using exact bigint
 * arithmetic (zero IEEE-754 floating-point math).
 */
function formatRatioDecimal(
  ratio: RatioDto,
  decimals: number,
  fmtLocale: string,
): string {
  const n = BigInt(ratio.n);
  const d = BigInt(ratio.d);
  const scaleFactor = 10n ** BigInt(decimals);
  const scaled = roundRatio(n * scaleFactor, d);
  const whole = scaled / scaleFactor;
  const frac = (scaled % scaleFactor).toString(10).padStart(decimals, "0");
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return `${whole.toString(10)}${decimals > 0 ? `${sep}${frac}` : ""}`;
}

function formatQtyDecimal(qty: QtyDto, fmtLocale: string): string {
  const atoms = BigInt(qty.atoms);
  if (qty.scale === 0) return atoms.toString(10);
  const factor = 10n ** BigInt(qty.scale);
  const whole = atoms / factor;
  const frac = (atoms % factor)
    .toString(10)
    .padStart(qty.scale, "0")
    .replace(/0+$/, "");
  if (frac.length === 0) return whole.toString(10);
  const sep = getLocaleDecimalSeparator(fmtLocale);
  return `${whole.toString(10)}${sep}${frac}`;
}

function parseQuantityText(
  raw: string,
): { readonly atoms: string; readonly scale: number } | null {
  const trimmed = raw.trim().replace(",", ".");
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  if (fracPart.length > MAX_ENERGY_QUANTITY_SCALE) return null;
  const combined = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (combined.length === 0) return null;
  const atoms = BigInt(combined);
  if (atoms <= 0n) return null;
  return { atoms: atoms.toString(10), scale: fracPart.length };
}

function parseOdometerText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return BigInt(trimmed).toString(10);
}

function formatUnitPriceRatio(
  ratio: RatioDto,
  currency: string,
  fmtLocale: string,
): string {
  const minorPerUnit = roundRatio(BigInt(ratio.n), BigInt(ratio.d));
  return formatMoney({ minor: minorPerUnit, currency }, fmtLocale);
}

export function EnergyLog({
  assetId,
  assetCurrency,
  acquiredOn,
  disposedOn,
  locale,
  costParts,
  onMutated,
}: EnergyLogProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [data, setData] = useState<VehicleEnergyResponseDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const energyCostParts = useMemo(
    () => costParts.filter((p) => p.kind === "fuel" || p.kind === "charging"),
    [costParts],
  );

  // Add entry form state
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [selectedPartId, setSelectedPartId] = useState<string>("");
  const [dayInput, setDayInput] = useState<string>(acquiredOn);
  const [odometerInput, setOdometerInput] = useState<string>("");
  const [quantityInput, setQuantityInput] = useState<string>("");
  const [fullFillInput, setFullFillInput] = useState<boolean>(true);
  const [meterResetInput, setMeterResetInput] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Inline correction state (PATCH with optimistic revision)
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editOdometerInput, setEditOdometerInput] = useState<string>("");
  const [editQuantityInput, setEditQuantityInput] = useState<string>("");
  const [editFullFillInput, setEditFullFillInput] = useState<boolean>(true);
  const [editMeterResetInput, setEditMeterResetInput] = useState<boolean>(false);
  const [editSaving, setEditSaving] = useState<boolean>(false);
  const [editError, setEditError] = useState<string | null>(null);

  const loadEnergy = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const payload = await requestEnergyApi<VehicleEnergyResponseDto>(
          `/api/v1/assets/${encodeURIComponent(assetId)}/energy`,
          signal ? { signal } : undefined,
        );
        setData(payload);
      } catch (err) {
        if (signal?.aborted) return;
        setLoadError(
          err instanceof EnergyApiError && err.code === "MODULE_DISABLED"
            ? t("property.errors.moduleDisabled")
            : t("assetCosts.energy.loadError"),
        );
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [assetId, t],
  );

  useEffect(() => {
    const ac = new AbortController();
    void loadEnergy(ac.signal);
    return () => ac.abort();
  }, [loadEnergy]);

  const selectedPart = useMemo(
    () => energyCostParts.find((p) => p.id === selectedPartId) ?? null,
    [energyCostParts, selectedPartId],
  );

  useEffect(() => {
    if (selectedPart) {
      setDayInput(selectedPart.bookedOn);
    }
  }, [selectedPart]);

  const handleCreate = useCallback(async () => {
    if (!selectedPart) {
      setFormError(t("assetCosts.energy.selectPartRequired"));
      return;
    }
    const km = parseOdometerText(odometerInput);
    const qty = parseQuantityText(quantityInput);
    if (!km || !qty) {
      setFormError(t("assetCosts.energy.invalidNumbers"));
      return;
    }
    const carrier: EnergyCarrier =
      selectedPart.kind === "charging" ? "electric" : "fuel";

    setSubmitting(true);
    setFormError(null);
    try {
      await requestEnergyApi(
        `/api/v1/assets/${encodeURIComponent(assetId)}/energy`,
        {
          method: "POST",
          idempotencyPrefix: "vehicle-energy-create",
          body: {
            day: dayInput,
            odometerKm: km,
            carrier,
            quantityAtoms: qty.atoms,
            quantityScale: qty.scale,
            fullFill: fullFillInput,
            meterReset: meterResetInput,
            transactionId: selectedPart.transactionId,
            splitId: selectedPart.splitId,
            costMinor: selectedPart.minor,
            currency: selectedPart.currency,
          },
        },
      );
      setOdometerInput("");
      setQuantityInput("");
      setMeterResetInput(false);
      setShowAddForm(false);
      setActionError(null);
      await loadEnergy();
      onMutated?.();
    } catch (err) {
      setFormError(
        err instanceof EnergyApiError && err.code === "DUPLICATE_VEHICLE_ENERGY_ENTRY"
          ? t("assetCosts.energy.duplicateError")
          : err instanceof EnergyApiError && err.code === "OUTSIDE_OWNERSHIP_WINDOW"
            ? t("assetCosts.energy.outsideOwnershipError")
            : t("assetCosts.energy.saveError"),
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    assetId,
    dayInput,
    fullFillInput,
    loadEnergy,
    meterResetInput,
    odometerInput,
    onMutated,
    quantityInput,
    selectedPart,
    t,
  ]);

  const startEdit = useCallback((entry: VehicleEnergyEntryDto) => {
    setEditingEntryId(entry.id);
    setEditOdometerInput(entry.odometerKm);
    setEditQuantityInput(
      entry.quantity.scale === 0
        ? entry.quantity.atoms
        : `${(BigInt(entry.quantity.atoms) / 10n ** BigInt(entry.quantity.scale)).toString(10)}.${(
            BigInt(entry.quantity.atoms) % 10n ** BigInt(entry.quantity.scale)
          )
            .toString(10)
            .padStart(entry.quantity.scale, "0")}`,
    );
    setEditFullFillInput(entry.fullFill);
    setEditMeterResetInput(entry.meterReset);
    setEditError(null);
  }, []);

  const handleSaveEdit = useCallback(
    async (entry: VehicleEnergyEntryDto) => {
      const km = parseOdometerText(editOdometerInput);
      const qty = parseQuantityText(editQuantityInput);
      if (!km || !qty) {
        setEditError(t("assetCosts.energy.invalidNumbers"));
        return;
      }
      setEditSaving(true);
      setEditError(null);
      try {
        await requestEnergyApi(
          `/api/v1/assets/${encodeURIComponent(assetId)}/energy/${encodeURIComponent(entry.id)}`,
          {
            method: "PATCH",
            idempotencyPrefix: "vehicle-energy-patch",
            body: {
              revision: entry.revision,
              odometerKm: km,
              quantityAtoms: qty.atoms,
              quantityScale: qty.scale,
              fullFill: editFullFillInput,
              meterReset: editMeterResetInput,
            },
          },
        );
        setEditingEntryId(null);
        setActionError(null);
        await loadEnergy();
        onMutated?.();
      } catch (err) {
        setEditError(
          err instanceof EnergyApiError && err.code === "REVISION_CONFLICT"
            ? t("assetCosts.energy.revisionConflict")
            : t("assetCosts.energy.saveError"),
        );
      } finally {
        setEditSaving(false);
      }
    },
    [
      assetId,
      editFullFillInput,
      editMeterResetInput,
      editOdometerInput,
      editQuantityInput,
      loadEnergy,
      onMutated,
      t,
    ],
  );

  const [pendingDeleteEntry, setPendingDeleteEntry] =
    useState<VehicleEnergyEntryDto | null>(null);
  const [deletingEntry, setDeletingEntry] = useState(false);

  const handleDelete = useCallback(
    async (entry: VehicleEnergyEntryDto) => {
      setActionError(null);
      try {
        await requestEnergyApi(
          `/api/v1/assets/${encodeURIComponent(assetId)}/energy/${encodeURIComponent(entry.id)}?revision=${encodeURIComponent(entry.revision)}`,
          {
            method: "DELETE",
            idempotencyPrefix: "vehicle-energy-delete",
          },
        );
        await loadEnergy();
        onMutated?.();
      } catch (err) {
        setActionError(
          err instanceof EnergyApiError && err.code === "REVISION_CONFLICT"
            ? t("assetCosts.energy.revisionConflict")
            : t("assetCosts.energy.deleteError"),
        );
      }
    },
    [assetId, loadEnergy, onMutated, t],
  );

  const renderCarrierCard = (summary: VehicleEnergyCarrierSummaryDto) => {
    const isElectric = summary.carrier === "electric";
    const unitLabel = isElectric
      ? t("assetCosts.energy.unitKwh")
      : t("assetCosts.energy.unitLitre");
    const rateLabel = isElectric
      ? t("assetCosts.energy.evPurchasedLabel")
      : t("assetCosts.energy.fuelConsumptionLabel");

    return (
      <div
        key={summary.carrier}
        className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3"
        data-testid={`vehicle-energy-carrier-${summary.carrier}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--tr-fg)]">
            {isElectric ? (
              <Zap className="h-3.5 w-3.5 text-[var(--tr-accent)]" />
            ) : (
              <Fuel className="h-3.5 w-3.5 text-[var(--tr-accent)]" />
            )}
            {rateLabel}
          </span>
          {summary.ratePer100Km ? (
            <Badge variant="accent">
              {formatRatioDecimal(summary.ratePer100Km, 2, fmtLocale)} {unitLabel}
              /100 km
            </Badge>
          ) : (
            <Badge variant="outline">
              {t("assetCosts.energy.rateUnavailable")}
            </Badge>
          )}
        </div>

        {isElectric ? (
          <p className="text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.energy.evDrivetrainNote")}
          </p>
        ) : (
          <p className="text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.energy.fuelMethodNote")}
          </p>
        )}

        {summary.validCycleCount > 0 ? (
          <p className="text-[11px] text-[var(--tr-fg-muted)] tabular-nums">
            {t("assetCosts.energy.cyclesSummary", {
              cycles: summary.validCycleCount,
              distanceKm: summary.totalDistanceKm,
            })}
          </p>
        ) : null}

        {summary.unitPricesByCurrency.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {summary.unitPricesByCurrency.map((up) => (
              <Badge key={up.currency} variant="outline">
                {t("assetCosts.energy.avgUnitPrice", {
                  price: formatUnitPriceRatio(
                    up.weightedUnitPrice,
                    up.currency,
                    fmtLocale,
                  ),
                  unit: unitLabel,
                })}
              </Badge>
            ))}
          </div>
        ) : null}

        {summary.incompleteData ? (
          <div
            className="space-y-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warning,#d97706)]/40 bg-[var(--tr-surface-subtle)] p-2 text-[11px] text-[var(--tr-fg-muted)]"
            data-testid={`vehicle-energy-incomplete-${summary.carrier}`}
          >
            <div className="flex items-center gap-1 font-medium text-[var(--tr-fg)]">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span>{t("assetCosts.energy.incompleteDataTitle")}</span>
            </div>
            {summary.rejectedFragments.map((frag, idx) => (
              <p key={`${frag.reason}-${frag.startDay}-${idx}`}>
                {t(`assetCosts.energy.fragmentReason.${frag.reason}`, {
                  startDay: frag.startDay,
                  endDay: frag.endDay,
                  startKm: frag.startKm,
                  endKm: frag.endKm,
                })}
              </p>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="space-y-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-subtle)]/40 p-3"
      data-testid={`vehicle-energy-log-${assetId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-[var(--tr-fg)]">
            {t("assetCosts.energy.title")}
          </h4>
          <p className="text-[11px] text-[var(--tr-fg-muted)]">
            {t("assetCosts.energy.subtitle")}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            setShowAddForm((prev) => !prev);
            setFormError(null);
          }}
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          {showAddForm
            ? t("assetCosts.energy.cancelAdd")
            : t("assetCosts.energy.addEntry")}
        </Button>
      </div>

      {showAddForm ? (
        <div className="space-y-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3">
          {energyCostParts.length === 0 ? (
            <p className="text-xs text-[var(--tr-fg-muted)]">
              {t("assetCosts.energy.noFuelCostPartsHint")}
            </p>
          ) : (
            <>
              <div className="grid gap-2 md:grid-cols-2">
                <label className="space-y-1 text-xs">
                  <span className="block font-medium text-[var(--tr-fg)]">
                    {t("assetCosts.energy.linkedPartLabel")}
                  </span>
                  <Select
                    value={selectedPartId || "__none__"}
                    onValueChange={(v) =>
                      setSelectedPartId(v === "__none__" ? "" : v)
                    }
                  >
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue
                        placeholder={t("assetCosts.energy.linkedPartPlaceholder")}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="__none__">
                          {t("assetCosts.energy.linkedPartPlaceholder")}
                        </SelectItem>
                        {energyCostParts.map((part) => (
                          <SelectItem key={part.id} value={part.id}>
                            {part.bookedOn} · {t(`assetCosts.kinds.${part.kind}`)} ·{" "}
                            {formatMoney(
                              {
                                minor: BigInt(part.minor),
                                currency: part.currency,
                              },
                              fmtLocale,
                            )}
                            {part.payee ? ` · ${part.payee}` : ""}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </label>

                <label className="space-y-1 text-xs">
                  <span className="block font-medium text-[var(--tr-fg)]">
                    {t("assetCosts.energy.dayLabel")}
                  </span>
                  <input
                    type="date"
                    min={acquiredOn}
                    max={disposedOn ?? undefined}
                    value={dayInput}
                    onChange={(e) => setDayInput(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="space-y-1 text-xs">
                  <span className="block font-medium text-[var(--tr-fg)]">
                    {t("assetCosts.energy.odometerLabel")}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={odometerInput}
                    onChange={(e) => setOdometerInput(e.target.value)}
                    placeholder="125400"
                    className={INPUT_CLASS}
                  />
                </label>

                <label className="space-y-1 text-xs">
                  <span className="block font-medium text-[var(--tr-fg)]">
                    {selectedPart?.kind === "charging"
                      ? t("assetCosts.energy.quantityKwhLabel")
                      : t("assetCosts.energy.quantityLitresLabel")}
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={quantityInput}
                    onChange={(e) => setQuantityInput(e.target.value)}
                    placeholder={
                      selectedPart?.kind === "charging" ? "42.5" : "38.25"
                    }
                    className={INPUT_CLASS}
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
                <label className="flex items-center gap-2">
                  <Switch
                    checked={fullFillInput}
                    onCheckedChange={setFullFillInput}
                  />
                  <span>{t("assetCosts.energy.fullFillLabel")}</span>
                </label>
                <label className="flex items-center gap-2">
                  <Switch
                    checked={meterResetInput}
                    onCheckedChange={setMeterResetInput}
                  />
                  <span>{t("assetCosts.energy.meterResetLabel")}</span>
                </label>
              </div>

              {formError ? (
                <p className="text-xs text-[var(--tr-danger)]">{formError}</p>
              ) : null}

              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting}
                  onClick={() => void handleCreate()}
                >
                  {submitting
                    ? t("assetCosts.energy.saving")
                    : t("assetCosts.energy.saveEntry")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {actionError ? (
        <div
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-2.5 py-2 text-xs text-[var(--tr-danger)]"
          role="alert"
        >
          {actionError}
        </div>
      ) : null}

      {loading ? (
        <p className="text-xs text-[var(--tr-fg-muted)]">
          {t("assetCosts.energy.loading")}
        </p>
      ) : loadError ? (
        <p className="text-xs text-[var(--tr-danger)]">{loadError}</p>
      ) : data ? (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            {renderCarrierCard(data.carriers.fuel)}
            {renderCarrierCard(data.carriers.electric)}
          </div>

          {data.entries.length === 0 ? (
            <p className="text-xs text-[var(--tr-fg-muted)]">
              {t("assetCosts.energy.emptyEntries")}
            </p>
          ) : (
            <ul className="space-y-1.5 text-xs">
              {[...data.entries].reverse().map((entry) => {
                const isEv = entry.carrier === "electric";
                const unit = isEv
                  ? t("assetCosts.energy.unitKwh")
                  : t("assetCosts.energy.unitLitre");
                const isEditing = editingEntryId === entry.id;

                return (
                  <li
                    key={entry.id}
                    className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2.5 py-2"
                  >
                    {isEditing ? (
                      <div className="space-y-2">
                        <div className="grid gap-2 sm:grid-cols-2">
                          <label className="space-y-1">
                            <span className="block text-[11px] text-[var(--tr-fg-muted)]">
                              {t("assetCosts.energy.odometerLabel")}
                            </span>
                            <input
                              type="text"
                              inputMode="numeric"
                              value={editOdometerInput}
                              onChange={(e) =>
                                setEditOdometerInput(e.target.value)
                              }
                              className={INPUT_CLASS}
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="block text-[11px] text-[var(--tr-fg-muted)]">
                              {isEv
                                ? t("assetCosts.energy.quantityKwhLabel")
                                : t("assetCosts.energy.quantityLitresLabel")}
                            </span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={editQuantityInput}
                              onChange={(e) =>
                                setEditQuantityInput(e.target.value)
                              }
                              className={INPUT_CLASS}
                            />
                          </label>
                        </div>
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="flex items-center gap-1.5">
                            <Switch
                              checked={editFullFillInput}
                              onCheckedChange={setEditFullFillInput}
                            />
                            <span>{t("assetCosts.energy.fullFillLabel")}</span>
                          </label>
                          <label className="flex items-center gap-1.5">
                            <Switch
                              checked={editMeterResetInput}
                              onCheckedChange={setEditMeterResetInput}
                            />
                            <span>
                              {t("assetCosts.energy.meterResetLabel")}
                            </span>
                          </label>
                        </div>
                        {editError ? (
                          <p className="text-[11px] text-[var(--tr-danger)]">
                            {editError}
                          </p>
                        ) : null}
                        <div className="flex justify-end gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setEditingEntryId(null)}
                          >
                            {t("assetCosts.energy.cancelAdd")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={editSaving}
                            onClick={() => void handleSaveEdit(entry)}
                          >
                            {editSaving
                              ? t("assetCosts.energy.saving")
                              : t("assetCosts.energy.saveCorrection")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="tabular-nums text-[var(--tr-fg-muted)]">
                            {entry.day}
                          </span>
                          <Badge variant="outline">
                            {isEv
                              ? t("assetCosts.energy.carrierElectric")
                              : t("assetCosts.energy.carrierFuel")}
                          </Badge>
                          <span className="font-medium tabular-nums">
                            {entry.odometerKm} km
                          </span>
                          <span className="tabular-nums">
                            · {formatQtyDecimal(entry.quantity, fmtLocale)}{" "}
                            {unit}
                          </span>
                          <span className="tabular-nums text-[var(--tr-fg-muted)]">
                            (
                            {formatUnitPriceRatio(
                              entry.unitPrice,
                              entry.cost.currency || assetCurrency,
                              fmtLocale,
                            )}
                            /{unit})
                          </span>
                          {entry.fullFill ? (
                            <Badge variant="accent">
                              {t("assetCosts.energy.badgeFull")}
                            </Badge>
                          ) : (
                            <Badge variant="outline">
                              {t("assetCosts.energy.badgePartial")}
                            </Badge>
                          )}
                          {entry.meterReset ? (
                            <Badge variant="outline">
                              {t("assetCosts.energy.badgeReset")}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1">
                          <MoneyAmount className="font-medium tabular-nums">
                            {formatMoney(
                              {
                                minor: BigInt(entry.cost.minor),
                                currency: entry.cost.currency,
                              },
                              fmtLocale,
                            )}
                          </MoneyAmount>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={t("assetCosts.energy.editEntry")}
                            onClick={() => startEdit(entry)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid={`energy-delete-${entry.id}`}
                            aria-label={t("confirm.energyDeleteAria", {
                              day: entry.day,
                            })}
                            onClick={() => setPendingDeleteEntry(entry)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}

      <ConfirmDestructiveDialog
        open={pendingDeleteEntry !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteEntry(null);
        }}
        testId="energy-delete-confirm-dialog"
        confirmTestId="energy-delete-confirm-btn"
        cancelTestId="energy-delete-cancel-btn"
        title={t("confirm.energyDeleteTitle")}
        description={t("confirm.energyDeleteDesc", {
          day: pendingDeleteEntry?.day ?? "",
          amount: pendingDeleteEntry
            ? formatMoney(
                {
                  minor: BigInt(pendingDeleteEntry.cost.minor),
                  currency: pendingDeleteEntry.cost.currency,
                },
                fmtLocale,
              )
            : "",
        })}
        confirmLabel={t("common.delete")}
        confirmingLabel={t("confirm.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={deletingEntry}
        onConfirm={async () => {
          if (!pendingDeleteEntry) return;
          setDeletingEntry(true);
          try {
            await handleDelete(pendingDeleteEntry);
            setPendingDeleteEntry(null);
          } finally {
            setDeletingEntry(false);
          }
        }}
      />
    </div>
  );
}

export default EnergyLog;
