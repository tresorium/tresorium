import { passkeyClient } from "@better-auth/passkey/client";
import {
  BrandMark,
  ConfirmDestructiveDialog,
  TechNote,
  type UiLocaleId,
} from "@tresorium/ui";
import { twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Fingerprint,
  HardDrive,
  Inbox,
  Key,
  KeyRound,
  Lock,
  LogOut,
  Monitor,
  Phone,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded, getFormattingLocale } from "../i18n.js";
import { parseBlikPhoneInput } from "../lib/subscriptionSplitsModel.js";
import {
  fetchUserPreferences,
  saveUserPreferences,
} from "../preferencesClient.js";
import { clearSession } from "../session.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";
import { SecurityAuth, type SecurityUser } from "./SecurityAuth.js";

export type { SecurityUser };

interface SessionUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly twoFactorEnabled?: boolean | null;
}

interface PasskeyItem {
  readonly id: string;
  readonly name?: string | null;
  readonly deviceType?: string;
  readonly backedUp?: boolean;
  readonly createdAt?: string | Date | null;
}

interface TotpSetupState {
  readonly totpURI: string;
  readonly secret: string;
  readonly backupCodes: readonly string[];
}

interface DeviceSessionItem {
  readonly id: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly current: boolean;
  readonly hasRefreshFamily: boolean;
}

interface PersonalAccessTokenItem {
  readonly id: string;
  readonly name: string;
  readonly tokenPrefix: string;
  readonly workspaceId: string;
  readonly scopes: readonly string[];
  readonly inboxSource?: string | null;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
}

interface CreatedPatState {
  readonly id: string;
  readonly name: string;
  readonly token: string;
  readonly tokenPrefix: string;
  readonly scopes: readonly string[];
  readonly inboxSource?: string | null;
  readonly expiresAt: string;
}

interface InboxAliasItem {
  readonly id: string;
  readonly alias: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly accountCurrency: string;
  readonly accountKind: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string;
}

interface PrivateAccountOption {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly kind: string;
  readonly visibility: string;
  readonly archivedAt?: string | null;
}

interface AccountEntitlementsView {
  readonly workspaceId: string;
  readonly revision: string;
  readonly expiresAt: string | null;
  readonly limits: {
    readonly members: string | null;
    readonly connections: string | null;
    readonly storageBytes: string | null;
  };
  readonly planCode?: string;
  readonly status?: "active" | "expired" | "suspended";
  readonly graceUntil?: string | null;
  readonly maxOwnedWorkspaces?: number | null;
  readonly storageUsedBytes?: string;
}

interface SecurityWorkspaceSummary {
  readonly id: string;
  readonly kind: "personal" | "household" | "business";
  readonly name: string | null;
  readonly role: string;
}

const BYTES_PER_MIB = 1024 * 1024;

function formatShortDateOnly(iso: string | null, fmtLocale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
  }).format(date);
}

function formatStorageMegabytes(
  rawBytes: string | null | undefined,
  fmtLocale: string,
): string {
  const num = Number(rawBytes ?? "0");
  if (!Number.isFinite(num) || num <= 0) {
    return "0";
  }
  const mib = num / BYTES_PER_MIB;
  const roundedInt = Math.round(mib);
  if (Math.abs(mib - roundedInt) < 0.05) {
    return new Intl.NumberFormat(fmtLocale, {
      maximumFractionDigits: 0,
    }).format(roundedInt);
  }
  return new Intl.NumberFormat(fmtLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(mib);
}

function computeStoragePermille(
  usedRaw: string | undefined,
  limitRaw: string | null,
): number {
  const used = Number(usedRaw ?? "0");
  const limit = Number(limitRaw ?? "0");
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1000, Math.round((used / limit) * 1000)));
}

const INBOX_PAT_SCOPE = "write:inbox";
const INBOX_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const INBOX_ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const INBOX_TOKEN_SOURCE_PRESETS = [
  "android_notification",
  "android_macrodroid",
  "android_tasker",
  "ios_shortcuts",
  "telegram_bot",
  "custom_automation",
] as const;
type InboxTokenSourcePreset = (typeof INBOX_TOKEN_SOURCE_PRESETS)[number];

function isInboxPatItem(token: PersonalAccessTokenItem): boolean {
  return (
    (typeof token.inboxSource === "string" && token.inboxSource.length > 0) ||
    token.scopes.includes(INBOX_PAT_SCOPE)
  );
}

function formatUtcDateOffset(daysFromNow: number): string {
  const date = new Date(Date.now() + daysFromNow * 86_400_000);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function parseUserAgentLabel(
  ua: string | null | undefined,
  fallback: string,
): string {
  const raw = ua?.trim();
  if (!raw) return fallback;
  let browser = "";
  if (/Edg\//i.test(raw)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(raw)) browser = "Opera";
  else if (/Firefox\//i.test(raw)) browser = "Firefox";
  else if (/HeadlessChrome|Chromium/i.test(raw)) browser = "Chromium";
  else if (/Chrome\//i.test(raw)) browser = "Chrome";
  else if (/Safari\//i.test(raw)) browser = "Safari";

  let os = "";
  if (/iPhone/i.test(raw)) os = "iPhone";
  else if (/iPad/i.test(raw)) os = "iPad";
  else if (/Android/i.test(raw)) os = "Android";
  else if (/Windows/i.test(raw)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(raw)) os = "macOS";
  else if (/Linux/i.test(raw)) os = "Linux";

  if (browser && os) return `${browser} · ${os}`;
  if (browser) return browser;
  if (os) return os;
  return fallback;
}

const SELECTABLE_PAT_SCOPES = [
  { value: "read:finance", labelKey: "security.patScopes.readFinance" },
  { value: "read:transactions", labelKey: "security.patScopes.readTransactions" },
  { value: "write:transactions", labelKey: "security.patScopes.writeTransactions" },
  { value: "read:accounts", labelKey: "security.patScopes.readAccounts" },
  { value: "write:accounts", labelKey: "security.patScopes.writeAccounts" },
  { value: "read:budgets", labelKey: "security.patScopes.readBudgets" },
  { value: "read:reports", labelKey: "security.patScopes.readReports" },
  { value: "read:documents", labelKey: "security.patScopes.readDocuments" },
  { value: "read:receipts", labelKey: "security.patScopes.readReceipts" },
  { value: "write:receipts", labelKey: "security.patScopes.writeReceipts" },
] as const;

function formatShortTimestamp(
  iso: string | null,
  fmtLocale: string,
  neverLabel: string,
): string {
  if (!iso) return neverLabel;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(fmtLocale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const authClient = createAuthClient({
  baseURL:
    typeof window !== "undefined" ? window.location.origin : "http://localhost:3000",
  plugins: [passkeyClient(), twoFactorClient()],
});

function extractTotpSecret(totpURI: string): string {
  try {
    return new URL(totpURI).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; error?: unknown };
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      return rec.message;
    }
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      return rec.error;
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

function isReauthRequiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; status?: unknown };
  return (
    rec.code === "REAUTHENTICATION_REQUIRED" ||
    rec.code === "SESSION_NOT_FRESH" ||
    rec.status === 403
  );
}

export interface SecurityProps {
  readonly embedded?: boolean;
  readonly initialUser?: SecurityUser | null;
  readonly skipInitialProbe?: boolean;
  readonly onAuthChange?: (user: SecurityUser | null) => void;
}

const FIELD_INPUT_CLASS =
  "mt-1 w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)] disabled:opacity-60";

export function Security({
  embedded = false,
  initialUser,
  skipInitialProbe = false,
  onAuthChange,
}: SecurityProps = {}) {
  const { t, i18n } = useTranslation();
  const fmtLocale = getFormattingLocale(i18n.language as UiLocaleId);
  const neverLabel = t("security.never");

  const [loadingSession, setLoadingSession] = useState(
    !skipInitialProbe && initialUser === undefined,
  );
  const [user, setUser] = useState<SessionUser | null>(initialUser ?? null);
  const [blikPhoneInput, setBlikPhoneInput] = useState("");
  const [savedBlikPhone, setSavedBlikPhone] = useState<string | null>(null);
  const [savingBlikPhone, setSavingBlikPhone] = useState(false);
  const [blikPhoneStatus, setBlikPhoneStatus] = useState<string | null>(null);
  const [blikPhoneError, setBlikPhoneError] = useState<string | null>(null);
  const [verifiedUserId, setVerifiedUserId] = useState<string | null>(
    initialUser?.id ?? null,
  );
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);

  // Authenticated passkey & TOTP management state
  const [passkeyName, setPasskeyName] = useState(() =>
    t("security.passkeys.defaultDeviceName"),
  );
  const [totpEnablePassword, setTotpEnablePassword] = useState("");
  const [totpSetup, setTotpSetup] = useState<TotpSetupState | null>(null);
  const [totpSetupCode, setTotpSetupCode] = useState("");
  const [totpManagePassword, setTotpManagePassword] = useState("");
  const [revealedBackupCodes, setRevealedBackupCodes] = useState<string[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Active device sessions & PAT state
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  const [sessions, setSessions] = useState<DeviceSessionItem[]>([]);
  const [tokens, setTokens] = useState<PersonalAccessTokenItem[]>([]);
  const [patName, setPatName] = useState("");
  const [patExpiryDays, setPatExpiryDays] = useState(30);
  const [patScopes, setPatScopes] = useState<string[]>(["read:transactions"]);
  const [createdPat, setCreatedPat] = useState<CreatedPatState | null>(null);

  // Isolated Private Inbox Webhook PAT state (never shares scope list with regular PATs)
  const [inboxNsReady, setInboxNsReady] = useState(false);
  const [inboxModuleEnabled, setInboxModuleEnabled] = useState(false);
  const [inboxPatName, setInboxPatName] = useState("");
  const [inboxPatSourcePreset, setInboxPatSourcePreset] =
    useState<InboxTokenSourcePreset>("android_notification");
  const [inboxPatCustomSource, setInboxPatCustomSource] = useState("");
  const [inboxPatExpiryDate, setInboxPatExpiryDate] = useState(() =>
    formatUtcDateOffset(30),
  );
  const [createdInboxPat, setCreatedInboxPat] =
    useState<CreatedPatState | null>(null);
  const [inboxAliases, setInboxAliases] = useState<InboxAliasItem[]>([]);
  const [inboxAliasesLoaded, setInboxAliasesLoaded] = useState(false);
  const [privateAccounts, setPrivateAccounts] = useState<PrivateAccountOption[]>(
    [],
  );
  const [inboxAliasInput, setInboxAliasInput] = useState("");
  const [inboxAliasAccountId, setInboxAliasAccountId] = useState("");

  // Fresh re-authentication modal/banner
  const [reauthNeeded, setReauthNeeded] = useState(false);
  const [reauthPassword, setReauthPassword] = useState("");

  // Conditional account & storage status (invisible in standard self-host)
  const [entitlements, setEntitlements] =
    useState<AccountEntitlementsView | null>(null);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(
    null,
  );
  const [workspaces, setWorkspaces] = useState<SecurityWorkspaceSummary[]>([]);

  // Self-service GDPR account deletion dialog state
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteReauthNeeded, setDeleteReauthNeeded] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletingAccount, setDeletingAccount] = useState(false);

  // Global feedback
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const securitySignals = useMemo<readonly TresoSignalId[]>(() => {
    if (loadingSession || !user) return [];
    const sigs: TresoSignalId[] = [];
    if (user.twoFactorEnabled === false) {
      sigs.push("security_2fa_disabled", "security_no_totp");
    }
    if (passkeys.length === 0) {
      sigs.push("security_no_passkey");
    }
    if (inboxModuleEnabled && inboxAliasesLoaded && inboxAliases.length === 0) {
      sigs.push("inbox_no_aliases");
    }
    return sigs;
  }, [loadingSession, user, passkeys.length, inboxModuleEnabled, inboxAliasesLoaded, inboxAliases.length]);

  useTresoScreen({
    screenId: "security",
    subTab: reauthNeeded ? "reauth" : inboxModuleEnabled ? "inbox_aliases" : "passkeys",
    realSignals: securitySignals,
    entityHint: "security",
    dataState: loadingSession ? "loading" : !user ? "error" : "ready",
  });

  useTresoFocusTarget("security.aliases", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="inbox-alias-input"], [data-testid="inbox-aliases-section"]',
    );
    focusDomElementSafely(el);
  });

  useTresoFocusTarget("security.passkeys", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="security-status"], [data-testid="session-status"]',
    );
    focusDomElementSafely(el);
  });

  const clearFeedback = () => {
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const refreshPasskeys = useCallback(async () => {
    const res = await authClient.passkey.listUserPasskeys();
    if (!res.error && Array.isArray(res.data)) {
      setPasskeys(res.data as PasskeyItem[]);
    }
  }, []);

  const refreshAccessControls = useCallback(async () => {
    const [
      csrfRes,
      sessionsRes,
      tokensRes,
      modulesRes,
      entitlementsRes,
      workspacesRes,
      userPrefsRes,
    ] = await Promise.all([
      fetch("/api/security/csrf", { credentials: "include" }),
      fetch("/api/security/sessions", { credentials: "include" }),
      fetch("/api/security/tokens", { credentials: "include" }),
      fetch("/api/v1/modules", { credentials: "include" }).catch(() => null),
      fetch("/api/v1/entitlements", {
        credentials: "include",
        cache: "no-store",
      }).catch(() => null),
      fetch("/api/v1/workspaces", {
        credentials: "include",
        cache: "no-store",
      }).catch(() => null),
      fetchUserPreferences().catch(() => null),
    ]);

    if (userPrefsRes) {
      const nextBlik = userPrefsRes.blikPhone ?? null;
      setSavedBlikPhone(nextBlik);
      setBlikPhoneInput(nextBlik ?? "");
    }

    if (workspacesRes?.ok) {
      const wsJson = (await workspacesRes.json().catch(() => null)) as {
        activeWorkspaceId?: string;
        workspaces?: SecurityWorkspaceSummary[];
      } | null;
      if (wsJson && Array.isArray(wsJson.workspaces)) {
        setWorkspaces(wsJson.workspaces);
        setActiveWorkspaceId(
          typeof wsJson.activeWorkspaceId === "string"
            ? wsJson.activeWorkspaceId
            : (wsJson.workspaces[0]?.id ?? null),
        );
      }
    }

    if (entitlementsRes?.ok) {
      const entJson = (await entitlementsRes.json().catch(() => null)) as
        | AccountEntitlementsView
        | null;
      if (entJson && typeof entJson === "object" && "limits" in entJson) {
        setEntitlements(entJson);
      }
    }

    if (csrfRes.ok) {
      const csrfJson = (await csrfRes.json().catch(() => ({}))) as {
        csrfToken?: string;
      };
      if (csrfJson.csrfToken) {
        setCsrfToken(csrfJson.csrfToken);
      }
    }
    if (sessionsRes.ok) {
      const sessionsJson = (await sessionsRes.json().catch(() => ({}))) as {
        sessions?: DeviceSessionItem[];
      };
      if (Array.isArray(sessionsJson.sessions)) {
        setSessions(sessionsJson.sessions);
      }
    }
    if (tokensRes.ok) {
      const tokensJson = (await tokensRes.json().catch(() => ({}))) as {
        tokens?: PersonalAccessTokenItem[];
      };
      if (Array.isArray(tokensJson.tokens)) {
        setTokens(tokensJson.tokens);
      }
    }
    if (modulesRes?.ok) {
      const modulesJson = (await modulesRes.json().catch(() => ({}))) as {
        enabledModules?: unknown;
      };
      const isInboxOn =
        Array.isArray(modulesJson.enabledModules) &&
        modulesJson.enabledModules.includes("inbox");
      setInboxModuleEnabled(isInboxOn);
      if (isInboxOn) {
        const [aliasesRes, accountsRes] = await Promise.all([
          fetch("/api/v1/inbox/aliases", { credentials: "include" }).catch(
            () => null,
          ),
          fetch("/api/v1/accounts?view=mine", { credentials: "include" }).catch(
            () => null,
          ),
        ]);
        if (aliasesRes?.ok) {
          const aliasesJson = (await aliasesRes.json().catch(() => ({}))) as {
            aliases?: InboxAliasItem[];
          };
          if (Array.isArray(aliasesJson.aliases)) {
            setInboxAliases(aliasesJson.aliases);
            setInboxAliasesLoaded(true);
          }
        }
        if (accountsRes?.ok) {
          const accountsJson = (await accountsRes.json().catch(() => ({}))) as {
            accounts?: PrivateAccountOption[];
          };
          if (Array.isArray(accountsJson.accounts)) {
            const activePrivate = accountsJson.accounts.filter(
              (acc) => acc.visibility === "private" && !acc.archivedAt,
            );
            setPrivateAccounts(activePrivate);
            setInboxAliasAccountId((prev) =>
              prev && activePrivate.some((acc) => acc.id === prev)
                ? prev
                : (activePrivate[0]?.id ?? ""),
            );
          }
        }
      } else {
        setInboxAliases([]);
        setPrivateAccounts([]);
      }
    } else {
      setInboxModuleEnabled(false);
      setInboxAliases([]);
      setPrivateAccounts([]);
    }
  }, []);

  const ensureCsrfToken = useCallback(async (): Promise<string> => {
    if (csrfToken) return csrfToken;
    const res = await fetch("/api/security/csrf", { credentials: "include" });
    if (!res.ok) {
      throw new Error(t("security.errors.csrfUnavailable"));
    }
    const json = (await res.json()) as { csrfToken?: string };
    if (!json.csrfToken) {
      throw new Error(t("security.errors.csrfUnavailable"));
    }
    setCsrfToken(json.csrfToken);
    return json.csrfToken;
  }, [csrfToken, t]);

  const refreshSession = useCallback(async () => {
    setLoadingSession(true);
    try {
      const [sessionRes, meRes] = await Promise.all([
        authClient.getSession({
          query: { disableCookieCache: true },
        }),
        fetch("/api/me", { credentials: "include" }),
      ]);

      if (!sessionRes.error && sessionRes.data?.user && meRes.ok) {
        const meJson = (await meRes.json()) as { userId?: string };
        const sessionUser = sessionRes.data.user as SessionUser;
        const resolvedUser: SecurityUser = {
          id: meJson.userId ?? sessionUser.id,
          name: sessionUser.name,
          email: sessionUser.email,
          twoFactorEnabled: sessionUser.twoFactorEnabled ?? false,
        };
        setUser(sessionUser);
        setVerifiedUserId(resolvedUser.id);
        onAuthChange?.(resolvedUser);
        if (embedded || !onAuthChange) {
          await Promise.all([refreshPasskeys(), refreshAccessControls()]);
        }
      } else {
        setUser(null);
        setVerifiedUserId(null);
        setPasskeys([]);
        setCsrfToken(null);
        setSessions([]);
        setTokens([]);
        setCreatedPat(null);
        setCreatedInboxPat(null);
        setInboxModuleEnabled(false);
        setInboxAliases([]);
        setPrivateAccounts([]);
        setEntitlements(null);
        setWorkspaces([]);
        setActiveWorkspaceId(null);
        onAuthChange?.(null);
      }
    } catch {
      setUser(null);
      setVerifiedUserId(null);
      setPasskeys([]);
      setCsrfToken(null);
      setSessions([]);
      setTokens([]);
      setCreatedPat(null);
      setCreatedInboxPat(null);
      setInboxModuleEnabled(false);
      setInboxAliases([]);
      setPrivateAccounts([]);
      setEntitlements(null);
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      onAuthChange?.(null);
    } finally {
      setLoadingSession(false);
    }
  }, [embedded, refreshPasskeys, refreshAccessControls, onAuthChange]);

  useEffect(() => {
    if (skipInitialProbe) {
      return;
    }
    if (initialUser) {
      setUser(initialUser);
      setVerifiedUserId(initialUser.id);
      setLoadingSession(false);
      void Promise.all([refreshPasskeys(), refreshAccessControls()]);
      return;
    }
    void refreshSession();
  }, [
    skipInitialProbe,
    initialUser,
    refreshPasskeys,
    refreshAccessControls,
    refreshSession,
  ]);

  const activeRegularTokens = tokens.filter(
    (tok) => !tok.revokedAt && !isInboxPatItem(tok),
  );
  const activeInboxTokens = tokens.filter(
    (tok) => !tok.revokedAt && isInboxPatItem(tok),
  );
  const showInboxSection =
    inboxModuleEnabled ||
    activeInboxTokens.length > 0 ||
    createdInboxPat !== null;

  useEffect(() => {
    if (!user || (!embedded && onAuthChange) || !showInboxSection) {
      return;
    }
    let active = true;
    void ensureNamespacesLoaded(["inbox"])
      .then(() => {
        if (active) setInboxNsReady(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [user, embedded, onAuthChange, showInboxSection]);

  const handleSignOut = async () => {
    clearFeedback();
    setBusy(true);
    try {
      await authClient.signOut();
      setStatusMessage(t("security.status.signedOut"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.signOutFailed")),
      );
    } finally {
      setUser(null);
      setVerifiedUserId(null);
      setPasskeys([]);
      setCsrfToken(null);
      setSessions([]);
      setTokens([]);
      setCreatedPat(null);
      setCreatedInboxPat(null);
      setInboxModuleEnabled(false);
      setInboxAliases([]);
      setPrivateAccounts([]);
      setEntitlements(null);
      setTotpSetup(null);
      setRevealedBackupCodes([]);
      setReauthNeeded(false);
      if (onAuthChange) {
        onAuthChange(null);
      } else {
        clearSession();
      }
      setBusy(false);
    }
  };

  const handleReauthenticate = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const res = await fetch("/api/security/reauthenticate", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": token,
        },
        body: JSON.stringify({ password: reauthPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        ok?: boolean;
      };
      if (!res.ok) {
        setErrorMessage(json.error ?? t("security.errors.reauthFailed"));
        return;
      }
      setReauthPassword("");
      setReauthNeeded(false);
      setStatusMessage(t("security.status.reauthSuccess"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.reauthFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterPasskey = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.passkey.addPasskey({
        name: passkeyName.trim() || t("security.passkeys.defaultName"),
      });
      if (res.error) {
        if (isReauthRequiredError(res.error)) {
          setReauthNeeded(true);
        }
        setErrorMessage(
          extractErrorMessage(
            res.error,
            t("security.errors.passkeyRegisterFailed"),
          ),
        );
        return;
      }
      await refreshPasskeys();
      setStatusMessage(t("security.status.passkeyRegistered"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.passkeyRegisterFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePasskey = async (id: string) => {
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.passkey.deletePasskey({ id });
      if (res.error) {
        if (isReauthRequiredError(res.error)) {
          setReauthNeeded(true);
        }
        setErrorMessage(
          extractErrorMessage(
            res.error,
            t("security.errors.passkeyDeleteFailed"),
          ),
        );
        return;
      }
      await refreshPasskeys();
      setStatusMessage(t("security.status.passkeyRemoved"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.passkeyDeleteFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleEnableTotp = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.twoFactor.enable({
        password: totpEnablePassword,
      });
      if (res.error || !res.data) {
        if (isReauthRequiredError(res.error)) {
          setReauthNeeded(true);
        }
        setErrorMessage(
          extractErrorMessage(
            res.error,
            t("security.errors.totpInitFailed"),
          ),
        );
        return;
      }
      const data = res.data as { totpURI?: string; backupCodes?: string[] };
      if (!data.totpURI) {
        setErrorMessage(t("security.errors.totpMissingUri"));
        return;
      }
      setTotpEnablePassword("");
      setTotpSetup({
        totpURI: data.totpURI,
        secret: extractTotpSecret(data.totpURI),
        backupCodes: data.backupCodes ?? [],
      });
      setTotpSetupCode("");
      setStatusMessage(t("security.status.totpPendingConfirm"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.totpInitFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmTotpSetup = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.twoFactor.verifyTotp({
        code: totpSetupCode.trim(),
      });
      if (res.error) {
        setErrorMessage(
          extractErrorMessage(res.error, t("security.errors.invalidTotp")),
        );
        return;
      }
      const savedCodes = totpSetup?.backupCodes ? [...totpSetup.backupCodes] : [];
      setTotpSetup(null);
      setTotpSetupCode("");
      setRevealedBackupCodes(savedCodes);
      await refreshSession();
      setStatusMessage(t("security.status.totpEnabled"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.invalidTotp")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerateBackupCodes = async () => {
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.twoFactor.generateBackupCodes({
        password: totpManagePassword,
      });
      if (res.error || !res.data) {
        if (isReauthRequiredError(res.error)) {
          setReauthNeeded(true);
        }
        setErrorMessage(
          extractErrorMessage(
            res.error,
            t("security.errors.recoveryRegenFailed"),
          ),
        );
        return;
      }
      setTotpManagePassword("");
      setRevealedBackupCodes(res.data.backupCodes ?? []);
      setStatusMessage(t("security.status.recoveryRegenerated"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.recoveryRegenFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const [pendingConfirm, setPendingConfirm] = useState<
    | null
    | {
        readonly kind: "revoke_session";
        readonly sessionId: string;
        readonly isCurrent: boolean;
        readonly deviceLabel: string;
      }
    | {
        readonly kind: "revoke_pat";
        readonly tokenId: string;
        readonly name: string;
        readonly isInbox: boolean;
      }
    | {
        readonly kind: "delete_passkey";
        readonly id: string;
        readonly name: string;
      }
    | {
        readonly kind: "disable_totp";
      }
  >(null);

  const executeDisableTotp = async () => {
    clearFeedback();
    setBusy(true);
    try {
      const res = await authClient.twoFactor.disable({
        password: totpManagePassword,
      });
      if (res.error) {
        if (isReauthRequiredError(res.error)) {
          setReauthNeeded(true);
        }
        setErrorMessage(
          extractErrorMessage(
            res.error,
            t("security.errors.totpDisableFailed"),
          ),
        );
        return;
      }
      setTotpManagePassword("");
      setRevealedBackupCodes([]);
      setTotpSetup(null);
      await refreshSession();
      setStatusMessage(t("security.status.totpDisabled"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.totpDisableFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDisableTotp = (e: FormEvent) => {
    e.preventDefault();
    if (!totpManagePassword) return;
    setPendingConfirm({ kind: "disable_totp" });
  };

  const handleRevokeSession = async (sessionId: string, isCurrent: boolean) => {
    clearFeedback();
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const res = await fetch(
        `/api/security/sessions/${encodeURIComponent(sessionId)}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": token,
          },
        },
      );
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorMessage(json.error ?? t("security.errors.sessionRevokeFailed"));
        return;
      }
      if (isCurrent) {
        await refreshSession();
        setStatusMessage(t("security.status.currentSessionRevoked"));
      } else {
        await refreshAccessControls();
        setStatusMessage(t("security.status.sessionRevoked"));
      }
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.sessionRevokeFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePatScope = (scope: string) => {
    setPatScopes((current) =>
      current.includes(scope)
        ? current.filter((item) => item !== scope)
        : [...current, scope],
    );
  };

  const handleCreatePat = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    if (patScopes.length === 0) {
      setErrorMessage(t("security.errors.patScopeRequired"));
      return;
    }
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const res = await fetch("/api/security/tokens", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": token,
        },
        body: JSON.stringify({
          name: patName.trim(),
          scopes: patScopes,
          expiresInDays: patExpiryDays,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        id?: string;
        name?: string;
        token?: string;
        tokenPrefix?: string;
        scopes?: string[];
        expiresAt?: string;
      };
      if (!res.ok) {
        if (json.code === "REAUTHENTICATION_REQUIRED") {
          setReauthNeeded(true);
        }
        setErrorMessage(json.error ?? t("security.errors.patCreateFailed"));
        return;
      }
      if (
        json.id &&
        json.token &&
        json.name &&
        json.tokenPrefix &&
        json.expiresAt
      ) {
        setCreatedPat({
          id: json.id,
          name: json.name,
          token: json.token,
          tokenPrefix: json.tokenPrefix,
          scopes: json.scopes ?? patScopes,
          expiresAt: json.expiresAt,
        });
      }
      setPatName("");
      await refreshAccessControls();
      setStatusMessage(t("security.status.patCreated"));
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(err, t("security.errors.patCreateFailed")),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRevokePat = async (tokenId: string, isInbox = false) => {
    clearFeedback();
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const res = await fetch(
        `/api/security/tokens/${encodeURIComponent(tokenId)}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": token,
          },
        },
      );
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorMessage(
          json.error ??
            (isInbox
              ? t("inbox.tokens.revokeError")
              : t("security.errors.patRevokeFailed")),
        );
        return;
      }
      if (createdPat?.id === tokenId) {
        setCreatedPat(null);
      }
      if (createdInboxPat?.id === tokenId) {
        setCreatedInboxPat(null);
      }
      await refreshAccessControls();
      setStatusMessage(
        isInbox
          ? t("inbox.tokens.revokedStatus")
          : t("security.status.patRevoked"),
      );
    } catch (err) {
      setErrorMessage(
        extractErrorMessage(
          err,
          isInbox
            ? t("inbox.tokens.revokeError")
            : t("security.errors.patRevokeFailed"),
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInboxPat = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const resolvedSource =
      inboxPatSourcePreset === "custom_automation"
        ? inboxPatCustomSource.trim()
        : inboxPatSourcePreset;
    if (!INBOX_SOURCE_PATTERN.test(resolvedSource)) {
      setErrorMessage(t("inbox.tokens.invalidCustomSource"));
      return;
    }
    const rawExpiryMs = Date.parse(`${inboxPatExpiryDate}T23:59:59.000Z`);
    if (!Number.isFinite(rawExpiryMs)) {
      setErrorMessage(t("inbox.tokens.createError"));
      return;
    }
    const maxAllowedMs = Date.now() + 365 * 86_400_000 - 60_000;
    const clampedExpiryIso = new Date(
      Math.min(rawExpiryMs, maxAllowedMs),
    ).toISOString();

    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const res = await fetch("/api/security/tokens", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": token,
        },
        body: JSON.stringify({
          name: inboxPatName.trim(),
          scopes: [INBOX_PAT_SCOPE],
          inboxSource: resolvedSource,
          expiresAt: clampedExpiryIso,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        id?: string;
        name?: string;
        token?: string;
        tokenPrefix?: string;
        scopes?: string[];
        inboxSource?: string | null;
        expiresAt?: string;
      };
      if (!res.ok) {
        if (json.code === "REAUTHENTICATION_REQUIRED") {
          setReauthNeeded(true);
        }
        setErrorMessage(json.error ?? t("inbox.tokens.createError"));
        return;
      }
      if (
        json.id &&
        json.token &&
        json.name &&
        json.tokenPrefix &&
        json.expiresAt
      ) {
        setCreatedInboxPat({
          id: json.id,
          name: json.name,
          token: json.token,
          tokenPrefix: json.tokenPrefix,
          scopes: json.scopes ?? [INBOX_PAT_SCOPE],
          inboxSource: json.inboxSource ?? resolvedSource,
          expiresAt: json.expiresAt,
        });
      }
      setInboxPatName("");
      if (inboxPatSourcePreset === "custom_automation") {
        setInboxPatCustomSource("");
      }
      await refreshAccessControls();
      setStatusMessage(t("inbox.tokens.createdStatus"));
    } catch (err) {
      setErrorMessage(extractErrorMessage(err, t("inbox.tokens.createError")));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveInboxAlias = async (e: FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const normalizedAlias = inboxAliasInput.trim().toLowerCase();
    if (!INBOX_ALIAS_PATTERN.test(normalizedAlias)) {
      setErrorMessage(t("inbox.aliases.invalidAlias"));
      return;
    }
    if (!inboxAliasAccountId) {
      setErrorMessage(t("inbox.aliases.saveError"));
      return;
    }
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const idempKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? `inbox-alias-${crypto.randomUUID()}`
          : `inbox-alias-${Date.now()}`;
      const existingAlias = inboxAliases.find(
        (item) => item.alias === normalizedAlias,
      );
      const res = await fetch(
        `/api/v1/inbox/aliases/${encodeURIComponent(normalizedAlias)}`,
        {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": token,
            "idempotency-key": idempKey,
          },
          body: JSON.stringify({
            accountId: inboxAliasAccountId,
            ...(existingAlias ? { expectedRevision: existingAlias.revision } : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
      };
      if (!res.ok) {
        setErrorMessage(
          json.message ?? json.error ?? t("inbox.aliases.saveError"),
        );
        return;
      }
      setInboxAliasInput("");
      await refreshAccessControls();
      setStatusMessage(
        t("inbox.aliases.savedStatus", { alias: normalizedAlias }),
      );
    } catch (err) {
      setErrorMessage(extractErrorMessage(err, t("inbox.aliases.saveError")));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteInboxAlias = async (alias: string, revision?: string) => {
    clearFeedback();
    setBusy(true);
    try {
      const token = await ensureCsrfToken();
      const idempKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? `inbox-alias-del-${crypto.randomUUID()}`
          : `inbox-alias-del-${Date.now()}`;
      const query = revision
        ? `?expectedRevision=${encodeURIComponent(revision)}`
        : "";
      const res = await fetch(
        `/api/v1/inbox/aliases/${encodeURIComponent(alias)}${query}`,
        {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": token,
            "idempotency-key": idempKey,
          },
        },
      );
      if (!res.ok && res.status !== 204) {
        const json = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        setErrorMessage(
          json.message ?? json.error ?? t("inbox.aliases.deleteError"),
        );
        return;
      }
      await refreshAccessControls();
      setStatusMessage(t("inbox.aliases.deletedStatus", { alias }));
    } catch (err) {
      setErrorMessage(extractErrorMessage(err, t("inbox.aliases.deleteError")));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    setDeleteError(null);
    setDeletingAccount(true);
    try {
      const token = await ensureCsrfToken();

      if (deletePassword.trim().length > 0) {
        const reauthRes = await fetch("/api/security/reauthenticate", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": token,
          },
          body: JSON.stringify({ password: deletePassword }),
        });
        const reauthJson = (await reauthRes.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
        };
        if (!reauthRes.ok) {
          const code =
            typeof reauthJson.code === "string"
              ? reauthJson.code.toUpperCase()
              : "";
          if (
            code === "INVALID_CREDENTIALS" ||
            code === "INVALID_PASSWORD" ||
            code === "INVALID_EMAIL_OR_PASSWORD"
          ) {
            setDeleteError(t("security.errors.invalidCredentials"));
          } else if (
            code === "REAUTHENTICATION_REQUIRED" ||
            code === "SESSION_NOT_FRESH"
          ) {
            setDeleteError(t("security.deleteAccount.errors.reauthRequired"));
          } else {
            setDeleteError(t("security.errors.reauthFailed"));
          }
          return;
        }
        setDeletePassword("");
        setDeleteReauthNeeded(false);
      }

      const res = await fetch("/api/v1/account", {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": token,
        },
      });
      const json = (await res.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
        error?: string;
      };

      if (!res.ok) {
        if (
          res.status === 403 &&
          (json.code === "REAUTHENTICATION_REQUIRED" ||
            json.code === "SESSION_NOT_FRESH")
        ) {
          setDeleteReauthNeeded(true);
          setDeleteError(t("security.deleteAccount.errors.reauthRequired"));
          return;
        }
        if (res.status === 409 && json.code === "OWNERSHIP_TRANSFER_REQUIRED") {
          setDeleteError(
            t("security.deleteAccount.errors.ownershipTransferRequired"),
          );
          return;
        }
        setDeleteError(t("security.deleteAccount.errors.deleteFailed"));
        return;
      }

      setDeleteDialogOpen(false);
      setDeleteReauthNeeded(false);
      setDeletePassword("");
      setDeleteError(null);
      setUser(null);
      setVerifiedUserId(null);
      setPasskeys([]);
      setCsrfToken(null);
      setSessions([]);
      setTokens([]);
      setEntitlements(null);
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      if (typeof window !== "undefined") {
        window.history.replaceState({}, "", "/");
      }
      if (onAuthChange) {
        onAuthChange(null);
      } else {
        clearSession();
      }
    } catch (err) {
      setDeleteError(
        extractErrorMessage(
          err,
          t("security.deleteAccount.errors.deleteFailed"),
        ),
      );
    } finally {
      setDeletingAccount(false);
    }
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 2000);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  const showEntitlementCard =
    entitlements !== null &&
    (entitlements.expiresAt !== null ||
      entitlements.limits.storageBytes !== null ||
      entitlements.status === "expired" ||
      entitlements.status === "suspended");

  const entitlementStatusKind = useMemo<
    "active" | "expiring_soon" | "expired" | "suspended"
  >(() => {
    if (!entitlements) return "active";
    if (entitlements.status === "suspended") return "suspended";
    const expiresMs = entitlements.expiresAt
      ? Date.parse(entitlements.expiresAt)
      : Number.NaN;
    if (
      entitlements.status === "expired" ||
      (Number.isFinite(expiresMs) && expiresMs <= Date.now())
    ) {
      return "expired";
    }
    if (
      Number.isFinite(expiresMs) &&
      expiresMs - Date.now() <= 14 * 86_400_000
    ) {
      return "expiring_soon";
    }
    return "active";
  }, [entitlements]);

  const storagePermille = entitlements
    ? computeStoragePermille(
        entitlements.storageUsedBytes,
        entitlements.limits.storageBytes,
      )
    : 0;
  const storageProgressClass =
    storagePermille >= 900
      ? "tr-progress tr-progress-danger w-full"
      : storagePermille >= 750
        ? "tr-progress tr-progress-warn w-full"
        : "tr-progress w-full";

  const inboxExpiryMinDate = formatUtcDateOffset(1);
  const inboxExpiryMaxDate = formatUtcDateOffset(364);

  if (!loadingSession && !user) {
    return (
      <SecurityAuth
        embedded={embedded}
        onAuthChange={(nextUser) => {
          if (nextUser) {
            void refreshSession();
          } else {
            setUser(null);
            setVerifiedUserId(null);
            onAuthChange?.(null);
          }
        }}
      />
    );
  }

  const ContentContainer = embedded ? "div" : "main";

  return (
    <div
      className={
        embedded
          ? "text-[var(--tr-fg)]"
          : "min-h-screen bg-[var(--tr-bg)] text-[var(--tr-fg)]"
      }
    >
      {!embedded ? (
        <header className="border-b border-[var(--tr-border)] bg-[var(--tr-surface)]">
          <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-4 sm:px-6">
            <div className="flex items-center gap-3">
              <BrandMark size={36} />
              <div>
                <p className="text-sm font-semibold tracking-tight text-[var(--tr-fg)]">
                  {t("brand.name")}
                </p>
                <p className="text-xs text-[var(--tr-fg-muted)]">
                  {t("security.header.subtitle")}
                </p>
              </div>
            </div>

            {user ? (
              <div className="flex items-center gap-3">
                <div className="hidden text-right sm:block">
                  <p className="text-sm font-medium text-[var(--tr-fg)]">
                    {user.name}
                  </p>
                  <p className="text-xs text-[var(--tr-fg-muted)]">
                    {user.email}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="signout-btn"
                  onClick={handleSignOut}
                  disabled={busy}
                  className="tr-btn tr-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-sm"
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  {t("common.signOut")}
                </button>
              </div>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--tr-border)] bg-[var(--tr-accent-soft)] px-3 py-1 text-xs font-medium text-[var(--tr-accent-soft-fg)]">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                {t("security.header.protectedBadge")}
              </span>
            )}
          </div>
        </header>
      ) : null}

      <ContentContainer
        className={
          embedded
            ? "mx-auto max-w-5xl py-2"
            : "mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-12"
        }
      >
        {errorMessage ? (
          <div
            role="alert"
            aria-live="polite"
            data-testid="security-error"
            className="mb-6 flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-danger)]/30 bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger-fg)]"
          >
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-danger)]"
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {statusMessage ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="security-status"
            className="mb-6 flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)]/30 bg-[var(--tr-success-soft)] px-4 py-3 text-sm text-[var(--tr-success-fg)]"
          >
            <Check
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-success)]"
              aria-hidden="true"
            />
            <span>{statusMessage}</span>
          </div>
        ) : null}

        {loadingSession || !user ? (
          <div className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-8 text-center text-sm text-[var(--tr-fg-muted)] shadow-xs">
            {t("security.session.checking")}
          </div>
        ) : (
          <div className="space-y-6">
            {/* Authenticated Session Overview */}
            <section className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid="session-status"
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--tr-accent-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--tr-accent-soft-fg)]"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--tr-accent)]" />
                      {t("security.session.authenticated")}
                    </span>
                    <span
                      data-testid="totp-status"
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                        user.twoFactorEnabled
                          ? "border-[var(--tr-accent)]/30 bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          : "border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
                      }`}
                    >
                      {user.twoFactorEnabled
                        ? t("security.session.totpEnabled")
                        : t("security.session.totpOff")}
                    </span>
                  </div>
                  <h1 className="mt-2 text-2xl font-semibold tracking-tight text-[var(--tr-fg)]">
                    {t("security.session.title")}
                  </h1>
                  <p className="mt-1 text-sm text-[var(--tr-fg-muted)]">
                    {t("security.session.signedInAs", { email: user.email })}
                  </p>
                </div>

                <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] px-3.5 py-2.5">
                  <p className="text-sm font-medium text-[var(--tr-fg)]">
                    {user.name || user.email}
                  </p>
                  <p className="text-xs text-[var(--tr-fg-muted)]">
                    {user.email}
                  </p>
                  <div className="mt-1.5">
                    <TechNote summary={t("security.session.accountIdDetails")}>
                      <p
                        data-testid="authenticated-user-id"
                        className="font-mono text-xs text-[var(--tr-fg-muted)] tabular-nums"
                      >
                        {verifiedUserId}
                      </p>
                    </TechNote>
                  </div>
                </div>
              </div>

              {reauthNeeded ? (
                <form
                  onSubmit={handleReauthenticate}
                  data-testid="reauth-form"
                  className="mt-5 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] p-4"
                >
                  <p className="text-sm font-medium text-[var(--tr-fg)]">
                    {t("security.reauth.title")}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                    {t("security.reauth.description")}
                  </p>
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={reauthPassword}
                      onChange={(e) => setReauthPassword(e.target.value)}
                      placeholder={t("security.reauth.passwordPlaceholder")}
                      aria-label={t("security.reauth.passwordAria")}
                      data-testid="reauth-password-input"
                      className="flex-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)]"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      data-testid="reauth-submit-btn"
                      className="tr-btn tr-btn-primary px-4 py-2 text-sm"
                    >
                      {t("security.reauth.confirmAction")}
                    </button>
                  </div>
                </form>
              ) : null}
            </section>

            {/* Conditional Neutral Account & Storage Status (invisible in standard self-host) */}
            {showEntitlementCard && entitlements ? (
              <section
                data-testid="account-entitlement-card"
                className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs"
              >
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-start gap-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                      <HardDrive className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                          {t("security.accountStatus.title")}
                        </h2>
                        <span
                          data-testid="account-entitlement-status"
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                            entitlementStatusKind === "suspended"
                              ? "border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] text-[var(--tr-danger-fg)]"
                              : entitlementStatusKind === "expired" ||
                                  entitlementStatusKind === "expiring_soon"
                                ? "border-[var(--tr-warn)]/45 bg-[var(--tr-warn-soft)] text-[var(--tr-warn-fg)]"
                                : "border-[var(--tr-accent)]/30 bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]"
                          }`}
                        >
                          {entitlementStatusKind === "suspended"
                            ? t("security.accountStatus.statusSuspended")
                            : entitlementStatusKind === "expired"
                              ? t("security.accountStatus.statusExpired")
                              : entitlementStatusKind === "expiring_soon"
                                ? t("security.accountStatus.statusExpiringSoon")
                                : t("security.accountStatus.statusActive")}
                        </span>
                      </div>
                      <div className="mt-1 space-y-1 text-xs text-[var(--tr-fg-muted)]">
                        {entitlements.expiresAt ? (
                          <p
                            data-testid="account-expiry-date"
                            className="tabular-nums"
                          >
                            {entitlementStatusKind === "expired"
                              ? t("security.accountStatus.expiredOn", {
                                  date: formatShortDateOnly(
                                    entitlements.expiresAt,
                                    fmtLocale,
                                  ),
                                })
                              : t("security.accountStatus.activeUntil", {
                                  date: formatShortDateOnly(
                                    entitlements.expiresAt,
                                    fmtLocale,
                                  ),
                                })}
                          </p>
                        ) : null}
                        {entitlementStatusKind === "expired" &&
                        entitlements.graceUntil ? (
                          <p
                            data-testid="account-grace-date"
                            className="font-medium text-[var(--tr-fg)] tabular-nums"
                          >
                            {t("security.accountStatus.graceUntil", {
                              date: formatShortDateOnly(
                                entitlements.graceUntil,
                                fmtLocale,
                              ),
                            })}
                          </p>
                        ) : null}
                        <p>{t("security.accountStatus.exportAlwaysAvailable")}</p>
                      </div>
                    </div>
                  </div>

                  <a
                    href="/api/v1/export"
                    download="tresorium-export.zip"
                    data-testid="entitlement-export-link"
                    className="tr-btn tr-btn-secondary inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    {t("security.accountStatus.exportZipAction")}
                  </a>
                </div>

                {entitlements.limits.storageBytes !== null ? (
                  <div
                    data-testid="account-storage-meter"
                    className="mt-5 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                      <span className="font-medium text-[var(--tr-fg-muted)]">
                        {t("security.accountStatus.storageLabel")}
                      </span>
                      <span className="font-semibold text-[var(--tr-fg)] tabular-nums">
                        {t("security.accountStatus.storageUsage", {
                          used: formatStorageMegabytes(
                            entitlements.storageUsedBytes,
                            fmtLocale,
                          ),
                          limit: formatStorageMegabytes(
                            entitlements.limits.storageBytes,
                            fmtLocale,
                          ),
                        })}
                      </span>
                    </div>
                    <progress
                      max={1000}
                      value={storagePermille}
                      aria-label={t("security.accountStatus.storageLabel")}
                      className={storageProgressClass}
                    />
                  </div>
                ) : null}
              </section>
            ) : null}

            <div className="grid gap-6 lg:grid-cols-2">
              {/* Passkeys Management Card */}
              <section className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                    <Fingerprint className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                      {t("security.passkeys.title")}
                    </h2>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {t("security.passkeys.description")}
                    </p>
                  </div>
                </div>

                <form
                  onSubmit={handleRegisterPasskey}
                  className="mt-5 space-y-2"
                >
                  <label
                    htmlFor="passkey-name"
                    className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                  >
                    {t("security.passkeys.label")}
                  </label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      id="passkey-name"
                      type="text"
                      value={passkeyName}
                      onChange={(e) => setPasskeyName(e.target.value)}
                      placeholder={t("security.passkeys.placeholder")}
                      data-testid="passkey-name-input"
                      className="flex-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)]"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      data-testid="register-passkey-btn"
                      className="tr-btn tr-btn-primary inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm"
                    >
                      <Fingerprint className="h-4 w-4" aria-hidden="true" />
                      {t("security.passkeys.registerAction")}
                    </button>
                  </div>
                </form>

                <div className="mt-5">
                  <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("security.passkeys.registeredCount", {
                      count: passkeys.length,
                    })}
                  </p>
                  {passkeys.length === 0 ? (
                    <p
                      data-testid="passkeys-empty"
                      className="mt-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-5 text-center text-xs text-[var(--tr-fg-muted)]"
                    >
                      {t("security.passkeys.empty")}
                    </p>
                  ) : (
                    <ul
                      data-testid="passkeys-list"
                      className="mt-2 divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)]"
                    >
                      {passkeys.map((pk) => (
                        <li
                          key={pk.id}
                          data-testid="passkey-item"
                          className="flex items-center justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-[var(--tr-fg)]">
                              {pk.name || t("security.passkeys.defaultName")}
                            </p>
                            <p className="text-xs text-[var(--tr-fg-muted)]">
                              {pk.backedUp
                                ? t("security.passkeys.synced")
                                : t("security.passkeys.deviceBound")}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="delete-passkey-btn"
                            onClick={() =>
                              setPendingConfirm({
                                kind: "delete_passkey",
                                id: pk.id,
                                name: pk.name || t("security.passkeys.defaultName"),
                              })
                            }
                            disabled={busy}
                            className="inline-flex items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger-soft)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("security.passkeys.removeAction")}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>

              {/* TOTP & Recovery Codes Management Card */}
              <section className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                    <KeyRound className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                      {t("security.totp.title")}
                    </h2>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {t("security.totp.description")}
                    </p>
                  </div>
                </div>

                {!user.twoFactorEnabled && !totpSetup ? (
                  <form onSubmit={handleEnableTotp} className="mt-5 space-y-3">
                    <div>
                      <label
                        htmlFor="totp-enable-password"
                        className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("security.totp.enablePasswordLabel")}
                      </label>
                      <input
                        id="totp-enable-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={totpEnablePassword}
                        onChange={(e) => setTotpEnablePassword(e.target.value)}
                        placeholder={t("security.reauth.passwordPlaceholder")}
                        data-testid="totp-enable-password"
                        className={FIELD_INPUT_CLASS}
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busy}
                      data-testid="enable-totp-btn"
                      className="tr-btn tr-btn-primary inline-flex w-full items-center justify-center gap-1.5 px-4 py-2 text-sm"
                    >
                      <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                      {t("security.totp.enableAction")}
                    </button>
                  </form>
                ) : null}

                {totpSetup ? (
                  <div className="mt-5 space-y-4">
                    <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-[var(--tr-fg-muted)]">
                          {t("security.totp.setupKeyTitle")}
                        </p>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopy("totp-secret", totpSetup.secret)
                          }
                          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tr-accent)] hover:underline"
                        >
                          {copiedKey === "totp-secret" ? (
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          {copiedKey === "totp-secret"
                            ? t("security.copied")
                            : t("security.copy")}
                        </button>
                      </div>
                      <p
                        data-testid="totp-secret"
                        className="mt-1.5 break-all font-mono text-sm font-semibold text-[var(--tr-fg)] tabular-nums"
                      >
                        {totpSetup.secret}
                      </p>
                      <p
                        data-testid="totp-uri"
                        className="mt-2 break-all font-mono text-[11px] text-[var(--tr-fg-muted)]"
                      >
                        {totpSetup.totpURI}
                      </p>
                    </div>

                    {totpSetup.backupCodes.length > 0 ? (
                      <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] p-4">
                        <p className="text-xs font-semibold text-[var(--tr-fg)]">
                          {t("security.totp.recoveryCodesSaveTitle")}
                        </p>
                        <ul
                          data-testid="backup-codes-list"
                          className="mt-2 grid grid-cols-2 gap-1.5 font-mono text-xs text-[var(--tr-fg)] tabular-nums"
                        >
                          {totpSetup.backupCodes.map((code) => (
                            <li
                              key={code}
                              data-testid="backup-code-item"
                              className="rounded border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1"
                            >
                              {code}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <form
                      onSubmit={handleConfirmTotpSetup}
                      className="space-y-3"
                    >
                      <div>
                        <label
                          htmlFor="totp-setup-code"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("security.totp.confirmCodeLabel")}
                        </label>
                        <input
                          id="totp-setup-code"
                          type="text"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          required
                          value={totpSetupCode}
                          onChange={(e) => setTotpSetupCode(e.target.value)}
                          placeholder="000000"
                          data-testid="totp-setup-code-input"
                          className={`${FIELD_INPUT_CLASS} font-mono tracking-widest tabular-nums`}
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        data-testid="totp-setup-confirm-btn"
                        className="tr-btn tr-btn-primary inline-flex w-full items-center justify-center px-4 py-2 text-sm"
                      >
                        {t("security.totp.confirmAction")}
                      </button>
                    </form>
                  </div>
                ) : null}

                {user.twoFactorEnabled && !totpSetup ? (
                  <div className="mt-5 space-y-4">
                    {revealedBackupCodes.length > 0 ? (
                      <div className="rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-accent-soft)]/50 p-4">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-[var(--tr-fg)]">
                            {t("security.totp.activeRecoveryCodes")}
                          </p>
                          <button
                            type="button"
                            onClick={() =>
                              handleCopy(
                                "backup-codes",
                                revealedBackupCodes.join("\n"),
                              )
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tr-accent)] hover:underline"
                          >
                            {copiedKey === "backup-codes" ? (
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            {copiedKey === "backup-codes"
                              ? t("security.copied")
                              : t("security.copyAll")}
                          </button>
                        </div>
                        <ul
                          data-testid="backup-codes-list"
                          className="mt-2 grid grid-cols-2 gap-1.5 font-mono text-xs text-[var(--tr-fg)] tabular-nums"
                        >
                          {revealedBackupCodes.map((code) => (
                            <li
                              key={code}
                              data-testid="backup-code-item"
                              className="rounded border border-[var(--tr-border)] bg-[var(--tr-surface)] px-2 py-1"
                            >
                              {code}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <form onSubmit={handleDisableTotp} className="space-y-3">
                      <div>
                        <label
                          htmlFor="totp-manage-password"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("security.totp.managePasswordLabel")}
                        </label>
                        <input
                          id="totp-manage-password"
                          type="password"
                          autoComplete="current-password"
                          required
                          value={totpManagePassword}
                          onChange={(e) => setTotpManagePassword(e.target.value)}
                          placeholder={t("security.reauth.passwordPlaceholder")}
                          data-testid="totp-manage-password"
                          className={FIELD_INPUT_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <button
                          type="button"
                          onClick={handleRegenerateBackupCodes}
                          disabled={busy || !totpManagePassword}
                          data-testid="regenerate-backup-codes-btn"
                          className="tr-btn tr-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 px-3 py-2 text-sm"
                        >
                          <RefreshCw className="h-4 w-4" aria-hidden="true" />
                          {t("security.totp.regenerateAction")}
                        </button>
                        <button
                          type="submit"
                          disabled={busy || !totpManagePassword}
                          data-testid="disable-totp-btn"
                          className="inline-flex items-center justify-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-3 py-2 text-sm font-medium text-[var(--tr-danger)] transition hover:opacity-90 disabled:opacity-50"
                        >
                          {t("security.totp.disableAction")}
                        </button>
                      </div>
                    </form>
                  </div>
                ) : null}
              </section>
            </div>

            {/* Active Devices & Personal Access Tokens Grid */}
            <div className="grid gap-6 lg:grid-cols-2">
              {/* Active Devices / Sessions Card */}
              <section
                data-testid="sessions-section"
                className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                      <Monitor className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                        {t("security.sessions.title")}
                      </h2>
                      <p className="text-xs text-[var(--tr-fg-muted)]">
                        {t("security.sessions.description")}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshAccessControls()}
                    disabled={busy}
                    aria-label={t("security.sessions.refreshAria")}
                    className="tr-btn tr-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("security.sessions.refresh")}
                  </button>
                </div>

                <div className="mt-5">
                  <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("security.sessions.activeCount", {
                      count: sessions.length,
                    })}
                  </p>
                  {sessions.length === 0 ? (
                    <p
                      data-testid="sessions-empty"
                      className="mt-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-5 text-center text-xs text-[var(--tr-fg-muted)]"
                    >
                      {t("security.sessions.empty")}
                    </p>
                  ) : (
                    <ul
                      data-testid="sessions-list"
                      className="mt-2 divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)]"
                    >
                      {sessions.map((session) => {
                        const deviceLabel = parseUserAgentLabel(
                          session.userAgent,
                          t("security.sessions.browserFallback"),
                        );
                        return (
                        <li
                          key={session.id}
                          data-testid="session-item"
                          className="flex items-start justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p
                                data-testid="session-device-label"
                                className="text-sm font-medium text-[var(--tr-fg)]"
                              >
                                {deviceLabel}
                              </p>
                              {session.current ? (
                                <span
                                  data-testid="current-session-badge"
                                  className="inline-flex items-center rounded-full bg-[var(--tr-accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--tr-accent-soft-fg)]"
                                >
                                  {t("security.sessions.currentDevice")}
                                </span>
                              ) : null}
                            </div>
                            <p className="mt-0.5 font-mono text-xs text-[var(--tr-fg-muted)] tabular-nums">
                              {t("security.sessions.ipAndActive", {
                                ip:
                                  session.ipAddress?.trim() ||
                                  t("security.sessions.unknownIp"),
                                activeAt: formatShortTimestamp(
                                  session.updatedAt,
                                  fmtLocale,
                                  neverLabel,
                                ),
                              })}
                            </p>
                            <p className="mt-0.5 text-[11px] text-[var(--tr-fg-subtle)] tabular-nums">
                              {t("security.sessions.expiresAt", {
                                expiresAt: formatShortTimestamp(
                                  session.expiresAt,
                                  fmtLocale,
                                  neverLabel,
                                ),
                              })}
                            </p>
                            {session.userAgent ? (
                              <div className="mt-1">
                                <TechNote summary={t("security.sessions.technicalDetails")}>
                                  <p className="break-all font-mono text-[11px] text-[var(--tr-fg-muted)]">
                                    {session.userAgent}
                                  </p>
                                </TechNote>
                              </div>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            data-testid="revoke-session-btn"
                            onClick={() =>
                              setPendingConfirm({
                                kind: "revoke_session",
                                sessionId: session.id,
                                isCurrent: session.current,
                                deviceLabel,
                              })
                            }
                            disabled={busy}
                            className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger-soft)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("security.sessions.revokeAction")}
                          </button>
                        </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>

              {/* PAT card */}
              <section
                data-testid="pat-section"
                className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs"
              >
                <div className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                    <Key className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                      {t("security.pat.title")}
                    </h2>
                    <p className="text-xs text-[var(--tr-fg-muted)]">
                      {t("security.pat.description")}
                    </p>
                  </div>
                </div>

                {createdPat ? (
                  <div
                    data-testid="pat-created-banner"
                    className="mt-5 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-[var(--tr-fg)]">
                          {t("security.pat.createdTitle")}
                        </p>
                        <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                          {t("security.pat.createdMeta", {
                            name: createdPat.name,
                            expiresAt: formatShortTimestamp(
                              createdPat.expiresAt,
                              fmtLocale,
                              neverLabel,
                            ),
                          })}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setCreatedPat(null)}
                        aria-label={t("security.pat.dismissAria")}
                        className="rounded p-1 text-[var(--tr-fg-muted)] transition hover:text-[var(--tr-fg)]"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                    <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2">
                      <code
                        data-testid="pat-plaintext-token"
                        className="break-all font-mono text-xs text-[var(--tr-fg)]"
                      >
                        {createdPat.token}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopy("pat-token", createdPat.token)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] px-2 py-1 text-xs font-medium text-[var(--tr-accent)] transition hover:bg-[var(--tr-accent-soft)]"
                      >
                        {copiedKey === "pat-token" ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        {copiedKey === "pat-token"
                          ? t("security.copied")
                          : t("security.copy")}
                      </button>
                    </div>
                  </div>
                ) : null}

                <form
                  onSubmit={handleCreatePat}
                  data-testid="create-pat-form"
                  className="mt-5 space-y-3"
                >
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="pat-name-input"
                        className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("security.pat.nameLabel")}
                      </label>
                      <input
                        id="pat-name-input"
                        type="text"
                        required
                        maxLength={128}
                        value={patName}
                        onChange={(e) => setPatName(e.target.value)}
                        placeholder={t("security.pat.namePlaceholder")}
                        data-testid="pat-name-input"
                        className={FIELD_INPUT_CLASS}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="pat-expiry-select"
                        className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                      >
                        {t("security.pat.expirationLabel")}
                      </label>
                      <select
                        id="pat-expiry-select"
                        value={patExpiryDays}
                        onChange={(e) =>
                          setPatExpiryDays(Number(e.target.value))
                        }
                        data-testid="pat-expiry-select"
                        className={FIELD_INPUT_CLASS}
                      >
                        <option value={7}>
                          {t("security.pat.daysOption", { count: 7 })}
                        </option>
                        <option value={30}>
                          {t("security.pat.daysOption", { count: 30 })}
                        </option>
                        <option value={90}>
                          {t("security.pat.daysOption", { count: 90 })}
                        </option>
                        <option value={365}>
                          {t("security.pat.daysOption", { count: 365 })}
                        </option>
                      </select>
                    </div>
                  </div>

                  <fieldset>
                    <legend className="text-xs font-medium text-[var(--tr-fg-muted)]">
                      {t("security.patScopes.legend")}
                    </legend>
                    <div className="mt-1.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {SELECTABLE_PAT_SCOPES.map((scopeItem) => {
                        const checked = patScopes.includes(scopeItem.value);
                        return (
                          <label
                            key={scopeItem.value}
                            className={`flex cursor-pointer items-start gap-2 rounded-[var(--tr-radius-sm)] border px-2.5 py-1.5 text-xs transition ${
                              checked
                                ? "border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] text-[var(--tr-fg)]"
                                : "border-[var(--tr-border)] bg-[var(--tr-surface)] text-[var(--tr-fg-muted)] hover:bg-[var(--tr-surface-2)]"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                handleTogglePatScope(scopeItem.value)
                              }
                              data-testid={`pat-scope-${scopeItem.value}`}
                              className="mt-0.5 h-3.5 w-3.5 accent-[var(--tr-accent)]"
                            />
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="block leading-snug font-medium text-[var(--tr-fg)]">
                                {t(scopeItem.labelKey)}
                              </span>
                              <span className="block font-mono text-[11px] text-[var(--tr-fg-muted)]">
                                {scopeItem.value}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>

                  <button
                    type="submit"
                    disabled={
                      busy || patName.trim().length === 0 || patScopes.length === 0
                    }
                    data-testid="create-pat-btn"
                    className="tr-btn tr-btn-primary inline-flex w-full items-center justify-center gap-1.5 px-4 py-2 text-sm"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {t("security.pat.createAction")}
                  </button>
                </form>

                <div className="mt-5">
                  <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("security.pat.activeCount", {
                      count: activeRegularTokens.length,
                    })}
                  </p>
                  {activeRegularTokens.length === 0 ? (
                    <p
                      data-testid="pat-empty"
                      className="mt-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-5 text-center text-xs text-[var(--tr-fg-muted)]"
                    >
                      {t("security.pat.empty")}
                    </p>
                  ) : (
                    <ul
                      data-testid="pat-list"
                      className="mt-2 divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)]"
                    >
                      {activeRegularTokens.map((tok) => (
                        <li
                          key={tok.id}
                          data-testid="pat-item"
                          className="flex items-start justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="truncate text-sm font-medium text-[var(--tr-fg)]">
                                {tok.name}
                              </p>
                              <span className="rounded bg-[var(--tr-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--tr-fg-muted)]">
                                {tok.tokenPrefix}…
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {tok.scopes.map((sc) => (
                                <span
                                  key={sc}
                                  className="rounded-full bg-[var(--tr-accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--tr-accent-soft-fg)]"
                                >
                                  {sc}
                                </span>
                              ))}
                            </div>
                            <p className="mt-1 text-[11px] text-[var(--tr-fg-muted)] tabular-nums">
                              {t("security.pat.expiresAndUsed", {
                                expiresAt: formatShortTimestamp(
                                  tok.expiresAt,
                                  fmtLocale,
                                  neverLabel,
                                ),
                                lastUsedAt: formatShortTimestamp(
                                  tok.lastUsedAt,
                                  fmtLocale,
                                  neverLabel,
                                ),
                              })}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="revoke-pat-btn"
                            onClick={() =>
                              setPendingConfirm({
                                kind: "revoke_pat",
                                tokenId: tok.id,
                                name: tok.name,
                                isInbox: false,
                              })
                            }
                            disabled={busy}
                            className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger-soft)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("security.pat.revokeAction")}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            </div>

            {/* Dedicated Private Inbox Webhook PAT Card */}
            {showInboxSection && inboxNsReady ? (
              <section
                data-testid="inbox-pat-section"
                className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                      <Inbox className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                        {t("inbox.tokens.sectionTitle")}
                      </h2>
                      <p className="text-xs text-[var(--tr-fg-muted)]">
                        {t("inbox.tokens.sectionSubtitle")}
                      </p>
                    </div>
                  </div>
                  <span className="inline-flex items-center rounded-full bg-[var(--tr-accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[var(--tr-accent-soft-fg)]">
                    {t("inbox.tokens.isolatedScopeBadge")}
                  </span>
                </div>

                {!inboxModuleEnabled ? (
                  <p
                    data-testid="inbox-pat-module-disabled"
                    className="mt-4 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] px-4 py-3 text-xs text-[var(--tr-fg)]"
                  >
                    {t("inbox.tokens.moduleDisabledNotice")}
                  </p>
                ) : null}

                {createdInboxPat ? (
                  <div
                    data-testid="inbox-pat-created-banner"
                    className="mt-5 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)]/40 bg-[var(--tr-warn-soft)] p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-[var(--tr-fg)]">
                          {t("inbox.tokens.createdBannerTitle")}
                        </p>
                        <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                          {t("inbox.tokens.createdBannerMeta", {
                            name: createdInboxPat.name,
                            source: createdInboxPat.inboxSource ?? "",
                            expiresAt: formatShortTimestamp(
                              createdInboxPat.expiresAt,
                              fmtLocale,
                              neverLabel,
                            ),
                          })}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setCreatedInboxPat(null)}
                        aria-label={t("inbox.tokens.dismiss")}
                        className="rounded p-1 text-[var(--tr-fg-muted)] transition hover:text-[var(--tr-fg)]"
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                    <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2">
                      <code
                        data-testid="inbox-pat-plaintext-token"
                        className="break-all font-mono text-xs text-[var(--tr-fg)]"
                      >
                        {createdInboxPat.token}
                      </code>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopy("inbox-pat-token", createdInboxPat.token)
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-xs)] border border-[var(--tr-border)] px-2 py-1 text-xs font-medium text-[var(--tr-accent)] transition hover:bg-[var(--tr-accent-soft)]"
                      >
                        {copiedKey === "inbox-pat-token" ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        {copiedKey === "inbox-pat-token"
                          ? t("inbox.tokens.copied")
                          : t("inbox.tokens.copy")}
                      </button>
                    </div>
                  </div>
                ) : null}

                {inboxModuleEnabled ? (
                  <form
                    onSubmit={handleCreateInboxPat}
                    data-testid="create-inbox-pat-form"
                    className="mt-5 space-y-3"
                  >
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="inbox-pat-name-input"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("inbox.tokens.nameLabel")}
                        </label>
                        <input
                          id="inbox-pat-name-input"
                          type="text"
                          required
                          maxLength={128}
                          disabled={busy}
                          value={inboxPatName}
                          onChange={(e) => setInboxPatName(e.target.value)}
                          placeholder={t("inbox.tokens.namePlaceholder")}
                          data-testid="inbox-pat-name-input"
                          className={FIELD_INPUT_CLASS}
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="inbox-pat-source-select"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("inbox.tokens.sourceLabel")}
                        </label>
                        <select
                          id="inbox-pat-source-select"
                          disabled={busy}
                          value={inboxPatSourcePreset}
                          onChange={(e) =>
                            setInboxPatSourcePreset(
                              e.target.value as InboxTokenSourcePreset,
                            )
                          }
                          data-testid="inbox-pat-source-select"
                          className={FIELD_INPUT_CLASS}
                        >
                          {INBOX_TOKEN_SOURCE_PRESETS.map((preset) => (
                            <option key={preset} value={preset}>
                              {t(`inbox.tokens.sources.${preset}`)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label
                          htmlFor="inbox-pat-expiry-input"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("inbox.tokens.expiresAtLabel")}
                        </label>
                        <input
                          id="inbox-pat-expiry-input"
                          type="date"
                          required
                          min={inboxExpiryMinDate}
                          max={inboxExpiryMaxDate}
                          disabled={busy}
                          value={inboxPatExpiryDate}
                          onChange={(e) => setInboxPatExpiryDate(e.target.value)}
                          data-testid="inbox-pat-expiry-input"
                          className={`${FIELD_INPUT_CLASS} tabular-nums`}
                        />
                      </div>
                    </div>

                    {inboxPatSourcePreset === "custom_automation" ? (
                      <div>
                        <label
                          htmlFor="inbox-pat-custom-source-input"
                          className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                        >
                          {t("inbox.tokens.customSourceLabel")}
                        </label>
                        <input
                          id="inbox-pat-custom-source-input"
                          type="text"
                          required
                          maxLength={64}
                          disabled={busy}
                          value={inboxPatCustomSource}
                          onChange={(e) =>
                            setInboxPatCustomSource(e.target.value)
                          }
                          placeholder={t("inbox.tokens.customSourcePlaceholder")}
                          data-testid="inbox-pat-custom-source-input"
                          className={`${FIELD_INPUT_CLASS} font-mono`}
                        />
                        <p className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                          {t("inbox.tokens.customSourceHint")}
                        </p>
                      </div>
                    ) : null}

                    <button
                      type="submit"
                      disabled={
                        busy ||
                        inboxPatName.trim().length === 0 ||
                        !inboxPatExpiryDate ||
                        (inboxPatSourcePreset === "custom_automation" &&
                          inboxPatCustomSource.trim().length === 0)
                      }
                      data-testid="create-inbox-pat-btn"
                      className="tr-btn tr-btn-primary inline-flex w-full items-center justify-center gap-1.5 px-4 py-2 text-sm sm:w-auto"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      {t("inbox.tokens.createButton")}
                    </button>
                  </form>
                ) : null}

                <div className="mt-5">
                  <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                    {t("inbox.tokens.activeCount", {
                      count: activeInboxTokens.length,
                    })}
                  </p>
                  {activeInboxTokens.length === 0 ? (
                    <p
                      data-testid="inbox-pat-empty"
                      className="mt-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-5 text-center text-xs text-[var(--tr-fg-muted)]"
                    >
                      {t("inbox.tokens.empty")}
                    </p>
                  ) : (
                    <ul
                      data-testid="inbox-pat-list"
                      className="mt-2 divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)]"
                    >
                      {activeInboxTokens.map((tok) => (
                        <li
                          key={tok.id}
                          data-testid="inbox-pat-item"
                          className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="truncate text-sm font-medium text-[var(--tr-fg)]">
                                {tok.name}
                              </p>
                              <span className="rounded bg-[var(--tr-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--tr-fg-muted)]">
                                {tok.tokenPrefix}…
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-1.5">
                              <span className="rounded-full bg-[var(--tr-accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--tr-accent-soft-fg)]">
                                {INBOX_PAT_SCOPE}
                              </span>
                              {tok.inboxSource ? (
                                <span
                                  data-testid="inbox-pat-item-source"
                                  className="rounded-full bg-[var(--tr-surface-2)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--tr-fg-muted)]"
                                >
                                  {t("inbox.tokens.sourceBadge", {
                                    source: tok.inboxSource,
                                  })}
                                </span>
                              ) : null}
                            </div>
                            <p className="mt-1 text-[11px] text-[var(--tr-fg-muted)] tabular-nums">
                              {t("inbox.tokens.expiresAndUsed", {
                                expiresAt: formatShortTimestamp(
                                  tok.expiresAt,
                                  fmtLocale,
                                  neverLabel,
                                ),
                                lastUsedAt: tok.lastUsedAt
                                  ? formatShortTimestamp(
                                      tok.lastUsedAt,
                                      fmtLocale,
                                      neverLabel,
                                    )
                                  : t("inbox.tokens.neverUsed"),
                              })}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="revoke-inbox-pat-btn"
                            onClick={() =>
                              setPendingConfirm({
                                kind: "revoke_pat",
                                tokenId: tok.id,
                                name: tok.name,
                                isInbox: true,
                              })
                            }
                            disabled={busy}
                            className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger-soft)] disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("inbox.tokens.revokeButton")}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {inboxModuleEnabled ? (
                  <div
                    data-testid="inbox-aliases-section"
                    className="mt-6 border-t border-[var(--tr-border)] pt-5"
                  >
                    <div>
                      <h3 className="text-sm font-semibold text-[var(--tr-fg)]">
                        {t("inbox.aliases.sectionTitle")}
                      </h3>
                      <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                        {t("inbox.aliases.sectionSubtitle")}
                      </p>
                    </div>

                    {privateAccounts.length === 0 ? (
                      <p
                        data-testid="inbox-aliases-no-accounts"
                        className="mt-3 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-4 text-xs text-[var(--tr-fg-muted)]"
                      >
                        {t("inbox.aliases.noPrivateAccounts")}
                      </p>
                    ) : (
                      <form
                        onSubmit={handleSaveInboxAlias}
                        data-testid="inbox-alias-form"
                        className="mt-4 space-y-3"
                      >
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <label
                              htmlFor="inbox-alias-input"
                              className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                            >
                              {t("inbox.aliases.aliasLabel")}
                            </label>
                            <input
                              id="inbox-alias-input"
                              type="text"
                              required
                              maxLength={64}
                              disabled={busy}
                              value={inboxAliasInput}
                              onChange={(e) => setInboxAliasInput(e.target.value)}
                              placeholder={t("inbox.aliases.aliasPlaceholder")}
                              data-testid="inbox-alias-input"
                              className={`${FIELD_INPUT_CLASS} font-mono`}
                            />
                            <p className="mt-1 text-[11px] text-[var(--tr-fg-muted)]">
                              {t("inbox.aliases.aliasHint")}
                            </p>
                          </div>
                          <div>
                            <label
                              htmlFor="inbox-alias-account-select"
                              className="block text-xs font-medium text-[var(--tr-fg-muted)]"
                            >
                              {t("inbox.aliases.accountLabel")}
                            </label>
                            <select
                              id="inbox-alias-account-select"
                              required
                              disabled={busy}
                              value={inboxAliasAccountId}
                              onChange={(e) =>
                                setInboxAliasAccountId(e.target.value)
                              }
                              data-testid="inbox-alias-account-select"
                              className={FIELD_INPUT_CLASS}
                            >
                              <option value="" disabled>
                                {t("inbox.aliases.accountPlaceholder")}
                              </option>
                              {privateAccounts.map((acc) => (
                                <option key={acc.id} value={acc.id}>
                                  {acc.name} ({acc.currency})
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <button
                          type="submit"
                          disabled={
                            busy ||
                            inboxAliasInput.trim().length === 0 ||
                            !inboxAliasAccountId
                          }
                          data-testid="save-inbox-alias-btn"
                          className="tr-btn tr-btn-primary inline-flex w-full items-center justify-center gap-1.5 px-4 py-2 text-sm sm:w-auto"
                        >
                          <Plus className="h-4 w-4" aria-hidden="true" />
                          {t("inbox.aliases.saveButton")}
                        </button>
                      </form>
                    )}

                    <div className="mt-4">
                      <p className="text-xs font-medium text-[var(--tr-fg-muted)]">
                        {t("inbox.aliases.activeCount", {
                          count: inboxAliases.length,
                        })}
                      </p>
                      {inboxAliases.length === 0 ? (
                        <p
                          data-testid="inbox-alias-empty"
                          className="mt-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border)] px-4 py-4 text-center text-xs text-[var(--tr-fg-muted)]"
                        >
                          {t("inbox.aliases.empty")}
                        </p>
                      ) : (
                        <ul
                          data-testid="inbox-alias-list"
                          className="mt-2 divide-y divide-[var(--tr-border)] rounded-[var(--tr-radius-md)] border border-[var(--tr-border)]"
                        >
                          {inboxAliases.map((item) => (
                            <li
                              key={item.id}
                              data-testid="inbox-alias-item"
                              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="rounded bg-[var(--tr-surface-2)] px-2 py-0.5 font-mono text-xs font-medium text-[var(--tr-fg)]">
                                    {item.alias}
                                  </span>
                                  <span className="truncate text-sm text-[var(--tr-fg-muted)]">
                                    {item.accountName} ({item.accountCurrency})
                                  </span>
                                </div>
                              </div>
                              <button
                                type="button"
                                data-testid="delete-inbox-alias-btn"
                                onClick={() =>
                                  void handleDeleteInboxAlias(
                                    item.alias,
                                    item.revision,
                                  )
                                }
                                disabled={busy}
                                className="inline-flex shrink-0 items-center gap-1 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger-soft)] disabled:opacity-50"
                              >
                                <Trash2
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                {t("inbox.aliases.deleteButton")}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* Optional per-user BLIK phone preference (strictly private, excluded from financial exports) */}
            <section
              data-testid="blik-preferences-section"
              className="rounded-[var(--tr-radius)] border border-[var(--tr-border)] bg-[var(--tr-surface)] p-6 shadow-xs"
            >
              <div className="flex items-start gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent-soft)] text-[var(--tr-accent-soft-fg)]">
                  <Phone className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                    {t("security.blikPreferences.title")}
                  </h2>
                  <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                    {t("security.blikPreferences.description")}
                  </p>
                </div>
              </div>

              <form
                className="mt-4 space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  setBlikPhoneStatus(null);
                  setBlikPhoneError(null);
                  const parsed = parseBlikPhoneInput(blikPhoneInput);
                  if (parsed.errorCode === "CARD_SECRET_FORBIDDEN") {
                    setBlikPhoneError(
                      t("security.blikPreferences.cardSecretError"),
                    );
                    return;
                  }
                  if (parsed.errorCode === "INVALID_BLIK_PHONE") {
                    setBlikPhoneError(
                      t("security.blikPreferences.invalidError"),
                    );
                    return;
                  }
                  setSavingBlikPhone(true);
                  void saveUserPreferences({ blikPhone: parsed.normalized })
                    .then((saved) => {
                      const nextVal = saved.blikPhone ?? parsed.normalized;
                      setSavedBlikPhone(nextVal);
                      setBlikPhoneInput(nextVal ?? "");
                      setBlikPhoneStatus(
                        nextVal
                          ? t("security.blikPreferences.savedNotice")
                          : t("security.blikPreferences.clearedNotice"),
                      );
                    })
                    .catch(() => {
                      setBlikPhoneError(
                        t("security.blikPreferences.saveError"),
                      );
                    })
                    .finally(() => {
                      setSavingBlikPhone(false);
                    });
                }}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="flex-1">
                    <label
                      htmlFor="security-blik-phone"
                      className="block text-xs font-medium text-[var(--tr-fg)]"
                    >
                      {t("security.blikPreferences.label")}
                    </label>
                    <input
                      id="security-blik-phone"
                      type="tel"
                      inputMode="tel"
                      maxLength={32}
                      autoComplete="tel"
                      value={blikPhoneInput}
                      onChange={(e) => {
                        setBlikPhoneInput(e.target.value);
                        setBlikPhoneStatus(null);
                        setBlikPhoneError(null);
                      }}
                      placeholder={t("security.blikPreferences.placeholder")}
                      data-testid="blik-phone-input"
                      className={FIELD_INPUT_CLASS}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="submit"
                      disabled={savingBlikPhone}
                      data-testid="blik-phone-save-btn"
                      className="inline-flex min-h-[40px] items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-accent)] px-4 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                    >
                      {savingBlikPhone
                        ? t("common.saving")
                        : t("security.blikPreferences.saveAction")}
                    </button>
                    {savedBlikPhone ? (
                      <button
                        type="button"
                        disabled={savingBlikPhone}
                        data-testid="blik-phone-clear-btn"
                        onClick={() => {
                          setBlikPhoneStatus(null);
                          setBlikPhoneError(null);
                          setSavingBlikPhone(true);
                          void saveUserPreferences({ blikPhone: null })
                            .then(() => {
                              setSavedBlikPhone(null);
                              setBlikPhoneInput("");
                              setBlikPhoneStatus(
                                t("security.blikPreferences.clearedNotice"),
                              );
                            })
                            .catch(() => {
                              setBlikPhoneError(
                                t("security.blikPreferences.saveError"),
                              );
                            })
                            .finally(() => {
                              setSavingBlikPhone(false);
                            });
                        }}
                        className="inline-flex min-h-[40px] items-center justify-center rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-xs font-semibold text-[var(--tr-fg)] transition hover:bg-[var(--tr-surface-2)] disabled:opacity-50"
                      >
                        {t("security.blikPreferences.clearAction")}
                      </button>
                    ) : null}
                  </div>
                </div>

                <p className="text-xs text-[var(--tr-fg-muted)]">
                  {t("security.blikPreferences.privacyNote")}
                </p>

                {blikPhoneError ? (
                  <p
                    role="alert"
                    data-testid="blik-phone-error"
                    className="text-xs font-medium text-[var(--tr-danger)]"
                  >
                    {blikPhoneError}
                  </p>
                ) : null}
                {blikPhoneStatus ? (
                  <p
                    role="status"
                    data-testid="blik-phone-status"
                    className="text-xs font-medium text-[var(--tr-positive)]"
                  >
                    {blikPhoneStatus}
                  </p>
                ) : null}
              </form>
            </section>

            {/* Self-Service GDPR Account Deletion */}
            <section
              data-testid="delete-account-section"
              className="rounded-[var(--tr-radius)] border border-[var(--tr-danger)]/30 bg-[var(--tr-surface)] p-6 shadow-xs"
            >
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tr-radius-sm)] bg-[var(--tr-danger-soft)] text-[var(--tr-danger)]">
                    <Trash2 className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-[var(--tr-fg)]">
                      {t("security.deleteAccount.title")}
                    </h2>
                    <p className="mt-0.5 text-xs text-[var(--tr-fg-muted)]">
                      {t("security.deleteAccount.description")}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="open-delete-account-btn"
                  disabled={busy || deletingAccount}
                  onClick={() => {
                    setDeleteError(null);
                    setDeletePassword("");
                    setDeleteReauthNeeded(false);
                    setDeleteDialogOpen(true);
                  }}
                  className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)]/40 bg-[var(--tr-danger-soft)] px-4 py-2 text-xs font-semibold text-[var(--tr-danger)] transition hover:bg-[var(--tr-danger)] hover:text-white disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  {t("security.deleteAccount.openAction")}
                </button>
              </div>
            </section>
          </div>
        )}
      </ContentContainer>

      <ConfirmDestructiveDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!open && !deletingAccount) {
            setDeleteDialogOpen(false);
            setDeleteError(null);
            setDeletePassword("");
            setDeleteReauthNeeded(false);
          }
        }}
        testId="delete-account-dialog"
        confirmTestId="delete-account-confirm-btn"
        cancelTestId="delete-account-cancel-btn"
        title={t("security.deleteAccount.dialogTitle")}
        description={t("security.deleteAccount.dialogDescription")}
        confirmLabel={t("security.deleteAccount.confirmAction")}
        confirmingLabel={t("security.deleteAccount.deleting")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={deletingAccount}
        confirmDisabled={
          deleteReauthNeeded && deletePassword.trim().length === 0
        }
        errorMessage={deleteError}
        onConfirm={handleDeleteAccount}
      >
        <div className="space-y-3">
          {(() => {
            const formatWsLabel = (ws: SecurityWorkspaceSummary): string => {
              const trimmed = ws.name?.trim();
              if (trimmed) return trimmed;
              if (ws.kind === "business") {
                return t("security.deleteAccount.businessWorkspaceFallback");
              }
              if (ws.kind === "household") {
                return t("security.deleteAccount.householdWorkspaceFallback");
              }
              return t("security.deleteAccount.personalWorkspaceFallback");
            };
            const activeWs =
              workspaces.find((ws) => ws.id === activeWorkspaceId) ??
              workspaces[0] ??
              null;
            const activeWsLabel = activeWs ? formatWsLabel(activeWs) : null;
            const otherWsNames =
              workspaces.length > 1
                ? workspaces
                    .filter((ws) => ws.id !== activeWs?.id)
                    .map(formatWsLabel)
                : [];
            return (
              <div className="flex flex-col gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3 text-xs text-[var(--tr-fg-muted)]">
                <p>{t("security.deleteAccount.exportReminder")}</p>
                {activeWsLabel ? (
                  <p
                    data-testid="delete-account-active-workspace"
                    className="font-medium text-[var(--tr-fg)]"
                  >
                    {t("security.deleteAccount.activeWorkspaceExportNote", {
                      workspace: activeWsLabel,
                    })}
                  </p>
                ) : null}
                {otherWsNames.length > 0 ? (
                  <p data-testid="delete-account-other-workspaces">
                    {t("security.deleteAccount.otherWorkspacesNote", {
                      workspaces: otherWsNames.join(", "),
                    })}
                  </p>
                ) : null}
                <a
                  href="/api/v1/export"
                  download="tresorium-export.zip"
                  data-testid="delete-account-export-btn"
                  className="tr-btn tr-btn-secondary inline-flex min-h-[40px] items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  {activeWsLabel
                    ? `${t("security.deleteAccount.exportAction")} — ${activeWsLabel}`
                    : t("security.deleteAccount.exportAction")}
                </a>
              </div>
            );
          })()}
          {deleteReauthNeeded ? (
            <div>
              <label
                htmlFor="delete-account-password"
                className="block text-xs font-medium text-[var(--tr-fg-muted)]"
              >
                {t("security.deleteAccount.passwordLabel")}
              </label>
              <input
                id="delete-account-password"
                type="password"
                autoComplete="current-password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                placeholder={t("security.deleteAccount.passwordPlaceholder")}
                data-testid="delete-account-password-input"
                className={FIELD_INPUT_CLASS}
              />
            </div>
          ) : null}
        </div>
      </ConfirmDestructiveDialog>

      <ConfirmDestructiveDialog
        open={pendingConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirm(null);
        }}
        testId="security-confirm-dialog"
        confirmTestId="security-confirm-btn"
        cancelTestId="security-confirm-cancel-btn"
        title={
          pendingConfirm?.kind === "revoke_session"
            ? pendingConfirm.isCurrent
              ? t("confirm.securityCurrentSessionRevokeTitle")
              : t("confirm.securitySessionRevokeTitle")
            : pendingConfirm?.kind === "revoke_pat"
              ? pendingConfirm.isInbox
                ? t("confirm.securityInboxPatRevokeTitle", {
                    name: pendingConfirm.name,
                  })
                : t("confirm.securityPatRevokeTitle", {
                    name: pendingConfirm.name,
                  })
              : pendingConfirm?.kind === "delete_passkey"
                ? t("confirm.securityPasskeyRemoveTitle", {
                    name: pendingConfirm.name,
                  })
                : t("confirm.securityTotpDisableTitle")
        }
        description={
          pendingConfirm?.kind === "revoke_session"
            ? pendingConfirm.isCurrent
              ? t("confirm.securityCurrentSessionRevokeDesc")
              : t("confirm.securitySessionRevokeDesc", {
                  device: pendingConfirm.deviceLabel,
                })
            : pendingConfirm?.kind === "revoke_pat"
              ? pendingConfirm.isInbox
                ? t("confirm.securityInboxPatRevokeDesc")
                : t("confirm.securityPatRevokeDesc")
              : pendingConfirm?.kind === "delete_passkey"
                ? t("confirm.securityPasskeyRemoveDesc")
                : t("confirm.securityTotpDisableDesc")
        }
        confirmLabel={
          pendingConfirm?.kind === "revoke_session"
            ? t("security.sessions.revokeAction")
            : pendingConfirm?.kind === "revoke_pat"
              ? pendingConfirm.isInbox
                ? t("inbox.tokens.revokeButton")
                : t("security.pat.revokeAction")
              : pendingConfirm?.kind === "delete_passkey"
                ? t("security.passkeys.removeAction")
                : t("security.totp.disableAction")
        }
        confirmingLabel={t("confirm.revoking")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={busy}
        onConfirm={async () => {
          if (!pendingConfirm) return;
          const action = pendingConfirm;
          if (action.kind === "revoke_session") {
            await handleRevokeSession(action.sessionId, action.isCurrent);
          } else if (action.kind === "revoke_pat") {
            await handleRevokePat(action.tokenId, action.isInbox);
          } else if (action.kind === "delete_passkey") {
            await handleDeletePasskey(action.id);
          } else {
            await executeDisableTotp();
          }
          setPendingConfirm(null);
        }}
      />
    </div>
  );
}
