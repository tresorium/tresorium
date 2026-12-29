import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  formatBpsAsPercentage,
  formatMinorForInput,
  formatMoney,
  MoneyAmount,
  parseLocaleDecimalToMinor,
  parsePercentageToBps,
  StatePanel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  CheckCircle2,
  Link2,
  PiggyBank,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import type { TFunction } from "i18next";
import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  getMemberDisplayName,
  HouseholdMemberPicker,
  TransactionPicker,
  useHouseholdMembers,
} from "../components/EntityPickers.js";
import { getFormattingLocale } from "../i18n.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
export {
  type AllowanceFormConversionInput,
  type AllowanceFormConversionResult,
  convertAllowanceFormToPayload,
} from "./allowancesModel.js";

interface AllowanceJarItem {
  readonly id: string;
  readonly programId: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly bps: number;
  readonly goalMinor: string | null;
  readonly balanceMinor: string;
  readonly revision: string;
}

interface AllowanceSummaryItem {
  readonly id: string;
  readonly alias: string;
  readonly currency: string;
  readonly visibility: "private" | "shared";
  readonly cadence: "none" | "weekly" | "biweekly" | "monthly";
  readonly defaultGrantMinor: string | null;
  readonly nextOn: string | null;
  readonly totalBalanceMinor: string;
  readonly jars: readonly AllowanceJarItem[];
  readonly activeGuardianCount: number;
  readonly revision: string;
}

interface AllowanceGuardianItem {
  readonly id: string;
  readonly programId: string;
  readonly guardianUserId: string;
  readonly assignedByUserId: string;
  readonly status: "active" | "revoked";
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

interface AllowanceEntryItem {
  readonly id: string;
  readonly programId: string;
  readonly jarId: string;
  readonly entryKind: "grant" | "expense" | "cash_payout" | "adjustment";
  readonly occurrence: string | null;
  readonly occurredOn: string;
  readonly minor: string;
  readonly title: string;
  readonly state: "draft" | "approved" | "reconciled" | "rejected" | "voided";
  readonly transactionId: string | null;
  readonly splitId: string | null;
  readonly createdAt: string;
  readonly revision: string;
}

interface AllowanceDetailPayload {
  readonly program: {
    readonly id: string;
    readonly alias: string;
    readonly currency: string;
    readonly visibility: "private" | "shared";
    readonly cadence: "none" | "weekly" | "biweekly" | "monthly";
    readonly defaultGrantMinor: string | null;
    readonly nextOn: string | null;
    readonly totalBalanceMinor: string;
  };
  readonly jars: readonly AllowanceJarItem[];
  readonly guardians: readonly AllowanceGuardianItem[];
  readonly entries: readonly AllowanceEntryItem[];
}

export interface AllowancesProps {
  readonly familyAllowancesEnabled: boolean;
  readonly onOpenSetup: () => void;
}

const INPUT_CLASS =
  "tr-input w-full px-3 py-2 text-sm placeholder:text-[var(--tr-fg-subtle)]";

function formatMinorLocalized(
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

function formatAllowanceEntryTitle(
  entry: AllowanceEntryItem,
  t: TFunction,
): string {
  if (entry.entryKind === "grant") {
    const match = /^Allowance grant(?:\s*\(([^)]+)\))?$/i.exec(
      entry.title.trim(),
    );
    if (match) {
      const period = match[1]?.trim() || entry.occurrence?.trim() || "";
      return period
        ? t("familyAllowances.historyGrantWithPeriod", { period })
        : t("familyAllowances.historyGrantDefault");
    }
  }
  return entry.title;
}

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) throw new Error(`CSRF fetch failed (${res.status})`);
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("Missing CSRF token");
  return data.csrfToken;
}

interface JarDraft {
  name: string;
  pct: string;
  goalAmount: string;
  defaultSlot?: "spending" | "bike" | "savings";
}

function getMemberInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

export function Allowances({
  familyAllowancesEnabled,
  onOpenSetup,
}: AllowancesProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const { members: householdMembers, memberMap } = useHouseholdMembers(
    familyAllowancesEnabled,
  );

  const [loading, setLoading] = React.useState(true);
  const [programs, setPrograms] = React.useState<readonly AllowanceSummaryItem[]>(
    [],
  );
  const [summary, setSummary] = React.useState<{
    programCount: number;
    totalsByCurrency: readonly { currency: string; totalMinor: string }[];
    activeScheduleCount: number;
  }>({ programCount: 0, totalsByCurrency: [], activeScheduleCount: 0 });
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selectedIdRef = React.useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [detail, setDetail] = React.useState<AllowanceDetailPayload | null>(
    null,
  );
  const detailReqSeqRef = React.useRef(0);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [statusMsg, setStatusMsg] = React.useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = React.useState(false);
  const [detailTab, setDetailTab] = React.useState<
    "grant_entry" | "history" | "guardians"
  >("grant_entry");

  // Create form state
  const [alias, setAlias] = React.useState("");
  const [visibility, setVisibility] = React.useState<"shared" | "private">(
    "shared",
  );
  const [currency, setCurrency] = React.useState("PLN");
  const [cadence, setCadence] = React.useState<
    "none" | "weekly" | "biweekly" | "monthly"
  >("monthly");
  const [defaultGrantAmount, setDefaultGrantAmount] = React.useState(() =>
    formatMinorForInput(10_000n, "PLN", fmtLocale),
  );
  const [nextOn, setNextOn] = React.useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [jarDrafts, setJarDrafts] = React.useState<JarDraft[]>(() => [
    {
      name: t("familyAllowances.defaultJarSpending"),
      pct: "60",
      goalAmount: "",
      defaultSlot: "spending",
    },
    {
      name: t("familyAllowances.defaultJarBike"),
      pct: "30",
      goalAmount: formatMinorForInput(30_000n, "PLN", fmtLocale),
      defaultSlot: "bike",
    },
    {
      name: t("familyAllowances.defaultJarSavings"),
      pct: "10",
      goalAmount: "",
      defaultSlot: "savings",
    },
  ]);
  const [creating, setCreating] = React.useState(false);

  // Keep ONLY untouched default jar names localized when UI language switches
  // without ever resetting user-edited bps, goals, or added/removed jars (M4)
  const defaultJarSpending = t("familyAllowances.defaultJarSpending");
  const defaultJarBike = t("familyAllowances.defaultJarBike");
  const defaultJarSavings = t("familyAllowances.defaultJarSavings");
  React.useEffect(() => {
    setJarDrafts((prev) =>
      prev.map((jar) => {
        if (jar.defaultSlot === "spending") {
          return { ...jar, name: defaultJarSpending };
        }
        if (jar.defaultSlot === "bike") {
          return { ...jar, name: defaultJarBike };
        }
        if (jar.defaultSlot === "savings") {
          return { ...jar, name: defaultJarSavings };
        }
        return jar;
      }),
    );
  }, [defaultJarSpending, defaultJarBike, defaultJarSavings]);

  // Grant form state
  const [grantAmount, setGrantAmount] = React.useState(() =>
    formatMinorForInput(10_000n, "PLN", fmtLocale),
  );
  const [grantOccurrence, setGrantOccurrence] = React.useState(() =>
    new Date().toISOString().slice(0, 7),
  );
  const [granting, setGranting] = React.useState(false);

  // Entry form state (guarded against duplicate rapid submissions with stable idempotency key)
  const [entryJarId, setEntryJarId] = React.useState("");
  const [entryKind, setEntryKind] = React.useState<
    "expense" | "cash_payout" | "adjustment"
  >("expense");
  const [entryAmount, setEntryAmount] = React.useState("");
  const [entryTitle, setEntryTitle] = React.useState("");
  const [entryApproveNow, setEntryApproveNow] = React.useState(false);
  const [submittingEntry, setSubmittingEntry] = React.useState(false);
  const entryIdemKeyRef = React.useRef<string | null>(null);
  const resetEntryIdemKey = React.useCallback(() => {
    entryIdemKeyRef.current = null;
  }, []);

  // Reconcile state
  const [reconcileTxIdByEntry, setReconcileTxIdByEntry] = React.useState<
    Record<string, string>
  >({});

  // Guardian state
  const [newGuardianUserId, setNewGuardianUserId] = React.useState("");

  const loadPrograms = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/allowances", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load allowances (${res.status})`);
      const data = (await res.json()) as {
        programs: readonly AllowanceSummaryItem[];
        summary: {
          programCount: number;
          totalsByCurrency: readonly { currency: string; totalMinor: string }[];
          activeScheduleCount: number;
        };
      };
      setPrograms(data.programs);
      setSummary(data.summary);
      if (
        data.programs.length > 0 &&
        (!selectedId || !data.programs.some((p) => p.id === selectedId))
      ) {
        setSelectedId(data.programs[0]!.id);
      } else if (data.programs.length === 0) {
        setSelectedId(null);
        setDetail(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedId]);

  const loadDetail = React.useCallback(async (programId: string) => {
    const seq = (detailReqSeqRef.current += 1);
    try {
      const res = await fetch(`/api/v1/allowances/${programId}`, {
        credentials: "include",
      });
      if (seq !== detailReqSeqRef.current) return;
      if (!res.ok) {
        setDetail(null);
        return;
      }
      const data = (await res.json()) as AllowanceDetailPayload;
      if (seq !== detailReqSeqRef.current) return;
      setDetail(data);
      if (data.jars.length > 0) {
        setEntryJarId((prev) =>
          prev && data.jars.some((j) => j.id === prev) ? prev : data.jars[0]!.id,
        );
      }
      if (data.program.defaultGrantMinor) {
        try {
          setGrantAmount(
            formatMinorForInput(
              BigInt(data.program.defaultGrantMinor),
              data.program.currency,
              fmtLocale,
            ),
          );
        } catch {
          setGrantAmount("");
        }
      }
    } catch (err) {
      if (seq !== detailReqSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [fmtLocale]);

  React.useEffect(() => {
    void loadPrograms();
  }, [loadPrograms]);

  React.useEffect(() => {
    resetEntryIdemKey();
    setEntryAmount("");
    setEntryTitle("");
    setEntryKind("expense");
    setEntryApproveNow(false);
    setReconcileTxIdByEntry({});
    setNewGuardianUserId("");
    setErrorMsg(null);
    if (selectedId) {
      setDetail((prev) => (prev?.program.id === selectedId ? prev : null));
      void loadDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [selectedId, loadDetail, resetEntryIdemKey]);

  const bpsSum = jarDrafts.reduce(
    (acc, j) => acc + (parsePercentageToBps(j.pct) ?? 0),
    0,
  );
  const allJarPctsValid = jarDrafts.every((j) => {
    const bps = parsePercentageToBps(j.pct);
    return bps !== null && bps > 0;
  });

  const handleCreateProgram = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);

    let parsedDefaultGrantMinor: string | null = null;
    if (defaultGrantAmount.trim().length > 0) {
      const m = parseLocaleDecimalToMinor(defaultGrantAmount, currency);
      if (m === null || m <= 0n) {
        setErrorMsg(
          t("familyAllowances.invalidAmount", {
            defaultValue: "Enter a valid positive amount.",
          }),
        );
        return;
      }
      parsedDefaultGrantMinor = m.toString(10);
    }

    const parsedJars: Array<{
      name: string;
      bps: number;
      goalMinor?: string;
    }> = [];
    for (const j of jarDrafts) {
      const bps = parsePercentageToBps(j.pct);
      if (bps === null || bps <= 0) {
        setErrorMsg(
          t("familyAllowances.invalidPercentage", {
            defaultValue: "Enter valid jar percentages summing to 100%.",
          }),
        );
        return;
      }
      let goalMinorStr: string | undefined;
      if (j.goalAmount.trim().length > 0) {
        const gm = parseLocaleDecimalToMinor(j.goalAmount, currency);
        if (gm === null || gm <= 0n) {
          setErrorMsg(
            t("familyAllowances.invalidAmount", {
              defaultValue: "Enter a valid positive amount.",
            }),
          );
          return;
        }
        goalMinorStr = gm.toString(10);
      }
      parsedJars.push({
        name: j.name.trim(),
        bps,
        ...(goalMinorStr ? { goalMinor: goalMinorStr } : {}),
      });
    }

    setCreating(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/allowances", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("allow-create"),
        },
        body: JSON.stringify({
          visibility,
          alias: alias.trim(),
          currency,
          cadence,
          defaultGrantMinor: parsedDefaultGrantMinor,
          nextOn: cadence === "none" ? null : nextOn.trim() || null,
          jars: parsedJars,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        program?: { id: string };
      };
      if (!res.ok) {
        throw new Error(body.message || `Create failed (${res.status})`);
      }
      setAlias("");
      setShowCreateForm(false);
      setStatusMsg(t("familyAllowances.createdSuccess"));
      if (body.program?.id) {
        setSelectedId(body.program.id);
      }
      await loadPrograms();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setErrorMsg(null);
    setStatusMsg(null);
    const parsedGrantMinor = parseLocaleDecimalToMinor(
      grantAmount,
      detail.program.currency,
    );
    if (parsedGrantMinor === null || parsedGrantMinor <= 0n) {
      setErrorMsg(
        t("familyAllowances.invalidAmount", {
          defaultValue: "Enter a valid positive amount.",
        }),
      );
      return;
    }
    setGranting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/allowances/${detail.program.id}/grants`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("allow-grant"),
        },
        body: JSON.stringify({
          amountMinor: parsedGrantMinor.toString(10),
          currency: detail.program.currency,
          occurrence: grantOccurrence.trim(),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        replayed?: boolean;
      };
      if (!res.ok) {
        throw new Error(body.message || `Grant failed (${res.status})`);
      }
      setStatusMsg(
        body.replayed
          ? t("familyAllowances.grantReplayed")
          : t("familyAllowances.grantSuccess"),
      );
      await loadPrograms();
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setGranting(false);
    }
  };

  const handleAddEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !entryJarId || submittingEntry) return;
    setErrorMsg(null);
    setStatusMsg(null);
    const parsedEntryMinor = parseLocaleDecimalToMinor(
      entryAmount,
      detail.program.currency,
    );
    if (parsedEntryMinor === null || parsedEntryMinor === 0n) {
      setErrorMsg(
        t("familyAllowances.invalidAmount", {
          defaultValue: "Enter a valid amount.",
        }),
      );
      return;
    }
    setSubmittingEntry(true);
    try {
      const csrfToken = await fetchCsrfToken();
      if (!entryIdemKeyRef.current) {
        entryIdemKeyRef.current = createIdempotencyKey("allow-entry");
      }
      const res = await fetch(`/api/v1/allowances/${detail.program.id}/entries`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": entryIdemKeyRef.current,
        },
        body: JSON.stringify({
          jarId: entryJarId,
          entryKind,
          amountMinor: parsedEntryMinor.toString(10),
          title: entryTitle.trim(),
          approveImmediately: entryApproveNow,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || `Entry failed (${res.status})`);
      }
      entryIdemKeyRef.current = null;
      setEntryAmount("");
      setEntryTitle("");
      setStatusMsg(t("familyAllowances.entryAdded"));
      await loadPrograms();
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingEntry(false);
    }
  };

  const handleEntryAction = async (
    entryId: string,
    action: "approve" | "reject" | "void",
  ) => {
    if (!detail) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/allowances/${detail.program.id}/entries/${entryId}`,
        {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey(`allow-${action}`),
          },
          body: JSON.stringify({ action }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || `Action failed (${res.status})`);
      }
      await loadPrograms();
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReconcile = async (entry: AllowanceEntryItem) => {
    if (!detail) return;
    const txId = (reconcileTxIdByEntry[entry.id] ?? "").trim();
    if (!txId) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const minorAbs = entry.minor.startsWith("-")
        ? entry.minor.slice(1)
        : entry.minor;
      const res = await fetch(
        `/api/v1/allowances/${detail.program.id}/reconcile`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("allow-reconcile"),
          },
          body: JSON.stringify({
            entryId: entry.id,
            transactionId: txId,
            splitId: null,
            minor: minorAbs,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || `Reconcile failed (${res.status})`);
      }
      setStatusMsg(t("familyAllowances.reconciledSuccess"));
      await loadPrograms();
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAssignGuardian = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !newGuardianUserId.trim()) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/allowances/${detail.program.id}/guardians`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("allow-guardian-add"),
          },
          body: JSON.stringify({ guardianUserId: newGuardianUserId.trim() }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || `Assign failed (${res.status})`);
      }
      setNewGuardianUserId("");
      setStatusMsg(t("familyAllowances.guardianAssigned"));
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeGuardian = async (guardianUserId: string) => {
    if (!detail) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/allowances/${detail.program.id}/guardians/${guardianUserId}/revoke`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("allow-guardian-revoke"),
          },
        },
      );
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || `Revoke failed (${res.status})`);
      }
      setStatusMsg(t("familyAllowances.guardianRevoked"));
      if (selectedIdRef.current === detail.program.id) {
        await loadDetail(detail.program.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const jarNameById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const jar of detail?.jars ?? []) {
      map.set(jar.id, jar.name);
    }
    return map;
  }, [detail]);

  const effectiveAllowanceSubTab = React.useMemo(() => {
    if (!familyAllowancesEnabled) return "disabled";
    if (!detail) return "jars";
    if (detailTab === "guardians" && detail.program.visibility !== "shared") {
      return "jars";
    }
    return detailTab === "grant_entry" ? "jars" : detailTab;
  }, [familyAllowancesEnabled, detail, detailTab]);

  const allowanceSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!familyAllowancesEnabled || loading) return [];
    const sigs: TresoSignalId[] = [];
    if (programs.length === 0) {
      sigs.push("allowances_no_programs");
    }
    return sigs;
  }, [familyAllowancesEnabled, loading, programs.length]);

  useTresoScreen({
    screenId: "family_allowances",
    subTab: effectiveAllowanceSubTab,
    realSignals: allowanceSignals,
    entityHint: "allowance_program",
    dataState: !familyAllowancesEnabled
      ? "disabled"
      : loading
        ? "loading"
        : errorMsg && programs.length === 0
          ? "error"
          : "ready",
  });

  useTresoFocusTarget("allowances.jars", () => {
    setDetailTab("grant_entry");
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-testid="allowance-tab-entry"], [data-testid="allowance-alias-input"], [data-testid="allowances-page"]',
      );
      focusDomElementSafely(el);
    }, 30);
  });

  if (!familyAllowancesEnabled) {
    return (
      <div className="space-y-4" data-testid="allowances-page-disabled">
        <StatePanel
          state="empty"
          title={t("familyAllowances.disabledTitle")}
          description={t("familyAllowances.disabledDescription")}
          action={
            <Button size="sm" onClick={onOpenSetup}>
              {t("familyAllowances.openSetup")}
            </Button>
          }
        />
      </div>
    );
  }

  const isCreateFormOpen = showCreateForm || (!loading && programs.length === 0);
  const activeDetailMatchesSelected =
    detail !== null && detail.program.id === selectedId;

  return (
    <div className="space-y-5" data-testid="allowances-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <PiggyBank
              className="h-5 w-5 text-[var(--tr-accent)]"
              aria-hidden="true"
            />
            <h1 className="tr-heading text-2xl font-bold tracking-tight text-[var(--tr-fg)]">
              {t("familyAllowances.title")}
            </h1>
            <Badge variant="default">
              {t("familyAllowances.activeSchedules", {
                count: summary.activeScheduleCount,
              })}
            </Badge>
          </div>
          <p className="tr-muted text-sm">{t("familyAllowances.description")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "family-allowances" }}
            testId="allowances-help-btn"
          />
          {programs.length > 0 ? (
            <Button
              type="button"
              variant={isCreateFormOpen ? "secondary" : "primary"}
              size="sm"
              onClick={() => setShowCreateForm((v) => !v)}
              data-testid="allowance-toggle-create-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>
                {isCreateFormOpen
                  ? t("familyAllowances.closeCreateForm")
                  : t("familyAllowances.newProgramBtn")}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Card className="p-3.5 sm:p-4">
          <p className="text-xs text-[var(--tr-fg-muted)]">
            {t("familyAllowances.summaryPrograms")}
          </p>
          <p
            className="mt-1 text-xl font-bold tabular-nums text-[var(--tr-fg)]"
            data-testid="allowances-program-count"
          >
            {summary.programCount}
          </p>
        </Card>
        <Card className="p-3.5 sm:p-4">
          <p className="text-xs text-[var(--tr-fg-muted)]">
            {t("familyAllowances.summaryAllocated")}
          </p>
          <p
            className="mt-1 text-xl font-bold tabular-nums text-[var(--tr-fg)] break-words"
            data-testid="allowances-total-allocated"
          >
            {summary.totalsByCurrency.length === 0 ? (
              t("familyAllowances.summaryEmpty")
            ) : (
              <MoneyAmount>
                {summary.totalsByCurrency
                  .map((entry) =>
                    formatMinorLocalized(
                      entry.totalMinor,
                      entry.currency,
                      fmtLocale,
                    ),
                  )
                  .join(" · ")}
              </MoneyAmount>
            )}
          </p>
        </Card>
      </div>

      {errorMsg ? (
        <p
          role="alert"
          aria-live="polite"
          data-testid="allowances-error"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-sm font-medium text-[var(--tr-danger-fg)]"
        >
          {errorMsg}
        </p>
      ) : null}
      {statusMsg ? (
        <p
          role="status"
          aria-live="polite"
          data-testid="allowances-status"
          className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] px-3.5 py-2.5 text-sm font-medium text-[var(--tr-accent-soft-fg)]"
        >
          {statusMsg}
        </p>
      ) : null}

      {/* Create program card — shown automatically when empty, or toggled via "New program" */}
      {isCreateFormOpen ? (
        <Card data-testid="allowance-create-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>{t("familyAllowances.createTitle")}</CardTitle>
                <CardDescription>
                  {t("familyAllowances.createDescription")}
                </CardDescription>
              </div>
              {programs.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowCreateForm(false)}
                >
                  {t("familyAllowances.closeCreateForm")}
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void handleCreateProgram(e)} className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1 text-xs font-medium">
                  <span>{t("familyAllowances.aliasLabel")}</span>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={alias}
                    onChange={(e) => setAlias(e.target.value)}
                    placeholder={t("familyAllowances.aliasPlaceholder")}
                    className={INPUT_CLASS}
                    data-testid="allowance-alias-input"
                  />
                </label>

                <label className="block space-y-1 text-xs font-medium">
                  <span>{t("familyAllowances.visibilityLabel")}</span>
                  <select
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(e.target.value as "shared" | "private")
                    }
                    className={INPUT_CLASS}
                    data-testid="allowance-visibility-select"
                  >
                    <option value="shared">
                      {t("familyAllowances.visibilityShared")}
                    </option>
                    <option value="private">
                      {t("familyAllowances.visibilityPrivate")}
                    </option>
                  </select>
                </label>

                <label className="block space-y-1 text-xs font-medium">
                  <span>{t("familyAllowances.currencyLabel")}</span>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="PLN">PLN</option>
                    <option value="EUR">EUR</option>
                    <option value="USD">USD</option>
                    <option value="GBP">GBP</option>
                  </select>
                </label>

                <label className="block space-y-1 text-xs font-medium">
                  <span>{t("familyAllowances.cadenceLabel")}</span>
                  <select
                    value={cadence}
                    onChange={(e) =>
                      setCadence(
                        e.target.value as
                          | "none"
                          | "weekly"
                          | "biweekly"
                          | "monthly",
                      )
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="monthly">
                      {t("familyAllowances.cadenceMonthly")}
                    </option>
                    <option value="biweekly">
                      {t("familyAllowances.cadenceBiweekly")}
                    </option>
                    <option value="weekly">
                      {t("familyAllowances.cadenceWeekly")}
                    </option>
                    <option value="none">{t("familyAllowances.cadenceNone")}</option>
                  </select>
                </label>

                <label className="block space-y-1 text-xs font-medium">
                  <span>
                    {t("familyAllowances.defaultGrantLabel")} ({currency})
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={defaultGrantAmount}
                    onChange={(e) => setDefaultGrantAmount(e.target.value)}
                    placeholder={formatMinorForInput(10_000n, currency, fmtLocale)}
                    className={INPUT_CLASS}
                    data-testid="allowance-default-grant-input"
                  />
                </label>

                {cadence !== "none" ? (
                  <label className="block space-y-1 text-xs font-medium">
                    <span>{t("familyAllowances.nextOnLabel")}</span>
                    <input
                      type="date"
                      value={nextOn}
                      onChange={(e) => setNextOn(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </label>
                ) : null}
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold">
                    {t("familyAllowances.jarsHeading")}
                  </span>
                  <Badge variant={bpsSum === 10000 && allJarPctsValid ? "accent" : "danger"}>
                    {t("familyAllowances.bpsTotal", {
                      total: formatBpsAsPercentage(bpsSum, fmtLocale),
                    })}
                  </Badge>
                </div>
                {jarDrafts.map((jar, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_120px_140px_auto] sm:items-end"
                  >
                    <label className="block space-y-1 text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      <span>{t("familyAllowances.jarNameAria", { index: idx + 1 })}</span>
                      <input
                        type="text"
                        required
                        value={jar.name}
                        onChange={(e) => {
                          setJarDrafts((prev) =>
                            prev.map((x, i) =>
                              i === idx
                                ? {
                                    name: e.target.value,
                                    pct: x.pct,
                                    goalAmount: x.goalAmount,
                                  }
                                : x,
                            ),
                          );
                        }}
                        placeholder={t("familyAllowances.jarNamePlaceholder")}
                        className={INPUT_CLASS}
                        data-testid={`allowance-jar-name-input-${idx}`}
                      />
                    </label>
                    <label className="block space-y-1 text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      <span>{t("familyAllowances.jarShareAria", { index: idx + 1 })}</span>
                      <div className="relative flex items-center">
                        <input
                          type="text"
                          inputMode="decimal"
                          required
                          value={jar.pct}
                          onChange={(e) =>
                            setJarDrafts((prev) =>
                              prev.map((x, i) =>
                                i === idx ? { ...x, pct: e.target.value } : x,
                              ),
                            )
                          }
                          placeholder={t("familyAllowances.jarBpsPlaceholder")}
                          className={`${INPUT_CLASS} pr-7`}
                          data-testid={`allowance-jar-pct-input-${idx}`}
                        />
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute right-2.5 text-xs text-[var(--tr-fg-muted)]"
                        >
                          %
                        </span>
                      </div>
                    </label>
                    <label className="block space-y-1 text-[11px] font-medium text-[var(--tr-fg-muted)]">
                      <span>{t("familyAllowances.jarGoalAria", { index: idx + 1 })}</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={jar.goalAmount}
                        onChange={(e) =>
                          setJarDrafts((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, goalAmount: e.target.value } : x,
                            ),
                          )
                        }
                        placeholder={t("familyAllowances.jarGoalPlaceholder")}
                        className={INPUT_CLASS}
                      />
                    </label>
                    {jarDrafts.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t("familyAllowances.removeJarAria", {
                          name: jar.name || String(idx + 1),
                        })}
                        onClick={() =>
                          setJarDrafts((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                ))}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setJarDrafts((prev) => [
                        ...prev,
                        { name: "", pct: "10", goalAmount: "" },
                      ])
                    }
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>{t("familyAllowances.addJar")}</span>
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      creating ||
                      !allJarPctsValid ||
                      bpsSum !== 10000 ||
                      !alias.trim()
                    }
                    data-testid="allowance-create-btn"
                  >
                    {creating
                      ? t("familyAllowances.creating")
                      : t("familyAllowances.createSubmit")}
                  </Button>
                </div>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {/* Programs selector & detail — FIRST when programs exist */}
      {loading ? (
        <StatePanel
          state="loading"
          title={t("familyAllowances.title")}
          description={t("familyAllowances.description")}
        />
      ) : programs.length === 0 ? (
        <StatePanel
          state="empty"
          title={t("familyAllowances.emptyTitle")}
          description={t("familyAllowances.emptyDescription")}
        />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {programs.map((p) => (
              <Button
                key={p.id}
                size="sm"
                variant={selectedId === p.id ? "primary" : "secondary"}
                aria-pressed={selectedId === p.id}
                onClick={() => setSelectedId(p.id)}
                data-testid={`allowance-program-tab-${p.id}`}
                className="max-w-full whitespace-normal text-left break-words"
              >
                <span className="break-all sm:break-words">{p.alias}</span>
                <span className="ml-1 shrink-0 text-xs opacity-80">
                  (
                  <MoneyAmount>
                    {formatMinorLocalized(
                      p.totalBalanceMinor,
                      p.currency,
                      fmtLocale,
                    )}
                  </MoneyAmount>
                  )
                </span>
              </Button>
            ))}
          </div>

          {activeDetailMatchesSelected && detail ? (
            <div className="space-y-4" data-testid="allowance-program-detail">
              {/* Jars grid with visual progress bars */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {detail.jars.map((jar) => {
                  const balBig = BigInt(jar.balanceMinor);
                  const goalBig = jar.goalMinor ? BigInt(jar.goalMinor) : null;
                  const pctNum =
                    goalBig && goalBig > 0n
                      ? Math.min(
                          100,
                          Math.max(
                            0,
                            Number((balBig * 100n) / goalBig),
                          ),
                        )
                      : null;
                  const remainingBig =
                    goalBig && goalBig > balBig ? goalBig - balBig : 0n;
                  return (
                    <Card key={jar.id} data-testid={`allowance-jar-${jar.id}`}>
                      <CardHeader className="pb-2">
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <CardTitle className="min-w-0 break-all sm:break-words text-base">
                            {jar.name}
                          </CardTitle>
                          <Badge variant="outline" className="shrink-0">
                            {t("familyAllowances.jarShareBadge", {
                              pct: formatBpsAsPercentage(jar.bps, fmtLocale),
                            })}
                          </Badge>
                        </div>
                      </CardHeader>
                      <CardContent className="space-y-2">
                        <MoneyAmount
                          as="p"
                          className="text-xl font-bold tabular-nums text-[var(--tr-fg)]"
                        >
                          {formatMinorLocalized(
                            jar.balanceMinor,
                            detail.program.currency,
                            fmtLocale,
                          )}
                        </MoneyAmount>
                        {jar.goalMinor && pctNum !== null ? (
                          <div className="space-y-1.5">
                            <progress
                              className="tr-progress"
                              value={pctNum}
                              max={100}
                              aria-label={jar.name}
                              data-testid={`allowance-jar-progress-${jar.id}`}
                            />
                            <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-[var(--tr-fg-muted)]">
                              <span>
                                <MoneyAmount>
                                  {t("familyAllowances.goalProgress", {
                                    goal: formatMinorLocalized(
                                      jar.goalMinor,
                                      detail.program.currency,
                                      fmtLocale,
                                    ),
                                  })}
                                </MoneyAmount>
                              </span>
                              <span className="tabular-nums font-medium">
                                {pctNum}%
                              </span>
                            </div>
                            {remainingBig > 0n ? (
                              <p className="text-[11px] text-[var(--tr-fg-muted)]">
                                <MoneyAmount>
                                  {t("familyAllowances.goalRemaining", {
                                    amount: formatMinorLocalized(
                                      remainingBig.toString(10),
                                      detail.program.currency,
                                      fmtLocale,
                                    ),
                                  })}
                                </MoneyAmount>
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>

              {/* Quick Grant card — always at the top of the child program */}
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Sparkles className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                    <span>
                      {t("familyAllowances.grantForChildTitle", {
                        alias: detail.program.alias,
                      })}
                    </span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <form
                    onSubmit={(e) => void handleGrant(e)}
                    className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-end"
                  >
                    <label className="block space-y-1 text-xs font-medium">
                      <span>
                        {t("familyAllowances.grantAmountLabel")} ({detail.program.currency})
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        required
                        value={grantAmount}
                        onChange={(e) => setGrantAmount(e.target.value)}
                        placeholder={formatMinorForInput(
                          10_000n,
                          detail.program.currency,
                          fmtLocale,
                        )}
                        className={INPUT_CLASS}
                        data-testid="allowance-grant-amount-input"
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium">
                      <span>{t("familyAllowances.grantOccurrenceLabel")}</span>
                      <input
                        type="text"
                        required
                        value={grantOccurrence}
                        onChange={(e) => setGrantOccurrence(e.target.value)}
                        className={INPUT_CLASS}
                        data-testid="allowance-grant-occurrence-input"
                      />
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={granting || !activeDetailMatchesSelected}
                      data-testid="allowance-grant-submit-btn"
                    >
                      {granting
                        ? t("familyAllowances.granting")
                        : t("familyAllowances.grantSubmit")}
                    </Button>
                  </form>
                </CardContent>
              </Card>

              <Tabs
                value={
                  detailTab === "guardians" &&
                  detail.program.visibility !== "shared"
                    ? "grant_entry"
                    : detailTab
                }
                onValueChange={(v) =>
                  setDetailTab(v as "grant_entry" | "history" | "guardians")
                }
                className="space-y-4"
                data-testid="allowance-detail-tabs"
              >
                <TabsList aria-label={detail.program.alias}>
                  <TabsTrigger
                    value="grant_entry"
                    data-testid="allowance-tab-entry"
                  >
                    {t("familyAllowances.entryTitle")}
                  </TabsTrigger>
                  <TabsTrigger
                    value="history"
                    data-testid="allowance-tab-history"
                  >
                    {t("familyAllowances.historyTab", {
                      count: detail.entries.length,
                    })}
                  </TabsTrigger>
                  {detail.program.visibility === "shared" ? (
                    <TabsTrigger
                      value="guardians"
                      data-testid="allowance-tab-guardians"
                    >
                      {t("familyAllowances.guardiansTitle")}
                    </TabsTrigger>
                  ) : null}
                </TabsList>

                <TabsContent value="grant_entry">
                  <Card>
                    <CardHeader>
                      <CardTitle className="text-base">
                        {t("familyAllowances.entryForChildTitle", {
                          alias: detail.program.alias,
                        })}
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <form
                        onSubmit={(e) => void handleAddEntry(e)}
                        className="space-y-3"
                      >
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <label className="block space-y-1 text-xs font-medium">
                            <span>{t("familyAllowances.entryJarLabel")}</span>
                            <select
                              value={entryJarId}
                              onChange={(e) => {
                                resetEntryIdemKey();
                                setEntryJarId(e.target.value);
                              }}
                              className={INPUT_CLASS}
                            >
                              {detail.jars.map((j) => (
                                <option key={j.id} value={j.id}>
                                  {j.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="block space-y-1 text-xs font-medium">
                            <span>{t("familyAllowances.entryKindLabel")}</span>
                            <select
                              value={entryKind}
                              onChange={(e) => {
                                resetEntryIdemKey();
                                setEntryKind(
                                  e.target.value as
                                    | "expense"
                                    | "cash_payout"
                                    | "adjustment",
                                );
                              }}
                              className={INPUT_CLASS}
                            >
                              <option value="expense">
                                {t("familyAllowances.entryKindExpense")}
                              </option>
                              <option value="cash_payout">
                                {t("familyAllowances.entryKindCash")}
                              </option>
                              <option value="adjustment">
                                {t("familyAllowances.entryKindAdjustment")}
                              </option>
                            </select>
                          </label>
                          <label className="block space-y-1 text-xs font-medium">
                            <span>
                              {t("familyAllowances.entryAmountLabel")} ({detail.program.currency})
                            </span>
                            <input
                              type="text"
                              inputMode="decimal"
                              required
                              value={entryAmount}
                              onChange={(e) => {
                                resetEntryIdemKey();
                                setEntryAmount(e.target.value);
                              }}
                              placeholder={formatMinorForInput(
                                2_500n,
                                detail.program.currency,
                                fmtLocale,
                              )}
                              className={INPUT_CLASS}
                              data-testid="allowance-entry-amount-input"
                            />
                          </label>
                          <label className="block space-y-1 text-xs font-medium">
                            <span>{t("familyAllowances.entryLabel")}</span>
                            <input
                              type="text"
                              required
                              value={entryTitle}
                              onChange={(e) => {
                                resetEntryIdemKey();
                                setEntryTitle(e.target.value);
                              }}
                              placeholder={t("familyAllowances.entryLabelPlaceholder")}
                              className={INPUT_CLASS}
                              data-testid="allowance-entry-title-input"
                            />
                          </label>
                        </div>
                        <label className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={entryApproveNow}
                            onChange={(e) => {
                              resetEntryIdemKey();
                              setEntryApproveNow(e.target.checked);
                            }}
                          />
                          <span>{t("familyAllowances.entryApproveNow")}</span>
                        </label>
                        {errorMsg ? (
                          <p
                            role="alert"
                            aria-live="polite"
                            className="text-xs font-medium text-[var(--tr-danger)]"
                          >
                            {errorMsg}
                          </p>
                        ) : statusMsg ? (
                          <p
                            role="status"
                            aria-live="polite"
                            className="text-xs font-medium text-[var(--tr-accent)]"
                          >
                            {statusMsg}
                          </p>
                        ) : null}
                        <Button
                          type="submit"
                          size="sm"
                          disabled={
                            submittingEntry || !activeDetailMatchesSelected
                          }
                          data-testid="allowance-entry-submit-btn"
                        >
                          {submittingEntry
                            ? t("familyAllowances.entrySubmitting")
                            : t("familyAllowances.entrySubmit")}
                        </Button>
                      </form>
                    </CardContent>
                  </Card>
                </TabsContent>

                <TabsContent value="history">
                  <Card>
                    <CardHeader>
                      <CardTitle className="text-base">
                        {t("familyAllowances.historyTitle")}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2">
                      {detail.entries.length === 0 ? (
                        <p className="text-sm text-[var(--tr-fg-muted)]">
                          {t("familyAllowances.noEntries")}
                        </p>
                      ) : (
                        detail.entries.map((entry) => {
                          const jarLabel = jarNameById.get(entry.jarId);
                          return (
                            <div
                              key={entry.id}
                              className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-semibold text-[var(--tr-fg)]">
                                    {formatAllowanceEntryTitle(entry, t)}
                                  </span>
                                  {jarLabel ? (
                                    <Badge variant="outline">{jarLabel}</Badge>
                                  ) : null}
                                  <Badge variant="default">
                                    {entry.state === "draft"
                                      ? t("familyAllowances.statusDraft")
                                      : entry.state === "approved"
                                        ? t("familyAllowances.statusApproved")
                                        : entry.state === "reconciled"
                                          ? t("familyAllowances.statusReconciled")
                                          : entry.state === "rejected"
                                            ? t("familyAllowances.statusRejected")
                                            : t("familyAllowances.statusVoided")}
                                  </Badge>
                                </div>
                                <p className="text-[var(--tr-fg-muted)]">
                                  {entry.occurredOn} ·{" "}
                                  <MoneyAmount>
                                    {formatMinorLocalized(
                                      entry.minor,
                                      detail.program.currency,
                                      fmtLocale,
                                    )}
                                  </MoneyAmount>
                                </p>
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                {entry.state === "draft" ? (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() =>
                                        void handleEntryAction(entry.id, "approve")
                                      }
                                    >
                                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>{t("familyAllowances.approve")}</span>
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        void handleEntryAction(entry.id, "reject")
                                      }
                                    >
                                      {t("familyAllowances.reject")}
                                    </Button>
                                  </>
                                ) : null}
                                {entry.state === "draft" ||
                                entry.state === "approved" ? (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <TransactionPicker
                                      value={reconcileTxIdByEntry[entry.id] ?? ""}
                                      onChange={(txId) =>
                                        setReconcileTxIdByEntry((prev) => ({
                                          ...prev,
                                          [entry.id]: txId,
                                        }))
                                      }
                                      view={
                                        detail.program.visibility === "private"
                                          ? "mine"
                                          : "all"
                                      }
                                      placeholder={t(
                                        "familyAllowances.reconcileTxIdLabel",
                                      )}
                                      className="w-64"
                                      testId={`allowance-reconcile-picker-${entry.id}`}
                                    />
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={!reconcileTxIdByEntry[entry.id]}
                                      onClick={() => void handleReconcile(entry)}
                                    >
                                      <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>{t("familyAllowances.reconcileSubmit")}</span>
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </CardContent>
                  </Card>
                </TabsContent>

                {detail.program.visibility === "shared" ? (
                  <TabsContent value="guardians">
                    <Card>
                      <CardHeader>
                        <CardTitle className="text-base">
                          {t("familyAllowances.guardiansTitle")}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        <div className="space-y-2">
                          {detail.guardians.map((g) => {
                            const member = memberMap.get(g.guardianUserId);
                            const guardianLabel = getMemberDisplayName(
                              member,
                              t("pickers.householdMember"),
                            );
                            return (
                              <div
                                key={g.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-2.5 text-xs"
                              >
                                <div className="flex items-center gap-2">
                                  <span
                                    aria-hidden="true"
                                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--tr-accent-soft)] text-[10px] font-semibold text-[var(--tr-accent-soft-fg)]"
                                  >
                                    {getMemberInitials(guardianLabel)}
                                  </span>
                                  <div className="min-w-0">
                                    <span className="font-medium text-[var(--tr-fg)]">
                                      {guardianLabel}
                                    </span>
                                    {member?.email ? (
                                      <span className="ml-1.5 text-[11px] text-[var(--tr-fg-muted)]">
                                        {member.email}
                                      </span>
                                    ) : null}
                                  </div>
                                  <Badge
                                    variant={
                                      g.status === "active" ? "accent" : "default"
                                    }
                                  >
                                    {g.status === "active"
                                      ? t("familyAllowances.statusActive")
                                      : t("familyAllowances.statusRevoked")}
                                  </Badge>
                                </div>
                                {g.status === "active" &&
                                detail.guardians.filter((x) => x.status === "active")
                                  .length > 1 ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() =>
                                      void handleRevokeGuardian(g.guardianUserId)
                                    }
                                  >
                                    <UserMinus className="h-3.5 w-3.5" aria-hidden="true" />
                                    <span>{t("familyAllowances.revokeGuardian")}</span>
                                  </Button>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                        <form
                          onSubmit={(e) => void handleAssignGuardian(e)}
                          className="flex flex-wrap items-end gap-2"
                        >
                          <div className="min-w-[220px] flex-1 space-y-1 text-xs font-medium">
                            <span className="block">
                              {t("familyAllowances.guardianUserIdLabel")}
                            </span>
                            <HouseholdMemberPicker
                              value={newGuardianUserId}
                              onChange={(userId) => setNewGuardianUserId(userId)}
                              members={householdMembers}
                              excludeUserIds={detail.guardians
                                .filter((g) => g.status === "active")
                                .map((g) => g.guardianUserId)}
                              placeholder={t("familyAllowances.guardianUserIdLabel")}
                              testId="allowance-guardian-picker"
                            />
                          </div>
                          <Button
                            type="submit"
                            size="sm"
                            variant="secondary"
                            disabled={!newGuardianUserId}
                          >
                            <UserPlus className="h-4 w-4" aria-hidden="true" />
                            <span>{t("familyAllowances.assignGuardian")}</span>
                          </Button>
                        </form>
                      </CardContent>
                    </Card>
                  </TabsContent>
                ) : null}
              </Tabs>
            </div>
          ) : null}
        </div>
      )}

      <div
        role="note"
        className="flex items-start gap-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs text-[var(--tr-fg-muted)]"
      >
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-accent)]" aria-hidden="true" />
        <span>{t("familyAllowances.virtualNotice")}</span>
      </div>
    </div>
  );
}
