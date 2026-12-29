import type { View } from "@tresorium/core";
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  formatMoney,
  MoneyAmount,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatePanel,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Landmark,
  Link2,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Unlink,
  Users,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";

export interface BankStatusViewDto {
  readonly provider: "enable_banking";
  readonly configured: boolean;
  readonly source: "env" | "vault" | "injected" | "none";
  readonly appIdMasked: string | null;
  readonly callbackUrl: string;
  readonly canConfigure: boolean;
}

export interface BankAspspViewDto {
  readonly name: string;
  readonly country: string;
  readonly logo: string | null;
  readonly bic: string | null;
  readonly maximumConsentValiditySeconds: number | null;
  readonly psuTypes: readonly ("personal" | "business")[];
  readonly beta: boolean;
}

export interface BankAccountLinkViewDto {
  readonly id: string;
  readonly bankConnectionId: string;
  readonly remoteAccountUid: string;
  readonly accountId: string | null;
  readonly ibanMasked: string | null;
  readonly accountName: string;
  readonly currency: string;
  readonly watermarkDate: string | null;
  readonly lastBalanceMinor: string | null;
  readonly lastBalanceCurrency: string | null;
  readonly lastBalanceAt: string | null;
  readonly pendingCount: number;
  readonly active: boolean;
  readonly createdAt: string;
  readonly revision: string;
}

export interface BankConnectionViewDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly ownerUserId: string;
  readonly visibility: "private" | "shared";
  readonly connectedByUserId: string;
  readonly provider: "enable_banking";
  readonly aspspName: string;
  readonly aspspCountry: string;
  readonly psuType: "personal" | "business";
  readonly status: "active" | "revoking" | "revoked" | "expired" | "error";
  readonly validUntil: string;
  readonly lastSyncAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly nextSyncAt: string | null;
  readonly retryAfterAt: string | null;
  readonly lastErrorCode: string | null;
  readonly lastError: string | null;
  readonly reminderWindowsSent: readonly (14 | 7 | 1)[];
  readonly needsMappingConfirmation: boolean;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly revision: string;
  readonly accounts: readonly BankAccountLinkViewDto[];
}

interface LocalAccountOptionDto {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly visibility: "private" | "shared";
  readonly archivedAt: string | null;
}

export interface BanksProps {
  readonly locale: UiLocaleId;
  readonly workspaceCountry: string;
  readonly view: View;
  readonly onOpenAccounts: () => void;
  readonly onOpenConnectionGuide?: (callbackUrl: string | null) => void;
  readonly onOpenConnections?: () => void;
}

const AIS_COUNTRIES = [
  "PL",
  "DE",
  "FI",
  "EE",
  "LT",
  "LV",
  "SE",
  "NO",
  "DK",
  "FR",
  "NL",
  "ES",
  "IT",
  "AT",
  "BE",
  "IE",
  "CZ",
  "SK",
  "GB",
  "PT",
] as const;

const UNMAPPED_VALUE = "__unmapped__";

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const TEXTAREA_CLASS =
  "min-h-[120px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 font-mono text-xs text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) {
    throw new Error("CSRF_MISSING");
  }
  return data.csrfToken;
}

function formatDateDisplay(iso: string, fmtLocale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(parsed);
}

function formatDateTimeDisplay(iso: string, fmtLocale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function computeConsentRemainingDays(validUntilIso: string): number | null {
  const ms = Date.parse(validUntilIso);
  if (!Number.isFinite(ms)) return null;
  const diffMs = ms - Date.now();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / (24 * 60 * 60 * 1000));
}

function isRetryAfterActive(retryAfterIso: string | null): boolean {
  if (!retryAfterIso) return false;
  const ms = Date.parse(retryAfterIso);
  return Number.isFinite(ms) && ms > Date.now();
}

function initialsForBank(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return "BK";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function resolveInitialCountry(rawCountry: string): string {
  const upper = rawCountry.trim().toUpperCase();
  if ((AIS_COUNTRIES as readonly string[]).includes(upper)) {
    return upper;
  }
  return "PL";
}

function badgeVariantForConnectionStatus(
  status: BankConnectionViewDto["status"],
): "accent" | "warn" | "danger" | "default" {
  switch (status) {
    case "active":
      return "accent";
    case "revoking":
    case "expired":
      return "warn";
    case "error":
      return "danger";
    case "revoked":
    default:
      return "default";
  }
}

export function Banks({
  locale,
  workspaceCountry,
  view,
  onOpenAccounts,
  onOpenConnectionGuide,
  onOpenConnections,
}: BanksProps) {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [loadState, setLoadState] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [bankStatus, setBankStatus] = React.useState<BankStatusViewDto | null>(
    null,
  );
  const [connections, setConnections] = React.useState<
    readonly BankConnectionViewDto[]
  >([]);
  const [localAccounts, setLocalAccounts] = React.useState<
    readonly LocalAccountOptionDto[]
  >([]);
  const [includeRevoked, setIncludeRevoked] = React.useState(false);

  const [country, setCountry] = React.useState<string>(() =>
    resolveInitialCountry(workspaceCountry),
  );
  const [aspspsState, setAspspsState] = React.useState<
    "idle" | "loading" | "ready" | "unconfigured" | "error"
  >("idle");
  const [aspsps, setAspsps] = React.useState<readonly BankAspspViewDto[]>([]);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [targetVisibility, setTargetVisibility] = React.useState<
    "private" | "shared"
  >("private");
  const [connectingBankKey, setConnectingBankKey] = React.useState<
    string | null
  >(null);

  const [configOpen, setConfigOpen] = React.useState(false);
  const [techDetailsOpen, setTechDetailsOpen] = React.useState(false);
  const [cfgAppId, setCfgAppId] = React.useState("");
  const [cfgPrivateKey, setCfgPrivateKey] = React.useState("");
  const [showPrivateKey, setShowPrivateKey] = React.useState(false);
  const [cfgRedirectUrl, setCfgRedirectUrl] = React.useState("");
  const [savingConfig, setSavingConfig] = React.useState(false);
  const [configError, setConfigError] = React.useState<string | null>(null);
  const [copiedCallback, setCopiedCallback] = React.useState(false);
  const appIdInputRef = React.useRef<HTMLInputElement | null>(null);
  const privateKeyInputRef = React.useRef<HTMLInputElement | HTMLTextAreaElement | null>(
    null,
  );

  const closeConfigPanel = React.useCallback(() => {
    setConfigOpen(false);
    setCfgPrivateKey("");
    setShowPrivateKey(false);
    setConfigError(null);
  }, []);

  const handleCopyCallbackUrl = React.useCallback(async (url: string) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        setCopiedCallback(true);
        window.setTimeout(() => setCopiedCallback(false), 2000);
      }
    } catch {
      // ignore clipboard restrictions
    }
  }, []);

  const [mappingDrafts, setMappingDrafts] = React.useState<
    Readonly<Record<string, string>>
  >({});
  const [savingMappingConnId, setSavingMappingConnId] = React.useState<
    string | null
  >(null);
  const [syncingConnId, setSyncingConnId] = React.useState<string | null>(null);
  const [reconnectingConnId, setReconnectingConnId] = React.useState<
    string | null
  >(null);
  const [confirmMappingTargetId, setConfirmMappingTargetId] = React.useState<
    string | null
  >(null);

  const [disconnectTarget, setDisconnectTarget] =
    React.useState<BankConnectionViewDto | null>(null);
  const [disconnecting, setDisconnecting] = React.useState(false);

  const bankSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (loadState !== "ready") return [];
    const out: TresoSignalId[] = [];
    if (connections.some((c) => c.status === "expired")) {
      out.push("banks_connection_expired");
    }
    if (
      connections.some(
        (c) =>
          c.status === "active" &&
          (computeConsentRemainingDays(c.validUntil) ?? 99) <= 14,
      )
    ) {
      out.push("bank_consent_expiring");
    }
    if (connections.some((c) => c.status === "error")) {
      out.push("banks_sync_error");
    }
    return out;
  }, [loadState, connections]);

  const bankSubTab = configOpen
    ? "config"
    : includeRevoked
      ? "revoked"
      : connections.length > 0
        ? "connections"
        : "directory";

  useTresoScreen({
    screenId: "banks",
    subTab: bankSubTab,
    realSignals: bankSignals,
    dataState: loadState,
  });

  const [notice, setNotice] = React.useState<{
    readonly tone: "success" | "error";
    readonly text: string;
  } | null>(null);

  // StrictMode-safe refs: capture single-use callback params/hash ONCE before scrubbing URL
  // so React <StrictMode> double-mount never aborts or drops an in-flight OAuth exchange.
  const callbackExchangeRef = React.useRef<
    Promise<
      | { readonly kind: "success"; readonly needsMappingConfirmation?: boolean }
      | { readonly kind: "error"; readonly code: string | null }
    > | null
  >(null);
  const hashCallbackOutcomeRef = React.useRef<
    | { readonly kind: "connected" }
    | { readonly kind: "reconnected" }
    | { readonly kind: "error"; readonly code: string | null }
    | null
  >(null);
  const autoOpenedReconnectDialogRef = React.useRef(false);

  const loadCoreData = React.useCallback(
    async (signal?: AbortSignal) => {
      setLoadState((prev) => (prev === "ready" ? "ready" : "loading"));
      try {
        const [statusRes, connRes, accRes] = await Promise.all([
          fetch("/api/v1/banks/status", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
          fetch(
            `/api/v1/banks/connections?view=${encodeURIComponent(view)}&includeRevoked=${includeRevoked ? "true" : "false"}`,
            {
              credentials: "include",
              cache: "no-store",
              ...(signal ? { signal } : {}),
            },
          ),
          fetch(`/api/v1/accounts?view=${encodeURIComponent(view)}`, {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
        ]);
        if (signal?.aborted) return;
        if (!statusRes.ok || !connRes.ok) {
          setLoadState("error");
          return;
        }
        const statusJson = (await statusRes.json()) as BankStatusViewDto;
        const connJson = (await connRes.json()) as {
          connections: BankConnectionViewDto[];
        };
        setBankStatus(statusJson);
        setConnections(connJson.connections ?? []);

        const initialDrafts: Record<string, string> = {};
        for (const conn of connJson.connections ?? []) {
          for (const link of conn.accounts) {
            initialDrafts[link.id] = link.accountId ?? UNMAPPED_VALUE;
          }
        }
        setMappingDrafts(initialDrafts);

        if (!autoOpenedReconnectDialogRef.current) {
          const pendingConfirm = (connJson.connections ?? []).find(
            (c) => c.needsMappingConfirmation && c.status !== "revoked",
          );
          if (pendingConfirm) {
            autoOpenedReconnectDialogRef.current = true;
            setConfirmMappingTargetId(pendingConfirm.id);
          }
        }

        if (accRes.ok) {
          const accJson = (await accRes.json()) as {
            accounts?: LocalAccountOptionDto[];
          };
          setLocalAccounts(
            (accJson.accounts ?? []).filter((a) => a.archivedAt === null),
          );
        } else {
          setLocalAccounts([]);
        }
        setLoadState("ready");
      } catch {
        if (signal?.aborted) return;
        setLoadState("error");
      }
    },
    [view, includeRevoked],
  );

  const loadAspsps = React.useCallback(
    async (targetCountry: string, signal?: AbortSignal) => {
      setAspspsState("loading");
      try {
        const res = await fetch(
          `/api/v1/banks/aspsps?country=${encodeURIComponent(targetCountry)}`,
          {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          },
        );
        if (signal?.aborted) return;
        if (res.status === 503) {
          setAspsps([]);
          setAspspsState("unconfigured");
          return;
        }
        if (!res.ok) {
          setAspsps([]);
          setAspspsState("error");
          return;
        }
        const json = (await res.json()) as {
          country: string;
          aspsps: BankAspspViewDto[];
        };
        setAspsps(json.aspsps ?? []);
        setAspspsState("ready");
      } catch {
        if (signal?.aborted) return;
        setAspsps([]);
        setAspspsState("error");
      }
    },
    [],
  );

  const mapCallbackErrorText = React.useCallback(
    (code: string | null | undefined): string => {
      switch (code) {
        case "BANK_AUTHORIZATION_DENIED":
          return t("banks.errors.authorizationDenied");
        case "ENTITLEMENT_LIMIT_REACHED":
          return t("banks.errors.limitReached");
        case "NOT_CONFIGURED":
          return t("banks.errors.notConfigured");
        case "INVALID_BANK_STATE":
        case "INVALID_BANK_SESSION":
          return t("banks.errors.invalidState");
        default:
          return t("banks.errors.generic");
      }
    },
    [t],
  );

  // Handle OAuth callback outcomes:
  // 1) Interactive 302 redirects from GET /api/v1/banks/callback -> /banks#bank_status=connected | #bank_error=...
  // 2) Direct SPA redirects -> /banks?code=...&state=... (deduped via ref so React StrictMode never aborts or wipes state)
  React.useEffect(() => {
    if (typeof window === "undefined") return;

    // Case 1: Hash result from server-side 302 callback redirect (zero secrets in URL)
    if (!hashCallbackOutcomeRef.current && window.location.hash) {
      const hashParams = new URLSearchParams(
        window.location.hash.replace(/^#/, ""),
      );
      const bankStatusParam = hashParams.get("bank_status");
      const bankErrorParam = hashParams.get("bank_error");
      if (bankStatusParam === "connected") {
        hashCallbackOutcomeRef.current = { kind: "connected" };
        window.history.replaceState({}, "", "/banks");
      } else if (bankStatusParam === "reconnected") {
        hashCallbackOutcomeRef.current = { kind: "reconnected" };
        window.history.replaceState({}, "", "/banks");
      } else if (bankErrorParam) {
        hashCallbackOutcomeRef.current = {
          kind: "error",
          code: bankErrorParam,
        };
        window.history.replaceState({}, "", "/banks");
      }
    }

    if (hashCallbackOutcomeRef.current) {
      const outcome = hashCallbackOutcomeRef.current;
      if (outcome.kind === "connected") {
        setNotice({
          tone: "success",
          text: t("banks.callbackSuccess"),
        });
      } else if (outcome.kind === "reconnected") {
        setNotice({
          tone: "success",
          text: t("banks.reconnectCallbackSuccess"),
        });
      } else {
        setNotice({
          tone: "error",
          text: mapCallbackErrorText(outcome.code),
        });
      }
      return;
    }

    // Case 2: Direct SPA callback URL with query params (custom ENABLE_BANKING_REDIRECT_URL -> /banks/callback)
    if (!callbackExchangeRef.current) {
      const params = new URLSearchParams(window.location.search);
      const code = params.get("code");
      const state = params.get("state");
      const oauthError = params.get("error");
      if (!code && !state && !oauthError) return;

      // Scrub query params immediately; exchange runs single-flight without StrictMode abort
      window.history.replaceState({}, "", "/banks");

      const qs = new URLSearchParams();
      if (code) qs.set("code", code);
      if (state) qs.set("state", state);
      if (oauthError) qs.set("error", oauthError);

      callbackExchangeRef.current = (async () => {
        try {
          const res = await fetch(`/api/v1/banks/callback?${qs.toString()}`, {
            credentials: "include",
            cache: "no-store",
            headers: {
              accept: "application/json",
            },
          });
          if (res.ok) {
            const payload = (await res.json().catch(() => null)) as {
              connection?: { needsMappingConfirmation?: boolean };
            } | null;
            return {
              kind: "success" as const,
              needsMappingConfirmation: Boolean(
                payload?.connection?.needsMappingConfirmation,
              ),
            };
          }
          const errJson = (await res.json().catch(() => null)) as {
            code?: string;
          } | null;
          return {
            kind: "error" as const,
            code: errJson?.code ?? "INVALID_BANK_STATE",
          };
        } catch {
          return {
            kind: "error" as const,
            code: null,
          };
        }
      })();
    }

    let cancelled = false;
    void callbackExchangeRef.current.then((outcome) => {
      if (cancelled) return;
      if (outcome.kind === "success") {
        setNotice({
          tone: "success",
          text: outcome.needsMappingConfirmation
            ? t("banks.reconnectCallbackSuccess")
            : t("banks.callbackSuccess"),
        });
        void loadCoreData();
      } else {
        setNotice({
          tone: "error",
          text: mapCallbackErrorText(outcome.code),
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [loadCoreData, mapCallbackErrorText, t]);

  React.useEffect(() => {
    const controller = new AbortController();
    void loadCoreData(controller.signal);
    return () => controller.abort();
  }, [loadCoreData]);

  React.useEffect(() => {
    if (!bankStatus?.configured) {
      setAspsps([]);
      setAspspsState(bankStatus ? "unconfigured" : "idle");
      return;
    }
    const controller = new AbortController();
    void loadAspsps(country, controller.signal);
    return () => controller.abort();
  }, [bankStatus, country, loadAspsps]);

  const filteredAspsps = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return aspsps;
    return aspsps.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.bic?.toLowerCase().includes(q) ?? false),
    );
  }, [aspsps, searchQuery]);

  const handleSaveConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    setNotice(null);
    setConfigError(null);
    if (!cfgAppId.trim()) {
      setConfigError(t("banks.config.missingFields"));
      appIdInputRef.current?.focus();
      return;
    }
    if (!cfgPrivateKey.trim()) {
      setConfigError(t("banks.config.missingFields"));
      privateKeyInputRef.current?.focus();
      return;
    }
    setSavingConfig(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/banks/config", {
        method: "PUT",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("bank-cfg"),
        },
        body: JSON.stringify({
          appId: cfgAppId.trim(),
          privateKeyPem: cfgPrivateKey.trim(),
          ...(cfgRedirectUrl.trim()
            ? { redirectUrl: cfgRedirectUrl.trim() }
            : {}),
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setConfigError(
          errJson?.code === "INVALID_RSA_PRIVATE_KEY"
            ? t("banks.errors.invalidRsaKey")
            : errJson?.code === "BANK_CONFIG_IN_USE"
              ? t("banks.errors.configInUse")
              : t("banks.errors.generic"),
        );
        return;
      }
      const nextStatus = (await res.json()) as BankStatusViewDto;
      setBankStatus(nextStatus);
      setCfgPrivateKey("");
      setShowPrivateKey(false);
      setConfigError(null);
      setConfigOpen(false);
      setNotice({
        tone: "success",
        text: t("banks.config.savedToast"),
      });
    } catch {
      setConfigError(t("banks.errors.generic"));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleConnectBank = async (aspsp: BankAspspViewDto) => {
    setNotice(null);
    const key = `${aspsp.country}:${aspsp.name}`;
    setConnectingBankKey(key);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/banks/connect", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("bank-connect"),
        },
        body: JSON.stringify({
          aspspName: aspsp.name,
          aspspCountry: aspsp.country,
          visibility: targetVisibility,
          psuType: "personal",
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setNotice({
          tone: "error",
          text:
            errJson?.code === "NOT_CONFIGURED"
              ? t("banks.errors.notConfigured")
              : errJson?.code === "ENTITLEMENT_LIMIT_REACHED"
                ? t("banks.errors.limitReached")
                : errJson?.code === "FORBIDDEN"
                  ? t("banks.errors.forbidden")
                  : t("banks.errors.generic"),
        });
        return;
      }
      const data = (await res.json()) as { url?: string };
      if (data.url && data.url.startsWith("https://")) {
        window.location.assign(data.url);
      } else {
        setNotice({
          tone: "error",
          text: t("banks.errors.generic"),
        });
      }
    } catch {
      setNotice({
        tone: "error",
        text: t("banks.errors.generic"),
      });
    } finally {
      setConnectingBankKey(null);
    }
  };

  const handleSaveMapping = async (
    conn: BankConnectionViewDto,
    isReconnectConfirmation = false,
  ) => {
    setNotice(null);
    setSavingMappingConnId(conn.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const mappings = conn.accounts.map((link) => {
        const rawVal = mappingDrafts[link.id] ?? UNMAPPED_VALUE;
        return {
          linkId: link.id,
          accountId: rawVal === UNMAPPED_VALUE ? null : rawVal,
        };
      });
      const res = await fetch(`/api/v1/banks/connections/${conn.id}/accounts`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("bank-map"),
        },
        body: JSON.stringify({ mappings }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setNotice({
          tone: "error",
          text:
            errJson?.code === "ACCOUNT_SCOPE_MISMATCH"
              ? t("banks.errors.scopeMismatch")
              : t("banks.errors.generic"),
        });
        return;
      }
      if (isReconnectConfirmation) {
        setConfirmMappingTargetId(null);
      }
      setNotice({
        tone: "success",
        text: isReconnectConfirmation
          ? t("banks.mappingConfirmedToast")
          : t("banks.mappingSavedToast"),
      });
      await loadCoreData();
    } catch {
      setNotice({
        tone: "error",
        text: t("banks.errors.generic"),
      });
    } finally {
      setSavingMappingConnId(null);
    }
  };

  const handleSyncNow = async (conn: BankConnectionViewDto) => {
    setNotice(null);
    setSyncingConnId(conn.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/banks/connections/${conn.id}/sync`, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("bank-sync"),
        },
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setNotice({
          tone: "error",
          text:
            errJson?.code === "BANK_RATE_LIMITED" || res.status === 429
              ? t("banks.errors.rateLimited")
              : errJson?.code === "BANK_CONSENT_EXPIRED"
                ? t("banks.errors.consentExpired")
                : errJson?.code === "SYNC_CURSOR_LOOP"
                  ? t("banks.errors.cursorLoop")
                  : t("banks.errors.generic"),
        });
        await loadCoreData();
        return;
      }
      const data = (await res.json()) as {
        bookedCount: number;
        pendingCount: number;
        skippedReason: string | null;
      };
      if (data.skippedReason === "rate_limited") {
        setNotice({ tone: "error", text: t("banks.syncRateLimitedToast") });
      } else if (data.skippedReason === "already_running") {
        setNotice({ tone: "success", text: t("banks.syncAlreadyRunningToast") });
      } else if (data.skippedReason === "no_mapped_accounts") {
        setNotice({ tone: "error", text: t("banks.syncNoMappedAccountsToast") });
      } else if (data.skippedReason === "mapping_confirmation_required") {
        setNotice({ tone: "error", text: t("banks.syncMappingRequiredToast") });
      } else if (data.skippedReason === "expired") {
        setNotice({ tone: "error", text: t("banks.errors.consentExpired") });
      } else if (data.bookedCount > 0) {
        setNotice({
          tone: "success",
          text: t("banks.syncSuccessToast", {
            booked: data.bookedCount,
            pending: data.pendingCount,
          }),
        });
      } else {
        setNotice({
          tone: "success",
          text: t("banks.syncUpToDateToast", { pending: data.pendingCount }),
        });
      }
      await loadCoreData();
    } catch {
      setNotice({
        tone: "error",
        text: t("banks.errors.generic"),
      });
    } finally {
      setSyncingConnId(null);
    }
  };

  const handleReconnect = async (conn: BankConnectionViewDto) => {
    setNotice(null);
    setReconnectingConnId(conn.id);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/banks/connections/${conn.id}/reconnect`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("bank-reconnect"),
        },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        setNotice({
          tone: "error",
          text:
            errJson?.code === "NOT_CONFIGURED"
              ? t("banks.errors.notConfigured")
              : errJson?.code === "FORBIDDEN"
                ? t("banks.errors.forbidden")
                : t("banks.errors.generic"),
        });
        return;
      }
      const data = (await res.json()) as { url?: string };
      if (data.url && data.url.startsWith("https://")) {
        window.location.assign(data.url);
      } else {
        setNotice({
          tone: "error",
          text: t("banks.errors.generic"),
        });
      }
    } catch {
      setNotice({
        tone: "error",
        text: t("banks.errors.generic"),
      });
    } finally {
      setReconnectingConnId(null);
    }
  };

  const handleConfirmDisconnect = async () => {
    if (!disconnectTarget) return;
    setNotice(null);
    setDisconnecting(true);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(
        `/api/v1/banks/connections/${disconnectTarget.id}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("bank-disconnect"),
          },
        },
      );
      if (!res.ok) {
        setNotice({
          tone: "error",
          text: t("banks.errors.generic"),
        });
        return;
      }
      const data = (await res.json()) as {
        remoteRevoked: boolean;
        retryQueued: boolean;
      };
      setDisconnectTarget(null);
      setNotice({
        tone: "success",
        text: data.retryQueued
          ? t("banks.disconnectDialog.retryQueuedToast")
          : t("banks.disconnectDialog.revokedToast"),
      });
      await loadCoreData();
    } catch {
      setNotice({
        tone: "error",
        text: t("banks.errors.generic"),
      });
    } finally {
      setDisconnecting(false);
    }
  };

  if (loadState === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="banks-loading-state"
        title={t("banks.loadingTitle")}
        description={t("banks.loadingDescription")}
      />
    );
  }

  if (loadState === "error") {
    return (
      <StatePanel
        state="error"
        testId="banks-error-state"
        title={t("banks.errorTitle")}
        description={t("banks.errorDescription")}
        action={
          <Button
            variant="primary"
            size="sm"
            onClick={() => void loadCoreData()}
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="banks-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight">
              {t("banks.title")}
            </h1>
            <Badge variant="accent" className="inline-flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("banks.readOnlyBadge")}</span>
            </Badge>
          </div>
          <p className="tr-muted max-w-3xl text-sm">{t("banks.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenConnectionGuide ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="banks-treso-guide-btn"
              onClick={() =>
                onOpenConnectionGuide(bankStatus?.callbackUrl ?? null)
              }
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>{t("banks.connectWithTreso")}</span>
            </Button>
          ) : null}
          {bankStatus?.canConfigure ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-expanded={configOpen}
              data-testid="banks-toggle-config-btn"
              onClick={() => {
                if (configOpen) {
                  closeConfigPanel();
                } else {
                  setConfigError(null);
                  setConfigOpen(true);
                }
              }}
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>{t("banks.config.toggleButton")}</span>
            </Button>
          ) : null}
          {onOpenConnections ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="banks-open-connections-btn"
              onClick={onOpenConnections}
            >
              <span>{t("banks.openConnectionsHub")}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="banks-refresh-btn"
            onClick={() => {
              void loadCoreData();
              if (bankStatus?.configured) {
                void loadAspsps(country);
              }
            }}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("banks.refresh")}</span>
          </Button>
        </div>
      </div>

      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="banks-notice"
          className={
            notice.tone === "error"
              ? "flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger-fg)]"
              : "flex items-start gap-2.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-4 py-3 text-sm text-[var(--tr-success-fg)]"
          }
        >
          {notice.tone === "error" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{notice.text}</span>
        </div>
      ) : null}

      {/* Household-friendly setup prompt OR owner vault configuration drawer */}
      {bankStatus && (!bankStatus.configured || configOpen) ? (
        <Card data-testid="banks-config-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[var(--tr-accent)]" aria-hidden="true" />
                <CardTitle>
                  {bankStatus.configured
                    ? t("banks.config.updateTitle")
                    : t("banks.config.notConfiguredTitle")}
                </CardTitle>
              </div>
              <Badge variant={bankStatus.configured ? "accent" : "warn"}>
                {bankStatus.configured
                  ? t("banks.config.configuredBadge")
                  : t("banks.config.notConfiguredBadge")}
              </Badge>
            </div>
            <CardDescription>
              {t("banks.config.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!configOpen && !bankStatus.configured ? (
              <div className="space-y-3">
                <p className="tr-muted text-sm leading-relaxed">
                  {t("banks.config.calmIntro")}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {onOpenConnectionGuide ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={() =>
                        onOpenConnectionGuide(bankStatus.callbackUrl ?? null)
                      }
                    >
                      <Sparkles className="h-4 w-4" aria-hidden="true" />
                      <span>{t("banks.connectWithTreso")}</span>
                    </Button>
                  ) : null}
                  {bankStatus.canConfigure ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="banks-open-manual-config-btn"
                      onClick={() => {
                        setConfigError(null);
                        setConfigOpen(true);
                      }}
                    >
                      <KeyRound className="h-4 w-4" aria-hidden="true" />
                      <span>{t("banks.config.manualSetupButton")}</span>
                    </Button>
                  ) : (
                    <p className="tr-muted text-xs">
                      {t("banks.config.ownerOnlyHint")}
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <>
                <Collapsible
                  open={techDetailsOpen}
                  onOpenChange={setTechDetailsOpen}
                  className="rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 text-xs"
                >
                  <CollapsibleTrigger
                    data-testid="banks-tech-details-toggle"
                    className="flex w-full items-center justify-between gap-2 font-semibold text-[var(--tr-fg)]"
                  >
                    <span>{t("banks.config.technicalDetailsToggle")}</span>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 transition-transform ${techDetailsOpen ? "rotate-180" : ""}`}
                      aria-hidden="true"
                    />
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-2.5 space-y-2 border-t border-[var(--tr-border)] pt-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold text-[var(--tr-fg)]">
                        {t("banks.config.callbackUrlLabel")}
                      </p>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="banks-copy-callback-btn"
                        onClick={() =>
                          void handleCopyCallbackUrl(bankStatus.callbackUrl)
                        }
                      >
                        {copiedCallback ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {copiedCallback
                            ? t("banks.config.copiedCallback")
                            : t("banks.config.copyCallback")}
                        </span>
                      </Button>
                    </div>
                    <p className="font-mono break-all text-[var(--tr-fg-muted)]">
                      {bankStatus.callbackUrl}
                    </p>
                    <p className="tr-muted">{t("banks.config.envHint")}</p>
                  </CollapsibleContent>
                </Collapsible>

                {bankStatus.canConfigure ? (
                  <form onSubmit={handleSaveConfig} className="space-y-3.5">
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="bank-cfg-app-id"
                          className="text-xs font-semibold uppercase tracking-wide tr-muted"
                        >
                          {t("banks.config.appIdLabel")}
                        </label>
                        <input
                          ref={appIdInputRef}
                          id="bank-cfg-app-id"
                          type="text"
                          value={cfgAppId}
                          onChange={(e) => {
                            setCfgAppId(e.target.value);
                            setConfigError(null);
                          }}
                          placeholder={t("banks.config.appIdPlaceholder")}
                          className={INPUT_CLASS}
                          autoComplete="off"
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="bank-cfg-redirect"
                          className="text-xs font-semibold uppercase tracking-wide tr-muted"
                        >
                          {t("banks.config.redirectOverrideLabel")}
                        </label>
                        <input
                          id="bank-cfg-redirect"
                          type="url"
                          value={cfgRedirectUrl}
                          onChange={(e) => setCfgRedirectUrl(e.target.value)}
                          placeholder={bankStatus.callbackUrl}
                          className={INPUT_CLASS}
                          autoComplete="off"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label
                          htmlFor="bank-cfg-private-key"
                          className="text-xs font-semibold uppercase tracking-wide tr-muted"
                        >
                          {t("banks.config.privateKeyLabel")}
                        </label>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            data-testid="banks-toggle-key-visibility"
                            aria-pressed={showPrivateKey}
                            onClick={() => setShowPrivateKey((v) => !v)}
                          >
                            {showPrivateKey ? (
                              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            <span>
                              {showPrivateKey
                                ? t("banks.config.hidePrivateKey")
                                : t("banks.config.showPrivateKey")}
                            </span>
                          </Button>
                          {cfgPrivateKey ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid="banks-clear-key-btn"
                              onClick={() => {
                                setCfgPrivateKey("");
                                setConfigError(null);
                              }}
                            >
                              {t("banks.config.clearPrivateKey")}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <textarea
                        ref={(node) => {
                          privateKeyInputRef.current = node;
                        }}
                        id="bank-cfg-private-key"
                        data-testid="banks-private-key-input"
                        data-masked={showPrivateKey ? "false" : "true"}
                        rows={4}
                        value={cfgPrivateKey}
                        onChange={(e) => {
                          setCfgPrivateKey(e.target.value);
                          setConfigError(null);
                        }}
                        placeholder={
                          showPrivateKey
                            ? t("banks.config.privateKeyPlaceholder")
                            : t("banks.config.privateKeyMaskedPlaceholder")
                        }
                        className={`${TEXTAREA_CLASS}${showPrivateKey ? "" : " tr-masked-textarea"}`}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                      />
                      <p className="tr-muted text-xs">
                        {t("banks.config.vaultSealNote")}
                      </p>
                    </div>

                    {configError ? (
                      <div
                        role="alert"
                        aria-live="polite"
                        data-testid="banks-config-error"
                        className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2 text-xs text-[var(--tr-danger-fg)]"
                      >
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{configError}</span>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        disabled={savingConfig}
                        data-testid="banks-save-config-btn"
                      >
                        <Lock className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {savingConfig
                            ? t("common.saving")
                            : t("banks.config.saveButton")}
                        </span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="banks-cancel-config-btn"
                        onClick={closeConfigPanel}
                      >
                        {t("common.cancel")}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <p className="tr-muted text-sm">
                    {t("banks.config.ownerOnlyHint")}
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Connected banks & account-to-scope mapping */}
      <Card data-testid="banks-connections-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <CardTitle>{t("banks.connections.title")}</CardTitle>
              <CardDescription>
                {t("banks.connections.description")}
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="default">
                {t("banks.connections.count", { count: connections.length })}
              </Badge>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="banks-toggle-revoked-btn"
                onClick={() => setIncludeRevoked((prev) => !prev)}
              >
                {includeRevoked
                  ? t("banks.connections.hideRevoked")
                  : t("banks.connections.showRevoked")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {connections.length === 0 ? (
            <StatePanel
              state="empty"
              testId="banks-connections-empty"
              title={t("banks.connections.emptyTitle")}
              description={
                bankStatus?.configured
                  ? t("banks.connections.emptyDescription")
                  : t("banks.connections.emptyNotConfiguredDescription")
              }
            />
          ) : (
            <div className="space-y-4">
              {connections.map((conn) => {
                const sameScopeAccounts = localAccounts.filter(
                  (acc) => acc.visibility === conn.visibility,
                );
                const isRevoked = conn.status === "revoked";
                const isRevoking = conn.status === "revoking";
                const canMutate = !isRevoked && !isRevoking;
                const remainingDays = computeConsentRemainingDays(
                  conn.validUntil,
                );
                const isExpired =
                  conn.status === "expired" ||
                  (remainingDays !== null && remainingDays <= 0);
                const isExpiringSoon =
                  !isExpired &&
                  !isRevoked &&
                  remainingDays !== null &&
                  remainingDays <= 14;
                const retryActive = isRetryAfterActive(conn.retryAfterAt);
                const hasMappedAccount = conn.accounts.some(
                  (a) => a.accountId !== null,
                );
                const totalPending = conn.accounts.reduce(
                  (sum, a) => sum + a.pendingCount,
                  0,
                );
                const showReconnect =
                  canMutate &&
                  (isExpired || conn.status === "error" || isExpiringSoon);

                return (
                  <div
                    key={conn.id}
                    data-testid={`bank-connection-${conn.id}`}
                    className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-4 space-y-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] text-xs font-bold text-[var(--tr-fg)]">
                          {initialsForBank(conn.aspspName)}
                        </div>
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-semibold">
                              {conn.aspspName}
                            </h3>
                            <Badge variant="default">{conn.aspspCountry}</Badge>
                            <Badge
                              variant={badgeVariantForConnectionStatus(
                                conn.status,
                              )}
                            >
                              {t(`banks.status.${conn.status}`)}
                            </Badge>
                            {conn.needsMappingConfirmation ? (
                              <Badge
                                variant="warn"
                                data-testid={`bank-needs-confirm-${conn.id}`}
                              >
                                {t("banks.connections.needsConfirmationBadge")}
                              </Badge>
                            ) : null}
                            <Badge
                              variant="default"
                              className="inline-flex items-center gap-1"
                            >
                              {conn.visibility === "private" ? (
                                <Lock className="h-3 w-3" aria-hidden="true" />
                              ) : (
                                <Users className="h-3 w-3" aria-hidden="true" />
                              )}
                              <span>
                                {conn.visibility === "private"
                                  ? t("banks.scope.private")
                                  : t("banks.scope.shared")}
                              </span>
                            </Badge>
                          </div>
                          <p className="tr-muted text-xs">
                            {t("banks.connections.validUntil", {
                              date: formatDateDisplay(
                                conn.validUntil,
                                fmtLocale,
                              ),
                            })}
                            {conn.lastSuccessAt
                              ? ` · ${t("banks.connections.lastSynced", {
                                  date: formatDateTimeDisplay(
                                    conn.lastSuccessAt,
                                    fmtLocale,
                                  ),
                                })}`
                              : ""}
                            {conn.lastSyncAt &&
                            conn.lastSyncAt !== conn.lastSuccessAt
                              ? ` · ${t("banks.connections.lastSyncAttempt", {
                                  date: formatDateTimeDisplay(
                                    conn.lastSyncAt,
                                    fmtLocale,
                                  ),
                                })}`
                              : ""}
                            {conn.nextSyncAt && !isRevoked && !isExpired
                              ? ` · ${t("banks.connections.nextSync", {
                                  date: formatDateTimeDisplay(
                                    conn.nextSyncAt,
                                    fmtLocale,
                                  ),
                                })}`
                              : ""}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {canMutate && conn.needsMappingConfirmation ? (
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            data-testid={`bank-open-confirm-btn-${conn.id}`}
                            onClick={() => setConfirmMappingTargetId(conn.id)}
                          >
                            <Link2 className="h-4 w-4" aria-hidden="true" />
                            <span>
                              {t("banks.connections.confirmMappingButton")}
                            </span>
                          </Button>
                        ) : null}

                        {canMutate &&
                        !isExpired &&
                        !conn.needsMappingConfirmation ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={
                              syncingConnId === conn.id ||
                              retryActive ||
                              !hasMappedAccount
                            }
                            data-testid={`bank-sync-now-btn-${conn.id}`}
                            onClick={() => void handleSyncNow(conn)}
                          >
                            <RefreshCw
                              className={
                                syncingConnId === conn.id
                                  ? "h-4 w-4 animate-spin"
                                  : "h-4 w-4"
                              }
                              aria-hidden="true"
                            />
                            <span>
                              {syncingConnId === conn.id
                                ? t("banks.connections.syncing")
                                : t("banks.connections.syncNow")}
                            </span>
                          </Button>
                        ) : null}

                        {showReconnect ? (
                          <Button
                            type="button"
                            variant={
                              isExpired ||
                              (remainingDays !== null && remainingDays <= 7)
                                ? "primary"
                                : "secondary"
                            }
                            size="sm"
                            disabled={reconnectingConnId !== null}
                            data-testid={`bank-reconnect-btn-${conn.id}`}
                            onClick={() => void handleReconnect(conn)}
                          >
                            <RotateCcw
                              className="h-4 w-4"
                              aria-hidden="true"
                            />
                            <span>
                              {reconnectingConnId === conn.id
                                ? t("banks.connections.reconnecting")
                                : t("banks.connections.reconnect")}
                            </span>
                          </Button>
                        ) : null}

                        {!isRevoked ? (
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            data-testid={`bank-disconnect-btn-${conn.id}`}
                            onClick={() => setDisconnectTarget(conn)}
                          >
                            <Unlink className="h-4 w-4" aria-hidden="true" />
                            <span>{t("banks.connections.disconnect")}</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {/* Consent expiry / renewal / confirmation / Retry-After / error callouts */}
                    {conn.needsMappingConfirmation && canMutate ? (
                      <div
                        role="status"
                        data-testid={`bank-confirm-banner-${conn.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-fg)]"
                      >
                        <div className="flex items-start gap-2">
                          <Link2
                            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                            aria-hidden="true"
                          />
                          <span>
                            {t("banks.connections.needsConfirmationBanner")}
                          </span>
                        </div>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          onClick={() => setConfirmMappingTargetId(conn.id)}
                        >
                          {t("banks.connections.confirmMappingButton")}
                        </Button>
                      </div>
                    ) : null}

                    {isExpired && !isRevoked ? (
                      <div
                        role="alert"
                        data-testid={`bank-expired-banner-${conn.id}`}
                        className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-danger-fg)]"
                      >
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden="true"
                        />
                        <span>{t("banks.connections.expiredBanner")}</span>
                      </div>
                    ) : isExpiringSoon && remainingDays !== null ? (
                      <div
                        role="status"
                        data-testid={`bank-expiring-banner-${conn.id}`}
                        className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-fg)]"
                      >
                        <Clock
                          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                          aria-hidden="true"
                        />
                        <span>
                          {remainingDays <= 1
                            ? t("banks.connections.expiringTomorrow")
                            : t("banks.connections.expiringInDays", {
                                days: remainingDays,
                              })}
                        </span>
                      </div>
                    ) : null}

                    {retryActive && conn.retryAfterAt ? (
                      <div
                        role="status"
                        data-testid={`bank-retry-after-banner-${conn.id}`}
                        className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-fg)]"
                      >
                        <Clock
                          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                          aria-hidden="true"
                        />
                        <span>
                          {t("banks.connections.retryAfterNotice", {
                            time: formatDateTimeDisplay(
                              conn.retryAfterAt,
                              fmtLocale,
                            ),
                          })}
                        </span>
                      </div>
                    ) : null}

                    {conn.lastError ? (
                      <div
                        role="alert"
                        data-testid={`bank-error-banner-${conn.id}`}
                        className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--tr-danger-fg)]"
                      >
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="break-words">{conn.lastError}</span>
                      </div>
                    ) : null}

                    {/* Account-to-scope mapping rows */}
                    {conn.accounts.length > 0 ? (
                      <div className="space-y-2.5 border-t border-[var(--tr-border)] pt-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold uppercase tracking-wide tr-muted">
                            {t("banks.connections.linkedAccountsTitle")}
                          </p>
                          {canMutate && sameScopeAccounts.length === 0 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={onOpenAccounts}
                            >
                              {t("banks.connections.createLocalAccountCta")}
                            </Button>
                          ) : null}
                        </div>

                        <div className="space-y-2">
                          {conn.accounts.map((link) => (
                            <div
                              key={link.id}
                              className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium truncate">
                                    {link.accountName}
                                  </span>
                                  <Badge variant="default">
                                    {link.currency}
                                  </Badge>
                                  {link.lastBalanceMinor !== null &&
                                  link.lastBalanceCurrency ? (
                                    <span
                                      className="text-xs font-mono tr-tabular tr-muted"
                                      data-testid={`bank-link-balance-${link.id}`}
                                    >
                                      <MoneyAmount>
                                        {formatMoney(
                                          {
                                            minor: BigInt(link.lastBalanceMinor),
                                            currency: link.lastBalanceCurrency,
                                          },
                                          fmtLocale,
                                        )}
                                      </MoneyAmount>
                                    </span>
                                  ) : null}
                                  {link.pendingCount > 0 ? (
                                    <Badge
                                      variant="warn"
                                      data-testid={`bank-link-pending-${link.id}`}
                                    >
                                      {t("banks.connections.pendingBadge", {
                                        count: link.pendingCount,
                                      })}
                                    </Badge>
                                  ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                  {link.ibanMasked ? (
                                    <p className="font-mono text-xs tr-muted">
                                      {link.ibanMasked}
                                    </p>
                                  ) : null}
                                  {link.watermarkDate ? (
                                    <p className="text-xs tr-muted">
                                      {t("banks.connections.watermarkThrough", {
                                        date: formatDateDisplay(
                                          `${link.watermarkDate}T00:00:00.000Z`,
                                          fmtLocale,
                                        ),
                                      })}
                                    </p>
                                  ) : null}
                                </div>
                              </div>

                              <div className="w-full sm:w-64">
                                <Select
                                  value={
                                    mappingDrafts[link.id] ?? UNMAPPED_VALUE
                                  }
                                  onValueChange={(nextVal) =>
                                    setMappingDrafts((prev) => ({
                                      ...prev,
                                      [link.id]: nextVal,
                                    }))
                                  }
                                  disabled={!canMutate}
                                >
                                  <SelectTrigger
                                    aria-label={t(
                                      "banks.connections.mapAccountLabel",
                                    )}
                                  >
                                    <SelectValue
                                      placeholder={t(
                                        "banks.connections.unmappedOption",
                                      )}
                                    />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectGroup>
                                      <SelectItem value={UNMAPPED_VALUE}>
                                        {t("banks.connections.unmappedOption")}
                                      </SelectItem>
                                      {sameScopeAccounts.map((acc) => (
                                        <SelectItem key={acc.id} value={acc.id}>
                                          {acc.name} ({acc.currency})
                                        </SelectItem>
                                      ))}
                                    </SelectGroup>
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                          ))}
                        </div>

                        {totalPending > 0 ? (
                          <p className="tr-muted text-xs">
                            {t("banks.connections.pendingHint")}
                          </p>
                        ) : null}

                        {canMutate ? (
                          <div className="flex justify-end pt-1">
                            <Button
                              type="button"
                              variant={
                                conn.needsMappingConfirmation
                                  ? "primary"
                                  : "secondary"
                              }
                              size="sm"
                              disabled={savingMappingConnId === conn.id}
                              data-testid={`bank-save-mapping-btn-${conn.id}`}
                              onClick={() =>
                                void handleSaveMapping(
                                  conn,
                                  conn.needsMappingConfirmation,
                                )
                              }
                            >
                              <Link2 className="h-4 w-4" aria-hidden="true" />
                              <span>
                                {savingMappingConnId === conn.id
                                  ? t("common.saving")
                                  : conn.needsMappingConfirmation
                                    ? t("banks.reconnectDialog.confirm")
                                    : t("banks.connections.saveMapping")}
                              </span>
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Real ASPSP Directory (strictly shown when Enable Banking is configured — ZERO fake/demo banks) */}
      {bankStatus?.configured ? (
        <Card data-testid="banks-directory-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <CardTitle>{t("banks.directory.title")}</CardTitle>
                <CardDescription>
                  {t("banks.directory.description")}
                </CardDescription>
              </div>
              <Badge variant="default" className="inline-flex items-center gap-1">
                <Landmark className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("banks.directory.providerBadge")}</span>
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 md:grid-cols-3">
              <div className="space-y-1">
                <label className="text-xs font-semibold uppercase tracking-wide tr-muted">
                  {t("banks.directory.countryLabel")}
                </label>
                <Select value={country} onValueChange={setCountry}>
                  <SelectTrigger
                    aria-label={t("banks.directory.countryLabel")}
                    data-testid="banks-country-select"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {AIS_COUNTRIES.map((cc) => (
                        <SelectItem key={cc} value={cc}>
                          {cc}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold uppercase tracking-wide tr-muted">
                  {t("banks.directory.scopeLabel")}
                </label>
                <Select
                  value={targetVisibility}
                  onValueChange={(val) =>
                    setTargetVisibility(
                      val === "shared" ? "shared" : "private",
                    )
                  }
                >
                  <SelectTrigger
                    aria-label={t("banks.directory.scopeLabel")}
                    data-testid="banks-scope-select"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="private">
                        {t("banks.scope.privateOption")}
                      </SelectItem>
                      <SelectItem value="shared">
                        {t("banks.scope.sharedOption")}
                      </SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="banks-aspsp-search"
                  className="text-xs font-semibold uppercase tracking-wide tr-muted"
                >
                  {t("banks.directory.searchLabel")}
                </label>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--tr-fg-subtle)]"
                    aria-hidden="true"
                  />
                  <input
                    id="banks-aspsp-search"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t("banks.directory.searchPlaceholder")}
                    className={`${INPUT_CLASS} pl-9`}
                    data-testid="banks-search-input"
                  />
                </div>
              </div>
            </div>

            {aspspsState === "loading" ? (
              <StatePanel
                state="loading"
                title={t("banks.directory.loadingTitle")}
                description={t("banks.directory.loadingDescription", {
                  country,
                })}
              />
            ) : aspspsState === "error" ? (
              <StatePanel
                state="error"
                title={t("banks.directory.errorTitle")}
                description={t("banks.directory.errorDescription")}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadAspsps(country)}
                  >
                    {t("common.retry")}
                  </Button>
                }
              />
            ) : filteredAspsps.length === 0 ? (
              <StatePanel
                state="empty"
                title={t("banks.directory.emptyTitle")}
                description={t("banks.directory.emptyDescription", { country })}
              />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {filteredAspsps.map((bank) => {
                  const bankKey = `${bank.country}:${bank.name}`;
                  const isConnecting = connectingBankKey === bankKey;
                  return (
                    <div
                      key={bankKey}
                      className="flex flex-col justify-between gap-3 rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-3.5 transition hover:border-[var(--tr-border-strong)]"
                    >
                      <div className="flex items-start gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] text-xs font-bold">
                          {initialsForBank(bank.name)}
                        </div>
                        <div className="min-w-0 space-y-1">
                          <p className="text-sm font-semibold truncate">
                            {bank.name}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {bank.bic ? (
                              <span className="font-mono text-[11px] tr-muted">
                                {bank.bic}
                              </span>
                            ) : null}
                            {bank.beta ? (
                              <Badge variant="warn">Beta</Badge>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        className="w-full"
                        disabled={connectingBankKey !== null}
                        onClick={() => void handleConnectBank(bank)}
                      >
                        <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {isConnecting
                            ? t("banks.directory.connecting")
                            : t("banks.directory.connectButton")}
                        </span>
                        <ExternalLink
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Explicit Reconnect Account-Mapping Confirmation Dialog */}
      {(() => {
        const confirmConn =
          confirmMappingTargetId !== null
            ? (connections.find((c) => c.id === confirmMappingTargetId) ?? null)
            : null;
        const confirmScopeAccounts = confirmConn
          ? localAccounts.filter(
              (acc) => acc.visibility === confirmConn.visibility,
            )
          : [];
        return (
          <Dialog
            open={confirmConn !== null}
            onOpenChange={(open) => {
              if (!open && savingMappingConnId === null) {
                setConfirmMappingTargetId(null);
              }
            }}
          >
            <DialogContent data-testid="bank-reconnect-confirm-dialog">
              <DialogHeader>
                <DialogTitle>{t("banks.reconnectDialog.title")}</DialogTitle>
                <DialogDescription>
                  {t("banks.reconnectDialog.description", {
                    bank: confirmConn?.aspspName ?? "",
                  })}
                </DialogDescription>
              </DialogHeader>

              {confirmConn ? (
                <div className="space-y-3">
                  <p className="tr-muted text-xs">
                    {t("banks.reconnectDialog.historyNote")}
                  </p>
                  <div className="space-y-2">
                    {confirmConn.accounts.map((link) => (
                      <div
                        key={link.id}
                        className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">
                            {link.accountName}
                          </span>
                          <Badge variant="default">{link.currency}</Badge>
                          {link.ibanMasked ? (
                            <span className="font-mono text-xs tr-muted">
                              {link.ibanMasked}
                            </span>
                          ) : null}
                        </div>
                        <Select
                          value={mappingDrafts[link.id] ?? UNMAPPED_VALUE}
                          onValueChange={(nextVal) =>
                            setMappingDrafts((prev) => ({
                              ...prev,
                              [link.id]: nextVal,
                            }))
                          }
                        >
                          <SelectTrigger
                            aria-label={t("banks.connections.mapAccountLabel")}
                          >
                            <SelectValue
                              placeholder={t(
                                "banks.connections.unmappedOption",
                              )}
                            />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value={UNMAPPED_VALUE}>
                                {t("banks.connections.unmappedOption")}
                              </SelectItem>
                              {confirmScopeAccounts.map((acc) => (
                                <SelectItem key={acc.id} value={acc.id}>
                                  {acc.name} ({acc.currency})
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <DialogFooter>
                <DialogClose asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={savingMappingConnId !== null}
                  >
                    {t("common.cancel")}
                  </Button>
                </DialogClose>
                {confirmConn ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={savingMappingConnId === confirmConn.id}
                    data-testid="bank-reconnect-confirm-btn"
                    onClick={() => void handleSaveMapping(confirmConn, true)}
                  >
                    <Link2 className="h-4 w-4" aria-hidden="true" />
                    <span>
                      {savingMappingConnId === confirmConn.id
                        ? t("banks.reconnectDialog.confirming")
                        : t("banks.reconnectDialog.confirm")}
                    </span>
                  </Button>
                ) : null}
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      })()}

      {/* Disconnect confirmation dialog */}
      <Dialog
        open={disconnectTarget !== null}
        onOpenChange={(open) => {
          if (!open && !disconnecting) {
            setDisconnectTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("banks.disconnectDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("banks.disconnectDialog.description", {
                bank: disconnectTarget?.aspspName ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <p className="tr-muted text-xs">
            {t("banks.disconnectDialog.details")}
          </p>
          <DialogFooter>
            <DialogClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disconnecting}
              >
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={disconnecting}
              data-testid="bank-disconnect-confirm-btn"
              onClick={() => void handleConfirmDisconnect()}
            >
              <Unlink className="h-4 w-4" aria-hidden="true" />
              <span>
                {disconnecting
                  ? t("banks.disconnectDialog.disconnecting")
                  : t("banks.disconnectDialog.confirm")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
