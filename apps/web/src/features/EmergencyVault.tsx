import { EMERGENCY_SECTIONS, type EmergencySection, type View } from "@tresorium/core";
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
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import {
  loadedViewCoversExportView,
  scopeMatchesExportView,
  summarizeEmergencyExportSelection,
} from "../lib/emergencyExportSelection.js";

export interface EmergencyVaultProps {
  readonly view: View;
  readonly emergencyVaultEnabled: boolean;
  readonly onOpenSetup?: () => void;
}

interface EmergencyVaultItemRecord {
  readonly id: string;
  readonly visibility: "private" | "shared";
  readonly section: EmergencySection;
  readonly label: string;
  readonly contact: string | null;
  readonly instruction: string | null;
  readonly last4: string | null;
  readonly location: string | null;
  readonly publicAddress: string | null;
  readonly network?: string | null;
  readonly reviewOn: string | null;
  readonly updatedAt: string;
  readonly revision: string;
}

interface EmergencyVaultListPayload {
  readonly view: View;
  readonly items: readonly EmergencyVaultItemRecord[];
  readonly inventory: {
    readonly banks: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly kind: string;
      readonly currency: string;
      readonly paymentMethods: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly kind: string;
        readonly last4: string | null;
      }>;
    }>;
    readonly brokers: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly brokerName: string | null;
      readonly taxWrapper: string;
      readonly currency: string;
    }>;
    readonly bonds: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly series: string;
      readonly units: number;
      readonly boughtOn: string;
    }>;
    readonly crypto: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly chain: string;
      readonly label: string;
      readonly hasPublicAddress: boolean;
    }>;
    readonly metals: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly metalCode: string;
      readonly name: string;
      readonly form: string;
      readonly units: number;
    }>;
    readonly realEstate: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly currency: string;
    }>;
    readonly vehicles: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly currency: string;
    }>;
    readonly loans: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly lender: string | null;
      readonly loanKind: string;
      readonly currency: string;
    }>;
    readonly policies: ReadonlyArray<{
      readonly id: string;
      readonly visibility: "private" | "shared";
      readonly name: string;
      readonly kind: string;
      readonly provider: string | null;
      readonly policyNumber: string | null;
      readonly endsOn: string | null;
    }>;
  };
  readonly review: {
    readonly needsReview: boolean;
    readonly reasons: readonly ("empty_vault" | "review_date_due" | "wealth_changed")[];
    readonly nextReviewOn: string | null;
    readonly lastUpdatedAt: string | null;
    readonly latestWealthChangeAt: string | null;
  };
  readonly secretDetectionLimitationNote: string;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) throw new Error("CSRF");
  const data = (await res.json()) as { csrfToken: string };
  return data.csrfToken;
}

export function EmergencyVault({
  view,
  emergencyVaultEnabled,
  onOpenSetup,
}: EmergencyVaultProps): React.ReactElement {
  const { t } = useTranslation();
  const [data, setData] = React.useState<EmergencyVaultListPayload | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [editingRevision, setEditingRevision] = React.useState<string | null>(null);
  const [showAddForm, setShowAddForm] = React.useState(false);
  const [visibility, setVisibility] = React.useState<"private" | "shared">("private");
  const [section, setSection] = React.useState<EmergencySection>("banks");
  const [label, setLabel] = React.useState("");
  const [contact, setContact] = React.useState("");
  const [instruction, setInstruction] = React.useState("");
  const [last4, setLast4] = React.useState("");
  const [location, setLocation] = React.useState("");
  const [publicAddress, setPublicAddress] = React.useState("");
  const [reviewOn, setReviewOn] = React.useState("");

  // M3v2-51/52 printable HTML/PDF & encrypted offline age bundle export state
  const [exportView, setExportView] = React.useState<View>("mine");
  const [exportAmounts, setExportAmounts] = React.useState<"none" | "approximate" | "full">("none");
  const [exportLocations, setExportLocations] = React.useState(false);
  const [exportAddresses, setExportAddresses] = React.useState(false);
  const [exportSelectionMode, setExportSelectionMode] = React.useState<"explicit" | "all_in_view">("explicit");
  const [selectedItemIds, setSelectedItemIds] = React.useState<string[]>([]);
  const [selectedInventoryIds, setSelectedInventoryIds] = React.useState<string[]>([]);
  const [reauthPassword, setReauthPassword] = React.useState("");
  const [ageRecipient, setAgeRecipient] = React.useState("");
  const [exporting, setExporting] = React.useState(false);
  const [exportScopeData, setExportScopeData] =
    React.useState<EmergencyVaultListPayload | null>(null);
  const [exportScopeLoadedView, setExportScopeLoadedView] =
    React.useState<View | null>(null);
  const [exportScopeLoading, setExportScopeLoading] = React.useState(false);
  const [exportScopeError, setExportScopeError] = React.useState(false);
  const [exportScopeReloadTick, setExportScopeReloadTick] = React.useState(0);

  const tRef = React.useRef(t);
  tRef.current = t;

  const loadData = React.useCallback(async () => {
    if (!emergencyVaultEnabled) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/v1/emergency/items?view=${encodeURIComponent(view)}`,
        {
          credentials: "include",
          cache: "no-store",
        },
      );
      if (!res.ok) {
        setError(tRef.current("emergencyVault.loadError"));
        return;
      }
      const payload = (await res.json()) as EmergencyVaultListPayload;
      setData(payload);
    } catch {
      setError(tRef.current("emergencyVault.loadError"));
    } finally {
      setLoading(false);
    }
  }, [emergencyVaultEnabled, view]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  // Synchronize export scope dataset whenever exportView widens beyond the active global view
  React.useEffect(() => {
    if (!emergencyVaultEnabled) return;
    if (loadedViewCoversExportView(view, exportView)) {
      setExportScopeData(null);
      setExportScopeLoadedView(null);
      setExportScopeLoading(false);
      setExportScopeError(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setExportScopeLoading(true);
    setExportScopeError(false);
    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/emergency/items?view=${encodeURIComponent(exportView)}`,
          {
            credentials: "include",
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (!res.ok) {
          if (!cancelled) {
            setExportScopeData(null);
            setExportScopeLoadedView(null);
            setExportScopeError(true);
          }
          return;
        }
        const payload = (await res.json()) as EmergencyVaultListPayload;
        if (!cancelled) {
          setExportScopeData(payload);
          setExportScopeLoadedView(exportView);
          setExportScopeError(false);
        }
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof DOMException && err.name === "AbortError")
        ) {
          setExportScopeData(null);
          setExportScopeLoadedView(null);
          setExportScopeError(true);
        }
      } finally {
        if (!cancelled) {
          setExportScopeLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [emergencyVaultEnabled, view, exportView, data, exportScopeReloadTick]);

  const resetForm = (): void => {
    setEditingId(null);
    setEditingRevision(null);
    setShowAddForm(false);
    setVisibility("private");
    setSection("banks");
    setLabel("");
    setContact("");
    setInstruction("");
    setLast4("");
    setLocation("");
    setPublicAddress("");
    setReviewOn("");
  };

  const handleStartEdit = (item: EmergencyVaultItemRecord): void => {
    setEditingId(item.id);
    setEditingRevision(item.revision);
    setShowAddForm(true);
    setVisibility(item.visibility);
    setSection(item.section);
    setLabel(item.label);
    setContact(item.contact ?? "");
    setInstruction(item.instruction ?? "");
    setLast4(item.last4 ?? "");
    setLocation(item.location ?? "");
    setPublicAddress(item.publicAddress ?? "");
    setReviewOn(item.reviewOn ?? "");
    setNotice(null);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const idempotencyKey = `emg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const isEdit = editingId !== null;
      const url = isEdit
        ? `/api/v1/emergency/items/${encodeURIComponent(editingId)}`
        : "/api/v1/emergency/items";
      const payload: Record<string, unknown> = {
        section,
        label: label.trim(),
        contact: contact.trim() || null,
        instruction: instruction.trim() || null,
        last4: last4.trim() || null,
        location: location.trim() || null,
        publicAddress: publicAddress.trim() || null,
        reviewOn: reviewOn.trim() || null,
      };
      if (!isEdit) {
        payload.visibility = visibility;
      } else if (editingRevision !== null) {
        payload.expectedRevision = editingRevision;
      }

      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        setError(errBody?.message ?? t("emergencyVault.saveError"));
        return;
      }

      resetForm();
      setNotice(
        isEdit
          ? t("emergencyVault.updatedNotice")
          : t("emergencyVault.savedNotice"),
      );
      await loadData();
    } catch {
      setError(t("emergencyVault.saveError"));
    } finally {
      setSaving(false);
    }
  };

  const toggleSelectedItemId = (id: string): void => {
    setExportSelectionMode("explicit");
    setSelectedItemIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const toggleSelectedInventoryId = (id: string): void => {
    setExportSelectionMode("explicit");
    setSelectedInventoryIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const flattenInventory = React.useCallback(
    (payload: EmergencyVaultListPayload | null) =>
      payload
        ? [
            ...payload.inventory.banks,
            ...payload.inventory.brokers,
            ...payload.inventory.bonds,
            ...payload.inventory.crypto,
            ...payload.inventory.metals,
            ...payload.inventory.realEstate,
            ...payload.inventory.vehicles,
            ...payload.inventory.loans,
            ...payload.inventory.policies,
          ]
        : [],
    [],
  );

  const exportSourceData = loadedViewCoversExportView(view, exportView)
    ? data
    : exportScopeLoadedView === exportView
      ? exportScopeData
      : null;

  const effectiveExportLoadedView: View | undefined = loadedViewCoversExportView(
    view,
    exportView,
  )
    ? data
      ? view
      : undefined
    : exportScopeLoadedView === exportView && exportScopeData
      ? exportScopeLoadedView
      : view;

  const mergedExportItems = React.useMemo(() => {
    const byId = new Map<string, EmergencyVaultItemRecord>();
    for (const item of data?.items ?? []) byId.set(item.id, item);
    for (const item of exportSourceData?.items ?? []) byId.set(item.id, item);
    return [...byId.values()];
  }, [data?.items, exportSourceData?.items]);

  const allInventoryEntries = React.useMemo(() => {
    const byId = new Map<
      string,
      { readonly id: string; readonly visibility: "private" | "shared" }
    >();
    for (const entry of flattenInventory(data)) byId.set(entry.id, entry);
    for (const entry of flattenInventory(exportSourceData)) {
      byId.set(entry.id, entry);
    }
    return [...byId.values()];
  }, [flattenInventory, data, exportSourceData]);

  const exportSummary = React.useMemo(
    () =>
      summarizeEmergencyExportSelection({
        items: mergedExportItems,
        inventoryEntries: allInventoryEntries,
        exportView,
        loadedView: effectiveExportLoadedView,
        exportSelectionMode,
        selectedItemIds,
        selectedInventoryIds,
      }),
    [
      mergedExportItems,
      allInventoryEntries,
      exportView,
      effectiveExportLoadedView,
      exportSelectionMode,
      selectedItemIds,
      selectedInventoryIds,
    ],
  );

  const isExportScopeBlocked =
    exportSummary.needsScopeSync || exportScopeLoading || exportScopeError;

  const handlePruneOutOfScopeSelections = (): void => {
    const excludedItems = new Set(exportSummary.excludedItemIds);
    const excludedInv = new Set(exportSummary.excludedInventoryIds);
    setSelectedItemIds((prev) => prev.filter((id) => !excludedItems.has(id)));
    setSelectedInventoryIds((prev) =>
      prev.filter((id) => !excludedInv.has(id)),
    );
    setError(null);
  };

  const buildExportSelectionPayload = (): {
    readonly view: View;
    readonly amounts: "none" | "approximate" | "full";
    readonly locations: boolean;
    readonly addresses: boolean;
    readonly selectionMode: "explicit" | "all_in_view";
    readonly ids: string[];
    readonly inventoryIds: string[];
  } | null => {
    if (isExportScopeBlocked) {
      setError(
        exportScopeError
          ? t("emergencyVault.export.scopeSyncError")
          : t("emergencyVault.export.scopeSyncing"),
      );
      return null;
    }

    if (exportSelectionMode === "all_in_view") {
      return {
        view: exportView,
        amounts: exportAmounts,
        locations: exportLocations,
        addresses: exportAddresses,
        selectionMode: "all_in_view",
        ids: [],
        inventoryIds: [],
      };
    }

    if (exportSummary.hasScopeMismatch) {
      setError(
        t("emergencyVault.export.scopeMismatchWarning", {
          excluded: exportSummary.totalExcludedCount,
          scope: t(`emergencyVault.export.views.${exportView}`),
        }),
      );
      return null;
    }

    if (
      exportSummary.includedItemIds.length === 0 &&
      exportSummary.includedInventoryIds.length === 0
    ) {
      setError(t("emergencyVault.export.selectionRequired"));
      return null;
    }

    return {
      view: exportView,
      amounts: exportAmounts,
      locations: exportLocations,
      addresses: exportAddresses,
      selectionMode: "explicit",
      ids: [...exportSummary.includedItemIds],
      inventoryIds: [...exportSummary.includedInventoryIds],
    };
  };

  const handleExportHtml = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!reauthPassword) {
      setError(t("emergencyVault.export.passwordRequired"));
      return;
    }
    const selection = buildExportSelectionPayload();
    if (!selection) {
      return;
    }
    setExporting(true);
    setError(null);
    setNotice(null);
    const pwd = reauthPassword;
    setReauthPassword("");
    try {
      const csrfToken = await fetchCsrfToken();

      const reauthRes = await fetch("/api/security/reauthenticate", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          password: pwd,
          exportGrant: {
            purpose: "emergency_export",
            params: selection,
          },
        }),
      });
      if (!reauthRes.ok) {
        const errBody = (await reauthRes.json().catch(() => null)) as {
          error?: string;
        } | null;
        setError(errBody?.error ?? t("emergencyVault.export.reauthFailed"));
        return;
      }
      const reauthData = (await reauthRes.json()) as {
        exportGrant?: { nonce: string };
      };
      const grantNonce = reauthData.exportGrant?.nonce;
      if (!grantNonce) {
        setError(t("emergencyVault.export.reauthFailed"));
        return;
      }

      const exportRes = await fetch("/api/v1/emergency/export", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          ...selection,
          grantNonce,
        }),
      });
      if (!exportRes.ok) {
        const errBody = (await exportRes.json().catch(() => null)) as {
          message?: string;
        } | null;
        setError(errBody?.message ?? t("emergencyVault.export.failed"));
        return;
      }

      const blob = await exportRes.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = `tresorium-emergency-vault-${new Date().toISOString().slice(0, 10)}.html`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      setNotice(t("emergencyVault.export.downloadedNotice"));
    } catch {
      setError(t("emergencyVault.export.failed"));
    } finally {
      setExporting(false);
    }
  };

  const handleExportAgeBundle = async (): Promise<void> => {
    const trimmedRecipient = ageRecipient.trim();
    if (!trimmedRecipient) {
      setError(t("emergencyVault.bundle.recipientRequired"));
      return;
    }
    if (!reauthPassword) {
      setError(t("emergencyVault.export.passwordRequired"));
      return;
    }
    const selection = buildExportSelectionPayload();
    if (!selection) {
      return;
    }
    setExporting(true);
    setError(null);
    setNotice(null);
    const pwd = reauthPassword;
    setReauthPassword("");
    try {
      const csrfToken = await fetchCsrfToken();

      const reauthRes = await fetch("/api/security/reauthenticate", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          password: pwd,
          exportGrant: {
            purpose: "emergency_bundle",
            params: { ...selection, recipient: trimmedRecipient },
          },
        }),
      });
      if (!reauthRes.ok) {
        const errBody = (await reauthRes.json().catch(() => null)) as {
          error?: string;
        } | null;
        setError(errBody?.error ?? t("emergencyVault.export.reauthFailed"));
        return;
      }
      const reauthData = (await reauthRes.json()) as {
        exportGrant?: { nonce: string };
      };
      const grantNonce = reauthData.exportGrant?.nonce;
      if (!grantNonce) {
        setError(t("emergencyVault.export.reauthFailed"));
        return;
      }

      const bundleRes = await fetch("/api/v1/emergency/bundle", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          ...selection,
          recipient: trimmedRecipient,
          grantNonce,
        }),
      });
      if (!bundleRes.ok) {
        const errBody = (await bundleRes.json().catch(() => null)) as {
          message?: string;
        } | null;
        setError(errBody?.message ?? t("emergencyVault.bundle.failed"));
        return;
      }

      const blob = await bundleRes.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = `tresorium-emergency-vault-${new Date().toISOString().slice(0, 10)}.zip.age`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      setNotice(t("emergencyVault.bundle.downloadedNotice"));
    } catch {
      setError(t("emergencyVault.bundle.failed"));
    } finally {
      setExporting(false);
    }
  };

  if (!emergencyVaultEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="emergency-vault-disabled-state"
        title={t("emergencyVault.title")}
        description={t("emergencyVault.description")}
        action={
          onOpenSetup ? (
            <Button
              variant="primary"
              size="sm"
              onClick={onOpenSetup}
              data-testid="emergency-vault-open-setup-btn"
            >
              {t("nav.onboarding")}
            </Button>
          ) : undefined
        }
      />
    );
  }

  const isFormOpen =
    editingId !== null ||
    showAddForm ||
    (!loading && data !== null && data.items.length === 0);

  const emergencySignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!emergencyVaultEnabled || loading || !data) return [];
    const sigs: TresoSignalId[] = [];
    if (
      data.items.length === 0 ||
      data.review.reasons.includes("empty_vault")
    ) {
      sigs.push("emergency_vault_not_configured");
    }
    if (
      data.review.reasons.includes("review_date_due") ||
      data.review.reasons.includes("wealth_changed")
    ) {
      sigs.push("emergency_review_due");
    }
    return sigs;
  }, [emergencyVaultEnabled, loading, data]);

  useTresoScreen({
    screenId: "emergency_vault",
    subTab: exportSelectionMode,
    realSignals: emergencySignals,
    entityHint: section,
    dataState: !emergencyVaultEnabled
      ? "disabled"
      : loading && !data
        ? "loading"
        : !data && error
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("emergency.bundle", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="emergency-bundle-recipient-input"], [data-testid="emergency-vault-page"]',
    );
    focusDomElementSafely(el);
  });

  useTresoFocusTarget("emergency.items", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="emergency-vault-items-table"], [data-testid="emergency-vault-toggle-form-btn"]',
    );
    focusDomElementSafely(el);
  });

  return (
    <div
      className="space-y-5 max-w-full overflow-x-hidden"
      data-testid="emergency-vault-page"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-2xl font-bold tracking-tight text-[var(--tr-fg)]">
              {t("emergencyVault.title")}
            </h1>
            {loading && !data ? (
              <Badge variant="outline" data-testid="emergency-vault-loading-badge">
                {t("emergencyVault.statusChecking")}
              </Badge>
            ) : !data && error ? (
              <Badge variant="danger" data-testid="emergency-vault-error-badge">
                {t("emergencyVault.statusError")}
              </Badge>
            ) : !data || data.items.length === 0 ? (
              <Badge variant="warn" data-testid="emergency-vault-empty-badge">
                {t("emergencyVault.statusEmpty")}
              </Badge>
            ) : data.review.needsReview ? (
              <Badge variant="warn" data-testid="emergency-vault-review-badge">
                {t("emergencyVault.reviewNeeded")}
              </Badge>
            ) : (
              <Badge variant="accent" data-testid="emergency-vault-up-to-date-badge">
                {t("emergencyVault.upToDate")}
              </Badge>
            )}
          </div>
          <p className="tr-muted text-sm">{t("emergencyVault.description")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "emergency-recovery" }}
            testId="emergency-vault-help-btn"
          />
          <Button
            type="button"
            variant={isFormOpen && !editingId ? "secondary" : "primary"}
            size="sm"
            onClick={() => {
              if (isFormOpen) {
                resetForm();
              } else {
                setShowAddForm(true);
              }
            }}
            data-testid="emergency-vault-toggle-form-btn"
          >
            {isFormOpen && !editingId
              ? t("emergencyVault.closeFormBtn")
              : t("emergencyVault.addItemTitle")}
          </Button>
        </div>
      </div>

      <div
        className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs"
        role="note"
        data-testid="emergency-vault-limitation-note"
      >
        <p className="font-semibold">{t("emergencyVault.forbiddenTitle")}</p>
        <p className="mt-0.5 opacity-90">
          {t("emergencyVault.limitationNotice")}
        </p>
      </div>

      {data?.review.needsReview && data.review.reasons.length > 0 && (
        <div
          className="rounded-lg border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-sm"
          data-testid="emergency-vault-review-reasons"
        >
          <span className="font-medium">{t("emergencyVault.reviewReasonsTitle")}: </span>
          {data.review.reasons
            .map((r) => t(`emergencyVault.reviewReasons.${r}`))
            .join(" · ")}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] p-3 text-sm text-[var(--tr-danger-fg)]"
          data-testid="emergency-vault-error"
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="rounded-lg border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] p-3 text-sm text-[var(--tr-accent-soft-fg)]"
          data-testid="emergency-vault-notice"
        >
          {notice}
        </div>
      )}

      {isFormOpen ? (
        <Card data-testid="emergency-vault-form-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>
                  {editingId
                    ? t("emergencyVault.editItemTitle")
                    : t("emergencyVault.addItemTitle")}
                </CardTitle>
                <CardDescription>
                  {t("emergencyVault.formHint")}
                </CardDescription>
              </div>
              {data && data.items.length > 0 ? (
                <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                  {t("emergencyVault.closeFormBtn")}
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">{t("emergencyVault.fields.section")}</span>
                <select
                  value={section}
                  onChange={(e) => setSection(e.target.value as EmergencySection)}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-section-select"
                >
                  {EMERGENCY_SECTIONS.map((s) => (
                    <option key={s} value={s}>
                      {t(`emergencyVault.sections.${s}`)}
                    </option>
                  ))}
                </select>
              </label>

              {!editingId && (
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    {t("emergencyVault.fields.visibility")}
                  </span>
                  <select
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(e.target.value as "private" | "shared")
                    }
                    className="tr-input px-3 py-2 text-sm"
                    data-testid="emergency-vault-visibility-select"
                  >
                    <option value="private">
                      {t("emergencyVault.visibility.private")}
                    </option>
                    <option value="shared">
                      {t("emergencyVault.visibility.shared")}
                    </option>
                  </select>
                </label>
              )}

              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="font-medium">{t("emergencyVault.fields.label")}</span>
                <input
                  type="text"
                  required
                  maxLength={120}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={t("emergencyVault.placeholders.label")}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-label-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">{t("emergencyVault.fields.contact")}</span>
                <input
                  type="text"
                  maxLength={240}
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  placeholder={t("emergencyVault.placeholders.contact")}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-contact-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">{t("emergencyVault.fields.last4")}</span>
                <input
                  type="text"
                  maxLength={4}
                  pattern="[0-9]{4}"
                  value={last4}
                  onChange={(e) => setLast4(e.target.value)}
                  placeholder="0042"
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-last4-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="font-medium">
                  {t("emergencyVault.fields.instruction")}
                </span>
                <textarea
                  rows={2}
                  maxLength={240}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  placeholder={t("emergencyVault.placeholders.instruction")}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-instruction-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">
                  {t("emergencyVault.fields.location")}
                </span>
                <input
                  type="text"
                  maxLength={240}
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder={t("emergencyVault.placeholders.location")}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-location-input"
                />
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">
                  {t("emergencyVault.fields.reviewOn")}
                </span>
                <input
                  type="date"
                  value={reviewOn}
                  onChange={(e) => setReviewOn(e.target.value)}
                  className="tr-input px-3 py-2 text-sm"
                  data-testid="emergency-vault-review-input"
                />
              </label>

              {section === "crypto" && (
                <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                  <span className="font-medium">
                    {t("emergencyVault.fields.publicAddress")}
                  </span>
                  <input
                    type="text"
                    maxLength={240}
                    value={publicAddress}
                    onChange={(e) => setPublicAddress(e.target.value)}
                    placeholder={t("emergencyVault.placeholders.publicAddress")}
                    className="tr-input px-3 py-2 text-sm font-mono"
                    data-testid="emergency-vault-public-address-input"
                  />
                </label>
              )}

              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={saving}
                  data-testid="emergency-vault-save-btn"
                >
                  {saving
                    ? t("emergencyVault.saving")
                    : editingId
                      ? t("emergencyVault.updateBtn")
                      : t("emergencyVault.saveBtn")}
                </Button>
                {editingId && (
                  <Button type="button" variant="secondary" onClick={resetForm}>
                    {t("emergencyVault.cancelEdit")}
                  </Button>
                )}
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t("emergencyVault.itemsTitle")}</CardTitle>
          <CardDescription>{t("emergencyVault.itemsDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          {loading && !data ? (
            <p className="text-sm opacity-75">{t("dashboard.loadingTitle")}</p>
          ) : !data || data.items.length === 0 ? (
            <StatePanel
              state="empty"
              testId="emergency-vault-empty-state"
              title={t("emergencyVault.emptyTitle")}
              description={t("emergencyVault.emptyDescription")}
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm" data-testid="emergency-vault-items-table">
                <thead>
                  <tr className="border-b border-border">
                    <th className="py-2 pr-2">{t("emergencyVault.export.selectCol")}</th>
                    <th className="py-2 pr-3">{t("emergencyVault.fields.section")}</th>
                    <th className="py-2 pr-3">{t("emergencyVault.fields.label")}</th>
                    <th className="py-2 pr-3">{t("emergencyVault.fields.visibility")}</th>
                    <th className="py-2 pr-3">{t("emergencyVault.fields.last4")}</th>
                    <th className="py-2 pr-3">{t("emergencyVault.fields.reviewOn")}</th>
                    <th className="py-2">{t("emergencyVault.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id} className="border-b border-border/60">
                      <td className="py-2 pr-2">
                        <input
                          type="checkbox"
                          aria-label={item.label}
                          checked={selectedItemIds.includes(item.id)}
                          onChange={() => toggleSelectedItemId(item.id)}
                          data-testid={`emergency-select-item-${item.id}`}
                        />
                      </td>
                      <td className="py-2 pr-3">
                        {t(`emergencyVault.sections.${item.section}`)}
                      </td>
                      <td className="py-2 pr-3">
                        <div className="font-medium">{item.label}</div>
                        {item.contact && (
                          <div className="text-xs opacity-75">{item.contact}</div>
                        )}
                        {item.instruction && (
                          <div className="text-xs opacity-80">{item.instruction}</div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">
                            {t(`emergencyVault.visibility.${item.visibility}`)}
                          </Badge>
                          {exportSelectionMode === "explicit" &&
                          selectedItemIds.includes(item.id) &&
                          !scopeMatchesExportView(item.visibility, exportView) ? (
                            <Badge
                              variant="warn"
                              data-testid={`emergency-item-out-of-scope-${item.id}`}
                            >
                              {t("emergencyVault.export.outOfScopeBadge")}
                            </Badge>
                          ) : null}
                        </div>
                      </td>
                      <td className="py-2 pr-3 font-mono">
                        {item.last4 ? `•••• ${item.last4}` : "—"}
                      </td>
                      <td className="py-2 pr-3">{item.reviewOn ?? "—"}</td>
                      <td className="py-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => handleStartEdit(item)}
                        >
                          {t("emergencyVault.editBtn")}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {data && (
        <Card data-testid="emergency-vault-inventory-card">
          <CardHeader>
            <CardTitle>{t("emergencyVault.inventoryTitle")}</CardTitle>
            <CardDescription>{t("emergencyVault.inventoryDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm">
            {(
              [
                {
                  key: "banks",
                  entries: data.inventory.banks.map((b) => ({
                    id: b.id,
                    title: `${b.name} (${b.currency})`,
                    meta: b.paymentMethods
                      .filter((pm) => pm.last4)
                      .map((pm) => `•••• ${pm.last4}`)
                      .join(", "),
                    visibility: b.visibility,
                  })),
                },
                {
                  key: "brokers",
                  entries: data.inventory.brokers.map((b) => ({
                    id: b.id,
                    title: b.brokerName ? `${b.name} · ${b.brokerName}` : b.name,
                    meta: `${b.taxWrapper} · ${b.currency}`,
                    visibility: b.visibility,
                  })),
                },
                {
                  key: "bonds",
                  entries: data.inventory.bonds.map((b) => ({
                    id: b.id,
                    title: b.series,
                    meta: `${b.units} × (${b.boughtOn})`,
                    visibility: b.visibility,
                  })),
                },
                {
                  key: "crypto",
                  entries: data.inventory.crypto.map((c) => ({
                    id: c.id,
                    title: c.label,
                    meta: c.chain,
                    visibility: c.visibility,
                  })),
                },
                {
                  key: "metals",
                  entries: data.inventory.metals.map((m) => ({
                    id: m.id,
                    title: m.name,
                    meta: `${m.metalCode} · ${m.form} × ${m.units}`,
                    visibility: m.visibility,
                  })),
                },
                {
                  key: "real_estate",
                  entries: data.inventory.realEstate.map((p) => ({
                    id: p.id,
                    title: p.name,
                    meta: p.currency,
                    visibility: p.visibility,
                  })),
                },
                {
                  key: "vehicles",
                  entries: data.inventory.vehicles.map((p) => ({
                    id: p.id,
                    title: p.name,
                    meta: p.currency,
                    visibility: p.visibility,
                  })),
                },
                {
                  key: "loans",
                  entries: data.inventory.loans.map((l) => ({
                    id: l.id,
                    title: l.lender ? `${l.name} · ${l.lender}` : l.name,
                    meta: `${l.loanKind} · ${l.currency}`,
                    visibility: l.visibility,
                  })),
                },
                {
                  key: "policies",
                  entries: data.inventory.policies.map((c) => ({
                    id: c.id,
                    title: c.provider ? `${c.name} · ${c.provider}` : c.name,
                    meta: c.policyNumber ?? c.kind,
                    visibility: c.visibility,
                  })),
                },
              ] as const
            ).map((group) => (
              <div key={group.key} className="rounded-md border border-border p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium">
                    {t(`emergencyVault.sections.${group.key}`)}
                  </div>
                  <span className="text-xs opacity-75">
                    {t("emergencyVault.inventoryCount", { count: group.entries.length })}
                  </span>
                </div>
                {group.entries.length > 0 && (
                  <ul className="space-y-1.5 text-xs">
                    {group.entries.map((entry) => (
                      <li key={entry.id}>
                        <label className="flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-[var(--tr-radius-sm)] px-1.5 py-1.5 transition hover:bg-[var(--tr-surface-2)]">
                          <input
                            type="checkbox"
                            aria-label={entry.title}
                            checked={selectedInventoryIds.includes(entry.id)}
                            onChange={() => toggleSelectedInventoryId(entry.id)}
                            data-testid={`emergency-select-inventory-${entry.id}`}
                            className="mt-1 h-4 w-4 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="font-medium break-words">{entry.title}</div>
                            <div className="opacity-75">
                              {entry.meta ? `${entry.meta} · ` : ""}
                              {t(`emergencyVault.visibility.${entry.visibility}`)}
                            </div>
                            {exportSelectionMode === "explicit" &&
                            selectedInventoryIds.includes(entry.id) &&
                            !scopeMatchesExportView(entry.visibility, exportView) ? (
                              <Badge
                                variant="warn"
                                className="mt-1"
                                data-testid={`emergency-inventory-out-of-scope-${entry.id}`}
                              >
                                {t("emergencyVault.export.outOfScopeBadge")}
                              </Badge>
                            ) : null}
                          </div>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card data-testid="emergency-vault-export-card">
        <CardHeader>
          <CardTitle>{t("emergencyVault.export.title")}</CardTitle>
          <CardDescription>{t("emergencyVault.export.description")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleExportHtml} className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t("emergencyVault.export.scopeLabel")}</span>
              <select
                value={exportView}
                onChange={(e) => setExportView(e.target.value as View)}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid="emergency-export-view-select"
              >
                <option value="mine">{t("emergencyVault.export.views.mine")}</option>
                <option value="ours">{t("emergencyVault.export.views.ours")}</option>
                <option value="all">{t("emergencyVault.export.views.all")}</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t("emergencyVault.export.amountsLabel")}</span>
              <select
                value={exportAmounts}
                onChange={(e) =>
                  setExportAmounts(
                    e.target.value as "none" | "approximate" | "full",
                  )
                }
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid="emergency-export-amounts-select"
              >
                <option value="none">{t("emergencyVault.export.amounts.none")}</option>
                <option value="approximate">
                  {t("emergencyVault.export.amounts.approximate")}
                </option>
                <option value="full">{t("emergencyVault.export.amounts.full")}</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="font-medium">{t("emergencyVault.export.selectionModeLabel")}</span>
              <select
                value={exportSelectionMode}
                onChange={(e) =>
                  setExportSelectionMode(
                    e.target.value as "explicit" | "all_in_view",
                  )
                }
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid="emergency-export-selection-mode-select"
              >
                <option value="explicit">
                  {t("emergencyVault.export.selectionModes.explicit", {
                    items: exportSummary.includedItemIds.length,
                    inventory: exportSummary.includedInventoryIds.length,
                  })}
                </option>
                <option value="all_in_view">
                  {t("emergencyVault.export.selectionModes.allInView")}
                </option>
              </select>
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={exportLocations}
                onChange={(e) => setExportLocations(e.target.checked)}
                data-testid="emergency-export-locations-checkbox"
              />
              <span>{t("emergencyVault.export.includeLocations")}</span>
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={exportAddresses}
                onChange={(e) => setExportAddresses(e.target.checked)}
                data-testid="emergency-export-addresses-checkbox"
              />
              <span>{t("emergencyVault.export.includeAddresses")}</span>
            </label>

            <div
              className="space-y-2 rounded-md border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs sm:col-span-2"
              data-testid="emergency-export-summary"
            >
              <p className="font-semibold">
                {t("emergencyVault.export.summaryTitle")}
              </p>
              {exportScopeLoading || exportSummary.needsScopeSync ? (
                <p
                  className="text-[var(--tr-fg-muted)]"
                  data-testid="emergency-export-scope-syncing"
                >
                  {t("emergencyVault.export.scopeSyncing")}
                </p>
              ) : exportScopeError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 text-[var(--tr-danger)]"
                  data-testid="emergency-export-scope-error"
                >
                  <span>{t("emergencyVault.export.scopeSyncError")}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setExportScopeReloadTick((n) => n + 1)}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              ) : (
                <p>
                  {t("emergencyVault.export.summaryIncluded", {
                    total: exportSummary.totalIncludedCount,
                    items: exportSummary.includedItemIds.length,
                    inventory: exportSummary.includedInventoryIds.length,
                    scope: t(`emergencyVault.export.views.${exportView}`),
                  })}
                </p>
              )}
              {exportSummary.hasScopeMismatch ? (
                <div
                  role="alert"
                  data-testid="emergency-export-scope-mismatch"
                  className="space-y-2 rounded-md border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-2.5 text-[var(--tr-warn-fg)]"
                >
                  <p className="font-medium">
                    {t("emergencyVault.export.scopeMismatchWarning", {
                      excluded: exportSummary.totalExcludedCount,
                      scope: t(`emergencyVault.export.views.${exportView}`),
                    })}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="emergency-export-expand-scope-btn"
                      onClick={() => {
                        setExportView("all");
                        setError(null);
                      }}
                    >
                      {t("emergencyVault.export.expandScopeAction")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="emergency-export-prune-excluded-btn"
                      onClick={handlePruneOutOfScopeSelections}
                    >
                      {t("emergencyVault.export.pruneExcludedAction")}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="font-medium">
                {t("emergencyVault.export.reauthPasswordLabel")}
              </span>
              <input
                type="password"
                autoComplete="current-password"
                required
                value={reauthPassword}
                onChange={(e) => setReauthPassword(e.target.value)}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
                data-testid="emergency-export-reauth-input"
              />
            </label>

            <p className="text-xs opacity-75 sm:col-span-2">
              {t("emergencyVault.export.noAutoDeliveryNotice")}
            </p>

            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="font-medium">
                {t("emergencyVault.bundle.recipientLabel")}
              </span>
              <input
                type="text"
                value={ageRecipient}
                onChange={(e) => setAgeRecipient(e.target.value)}
                placeholder={t("emergencyVault.bundle.recipientPlaceholder")}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
                data-testid="emergency-bundle-recipient-input"
              />
              <span className="text-xs opacity-75">
                {t("emergencyVault.bundle.separateChannelHint")}
              </span>
            </label>

            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <Button
                type="submit"
                variant="primary"
                disabled={
                  exporting ||
                  exportSummary.hasScopeMismatch ||
                  isExportScopeBlocked
                }
                data-testid="emergency-export-html-btn"
              >
                {exporting
                  ? t("emergencyVault.export.exporting")
                  : t("emergencyVault.export.downloadHtmlBtn")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={
                  exporting ||
                  !ageRecipient.trim() ||
                  exportSummary.hasScopeMismatch ||
                  isExportScopeBlocked
                }
                onClick={() => void handleExportAgeBundle()}
                data-testid="emergency-export-age-btn"
              >
                {exporting
                  ? t("emergencyVault.export.exporting")
                  : t("emergencyVault.bundle.downloadAgeBtn")}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
