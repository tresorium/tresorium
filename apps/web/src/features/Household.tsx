import type { Role, WorkspaceKind } from "@tresorium/core";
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
  ConfirmDestructiveDialog,
  Dialog,
  DialogClose,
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
  StatePanel,
  type UiLocaleId,
} from "@tresorium/ui";
import {
  AlertTriangle,
  ArrowRightLeft,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Download,
  KeyRound,
  Link2,
  LogOut,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  XCircle,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { getFormattingLocale } from "../i18n.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export interface WorkspaceSummaryItemDto {
  readonly id: string;
  readonly kind: WorkspaceKind;
  readonly name: string;
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly country: string;
  readonly enabledModules: readonly string[];
  readonly role: Role;
  readonly epoch: string;
  readonly createdAt: string;
}

export interface HouseholdMemberItemDto {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly role: Role;
  readonly epoch: string;
  readonly joinedAt: string;
  readonly isCurrentUser: boolean;
}

export interface HouseholdMembersPayloadDto {
  readonly workspaceId: string;
  readonly workspaceKind: WorkspaceKind;
  readonly workspaceName: string;
  readonly currentUserRole: Role;
  readonly members: readonly HouseholdMemberItemDto[];
}

export interface WorkspaceInviteItemDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly email: string;
  readonly role: Role;
  readonly status: "pending" | "accepted" | "revoked" | "expired";
  readonly invitedByUserId: string;
  readonly acceptedByUserId: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly acceptedAt: string | null;
  readonly revokedAt: string | null;
}

export interface HouseholdProps {
  readonly locale: UiLocaleId;
  readonly householdModuleEnabled: boolean;
  readonly familyAllowancesEnabled?: boolean;
  readonly onOpenAllowances?: () => void;
  readonly initialInviteToken?: string | null;
  readonly onInviteConsumed?: () => void;
  readonly onWorkspaceSwitched: () => Promise<void> | void;
  readonly onOpenSetup: () => void;
  readonly onOpenExport: () => void;
}

const INPUT_CLASS =
  "min-h-[40px] w-full rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] bg-[var(--tr-surface)] px-3 py-2 text-sm text-[var(--tr-fg)] placeholder:text-[var(--tr-fg-subtle)] transition hover:border-[var(--tr-border-strong)]";

const ROLE_OPTIONS: readonly Role[] = ["owner", "member", "viewer"];
const CURRENCY_OPTIONS = ["PLN", "EUR", "USD", "GBP", "CHF", "CZK", "SEK", "CAD"] as const;
const COUNTRY_OPTIONS = ["PL", "DE", "GB", "US", "FR", "CZ", "CH", "NL", "SE", "CA"] as const;
const TIMEZONE_OPTIONS = [
  "Europe/Warsaw",
  "Europe/Berlin",
  "Europe/London",
  "Europe/Paris",
  "Europe/Prague",
  "Europe/Zurich",
  "Europe/Amsterdam",
  "Europe/Stockholm",
  "America/New_York",
  "America/Toronto",
  "UTC",
] as const;

const SAFE_DOWNLOAD_FILENAME_RE = /^[a-zA-Z0-9._-]{1,160}$/;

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

function parseSafeDownloadFilename(
  contentDisposition: string | null,
  fallback: string,
): string {
  if (!contentDisposition) return fallback;
  const match = /filename="([^"]+)"/i.exec(contentDisposition);
  const candidate = match?.[1]?.trim();
  if (candidate && SAFE_DOWNLOAD_FILENAME_RE.test(candidate)) {
    return candidate;
  }
  return fallback;
}

function formatArchiveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
  }
}

function buildInviteLink(token: string): string {
  // Use a URL fragment (#invite=...) so browsers never transmit plaintext invite tokens
  // over HTTP or record them in server/reverse-proxy access logs.
  if (typeof window === "undefined") {
    return `/household#invite=${encodeURIComponent(token)}`;
  }
  return `${window.location.origin}/household#invite=${encodeURIComponent(token)}`;
}

function stripInviteFromCurrentUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  let changed = false;

  const rawHash = url.hash.replace(/^#/, "");
  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    if (hashParams.has("invite")) {
      hashParams.delete("invite");
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : "";
      changed = true;
    }
  }
  if (url.searchParams.has("invite")) {
    url.searchParams.delete("invite");
    changed = true;
  }
  if (changed) {
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

function formatDateTime(iso: string, fmtLocale: string): string {
  try {
    return new Intl.DateTimeFormat(fmtLocale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function extractApiErrorCode(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const rec = body as Record<string, unknown>;
  return typeof rec.code === "string" ? rec.code : null;
}

export function Household({
  locale,
  householdModuleEnabled,
  familyAllowancesEnabled = false,
  onOpenAllowances,
  initialInviteToken,
  onInviteConsumed,
  onWorkspaceSwitched,
  onOpenSetup,
  onOpenExport,
}: HouseholdProps): React.JSX.Element {
  const { t } = useTranslation();
  const fmtLocale = getFormattingLocale(locale);

  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [activeWorkspaceId, setActiveWorkspaceId] = React.useState<string>("");
  const [workspaces, setWorkspaces] = React.useState<WorkspaceSummaryItemDto[]>(
    [],
  );
  const [membersPayload, setMembersPayload] =
    React.useState<HouseholdMembersPayloadDto | null>(null);
  const [invites, setInvites] = React.useState<WorkspaceInviteItemDto[]>([]);

  const [bannerError, setBannerError] = React.useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = React.useState<string | null>(null);
  const [busyWorkspaceId, setBusyWorkspaceId] = React.useState<string | null>(
    null,
  );
  const [busyMemberId, setBusyMemberId] = React.useState<string | null>(null);
  const [busyInviteId, setBusyInviteId] = React.useState<string | null>(null);

  // Create household workspace dialog
  const [createOpen, setCreateOpen] = React.useState(false);
  const [newWsName, setNewWsName] = React.useState("");
  const [newWsCurrency, setNewWsCurrency] = React.useState("PLN");
  const [newWsCountry, setNewWsCountry] = React.useState("PL");
  const [newWsTimezone, setNewWsTimezone] = React.useState("Europe/Warsaw");
  const [creatingWs, setCreatingWs] = React.useState(false);
  const [createError, setCreateError] = React.useState<string | null>(null);

  // Create invite form
  const [inviteEmail, setInviteEmail] = React.useState("");
  const [inviteRole, setInviteRole] = React.useState<Role>("member");
  const [inviting, setInviting] = React.useState(false);
  const [inviteError, setInviteError] = React.useState<string | null>(null);
  const [generatedInvite, setGeneratedInvite] = React.useState<{
    readonly link: string;
    readonly email: string;
    readonly role: Role;
    readonly expiresAt: string;
  } | null>(null);
  const [copiedLink, setCopiedLink] = React.useState(false);
  const inviteLinkInputRef = React.useRef<HTMLInputElement | null>(null);
  const isMountedRef = React.useRef(true);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Accept invite form
  const [acceptTokenInput, setAcceptTokenInput] = React.useState(
    initialInviteToken ?? "",
  );
  const [accepting, setAccepting] = React.useState(false);
  const [acceptError, setAcceptError] = React.useState<string | null>(null);

  // Remove member confirmation dialog
  const [removeTarget, setRemoveTarget] =
    React.useState<HouseholdMemberItemDto | null>(null);

  // Voluntary leave dialog (with 1-click export BEFORE leaving!)
  const [leaveOpen, setLeaveOpen] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  const [leaveError, setLeaveError] = React.useState<string | null>(null);
  const [exportingBeforeLeave, setExportingBeforeLeave] = React.useState(false);
  const [leaveExportSuccess, setLeaveExportSuccess] = React.useState<{
    readonly filename: string;
    readonly bytes: number;
  } | null>(null);
  const [leaveExportError, setLeaveExportError] = React.useState<string | null>(
    null,
  );

  React.useEffect(() => {
    stripInviteFromCurrentUrl();
    if (initialInviteToken) {
      setAcceptTokenInput(initialInviteToken);
    }
  }, [initialInviteToken]);

  const mapErrorCodeToMessage = React.useCallback(
    (code: string | null): string => {
      switch (code) {
        case "PERSONAL_WORKSPACE_INVITE_FORBIDDEN":
          return t("household.errors.personalWorkspaceForbidden");
        case "MODULE_DISABLED":
          return t("household.errors.moduleDisabled");
        case "OWNER_REQUIRED":
        case "FORBIDDEN":
        case "INSUFFICIENT_SCOPE":
          return t("household.errors.forbidden");
        case "LAST_OWNER_REQUIRED":
          return t("household.errors.lastOwnerRequired");
        case "ALREADY_MEMBER":
          return t("household.errors.alreadyMember");
        case "EMAIL_NOT_VERIFIED":
          return t("household.errors.emailNotVerified");
        case "EMAIL_MISMATCH":
          return t("household.errors.emailMismatch");
        case "INVITE_EXPIRED":
          return t("household.errors.inviteExpired");
        case "INVITE_REVOKED":
          return t("household.errors.inviteRevoked");
        case "INVITE_ALREADY_USED":
          return t("household.errors.inviteAlreadyUsed");
        case "INVALID_INVITE":
          return t("household.errors.invalidInvite");
        case "INVALID_EMAIL":
          return t("household.errors.invalidEmail");
        case "ENTITLEMENT_LIMIT_REACHED":
          return t("household.errors.memberLimitReached");
        default:
          return t("household.errors.generic");
      }
    },
    [t],
  );

  const loadAll = React.useCallback(async (signal?: AbortSignal) => {
    setStatus("loading");
    setBannerError(null);
    try {
      const [wsRes, membersRes] = await Promise.all([
        fetch("/api/v1/workspaces", {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        }),
        fetch("/api/v1/household/members", {
          credentials: "include",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        }),
      ]);

      if (!wsRes.ok) {
        setStatus("error");
        return;
      }

      const wsData = (await wsRes.json()) as {
        activeWorkspaceId: string;
        workspaces: WorkspaceSummaryItemDto[];
      };
      setActiveWorkspaceId(wsData.activeWorkspaceId);
      setWorkspaces(wsData.workspaces);

      if (membersRes.ok) {
        const memData = (await membersRes.json()) as HouseholdMembersPayloadDto;
        setMembersPayload(memData);

        if (memData.currentUserRole === "owner") {
          const invRes = await fetch("/api/v1/household/invites", {
            credentials: "include",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          });
          if (invRes.ok) {
            const invData = (await invRes.json()) as {
              invites: WorkspaceInviteItemDto[];
            };
            setInvites(invData.invites);
          } else {
            setInvites([]);
          }
        } else {
          setInvites([]);
        }
      } else {
        setMembersPayload(null);
        setInvites([]);
      }

      setStatus("ready");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setStatus("error");
    }
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadAll]);

  const activeWorkspace = React.useMemo(
    () => workspaces.find((ws) => ws.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId],
  );

  const isOwner = membersPayload?.currentUserRole === "owner";
  const isPersonalWorkspace =
    (membersPayload?.workspaceKind ?? activeWorkspace?.kind) === "personal";

  const householdSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (status !== "ready" || !membersPayload) return [];
    const sigs: TresoSignalId[] = [];
    if (
      membersPayload.workspaceKind === "household" &&
      membersPayload.members.length <= 1
    ) {
      sigs.push("household_solo_workspace");
    }
    return sigs;
  }, [status, membersPayload]);

  useTresoScreen({
    screenId: "household",
    subTab: isPersonalWorkspace ? "personal" : "household",
    realSignals: householdSignals,
    entityHint: isPersonalWorkspace ? "personal" : "household",
    dataState:
      status === "loading" ? "loading" : status === "error" ? "error" : "ready",
  });

  useTresoFocusTarget("household.privacy", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="household-privacy-card"], [data-testid="household-page"]',
    );
    focusDomElementSafely(el);
  });
  const activeOwnerCount = React.useMemo(
    () =>
      (membersPayload?.members ?? []).filter((m) => m.role === "owner").length,
    [membersPayload],
  );
  const isSoleOwner = isOwner && activeOwnerCount <= 1;

  const handleSwitchWorkspace = React.useCallback(
    async (targetId: string) => {
      if (busyWorkspaceId || targetId === activeWorkspaceId) return;
      setBusyWorkspaceId(targetId);
      setBannerError(null);
      setBannerSuccess(null);
      setGeneratedInvite(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/v1/workspaces/switch", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ workspaceId: targetId }),
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setBannerError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        await onWorkspaceSwitched();
        if (isMountedRef.current) {
          await loadAll();
        }
      } catch {
        if (isMountedRef.current) {
          setBannerError(t("household.errors.generic"));
        }
      } finally {
        if (isMountedRef.current) {
          setBusyWorkspaceId(null);
        }
      }
    },
    [
      activeWorkspaceId,
      busyWorkspaceId,
      loadAll,
      mapErrorCodeToMessage,
      onWorkspaceSwitched,
      t,
    ],
  );

  const handleCreateWorkspace = React.useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (creatingWs) return;
      const trimmed = newWsName.trim();
      if (!trimmed || trimmed.length > 120) {
        setCreateError(t("household.createDialog.nameRequired"));
        return;
      }
      setCreatingWs(true);
      setCreateError(null);
      setBannerError(null);
      setBannerSuccess(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/v1/workspaces", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            name: trimmed,
            kind: "household",
            baseCurrency: newWsCurrency,
            country: newWsCountry,
            timezone: newWsTimezone,
          }),
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setCreateError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        setCreateOpen(false);
        setNewWsName("");
        setBannerSuccess(
          t("household.createDialog.createdToast", { name: trimmed }),
        );
        await onWorkspaceSwitched();
        if (isMountedRef.current) {
          await loadAll();
        }
      } catch {
        if (isMountedRef.current) {
          setCreateError(t("household.errors.generic"));
        }
      } finally {
        if (isMountedRef.current) {
          setCreatingWs(false);
        }
      }
    },
    [
      creatingWs,
      loadAll,
      mapErrorCodeToMessage,
      newWsCountry,
      newWsCurrency,
      newWsName,
      newWsTimezone,
      onWorkspaceSwitched,
      t,
    ],
  );

  const handleCreateInvite = React.useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (inviting) return;
      const trimmedEmail = inviteEmail.trim().toLowerCase();
      if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        setInviteError(t("household.errors.invalidEmail"));
        return;
      }
      setInviting(true);
      setInviteError(null);
      setBannerError(null);
      setCopiedLink(false);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/v1/household/invites", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({
            email: trimmedEmail,
            role: inviteRole,
          }),
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setInviteError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        const data = (await res.json()) as {
          token: string;
          invite: WorkspaceInviteItemDto;
        };
        setGeneratedInvite({
          link: buildInviteLink(data.token),
          email: data.invite.email,
          role: data.invite.role,
          expiresAt: data.invite.expiresAt,
        });
        setInviteEmail("");
        setInviteRole("member");
        setInvites((prev) => [data.invite, ...prev]);
      } catch {
        setInviteError(t("household.errors.generic"));
      } finally {
        setInviting(false);
      }
    },
    [inviteEmail, inviteRole, inviting, mapErrorCodeToMessage, t],
  );

  const handleCopyInviteLink = React.useCallback(async () => {
    if (!generatedInvite) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(generatedInvite.link);
      } else if (inviteLinkInputRef.current) {
        inviteLinkInputRef.current.focus();
        inviteLinkInputRef.current.select();
        document.execCommand("copy");
      }
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2500);
    } catch {
      if (inviteLinkInputRef.current) {
        inviteLinkInputRef.current.focus();
        inviteLinkInputRef.current.select();
      }
    }
  }, [generatedInvite]);

  const handleRevokeInvite = React.useCallback(
    async (inviteId: string) => {
      if (busyInviteId) return;
      setBusyInviteId(inviteId);
      setBannerError(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch(`/api/v1/household/invites/${inviteId}`, {
          method: "DELETE",
          credentials: "include",
          headers: {
            "x-csrf-token": csrfToken,
            "idempotency-key": createIdempotencyKey("revoke-invite"),
          },
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setBannerError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        const data = (await res.json()) as { invite: WorkspaceInviteItemDto };
        setInvites((prev) =>
          prev.map((item) => (item.id === inviteId ? data.invite : item)),
        );
      } catch {
        setBannerError(t("household.errors.generic"));
      } finally {
        setBusyInviteId(null);
      }
    },
    [busyInviteId, mapErrorCodeToMessage, t],
  );

  const handleAcceptInvite = React.useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (accepting) return;
      const tokenValue = acceptTokenInput.trim();
      if (!tokenValue) {
        setAcceptError(t("household.errors.invalidInvite"));
        return;
      }
      setAccepting(true);
      setAcceptError(null);
      setBannerError(null);
      setBannerSuccess(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/v1/household/invites/accept", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ token: tokenValue }),
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setAcceptError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        const data = (await res.json()) as {
          workspaceName: string;
          role: Role;
        };
        setAcceptTokenInput("");
        stripInviteFromCurrentUrl();
        onInviteConsumed?.();
        setBannerSuccess(
          t("household.accept.joinedToast", {
            workspace: data.workspaceName || t("household.kinds.household"),
            role: t(`household.roles.${data.role}`),
          }),
        );
        await onWorkspaceSwitched();
        if (isMountedRef.current) {
          await loadAll();
        }
      } catch {
        if (isMountedRef.current) {
          setAcceptError(t("household.errors.generic"));
        }
      } finally {
        if (isMountedRef.current) {
          setAccepting(false);
        }
      }
    },
    [
      acceptTokenInput,
      accepting,
      loadAll,
      mapErrorCodeToMessage,
      onInviteConsumed,
      onWorkspaceSwitched,
      t,
    ],
  );

  const handleRoleChange = React.useCallback(
    async (targetUserId: string, nextRole: Role) => {
      if (busyMemberId) return;
      setBusyMemberId(targetUserId);
      setBannerError(null);
      setBannerSuccess(null);
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch(`/api/v1/household/members/${targetUserId}`, {
          method: "PATCH",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ role: nextRole }),
        });
        if (!res.ok) {
          const errJson: unknown = await res.json().catch(() => null);
          setBannerError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
          return;
        }
        setBannerSuccess(t("household.members.roleUpdatedToast"));
        await loadAll();
      } catch {
        setBannerError(t("household.errors.generic"));
      } finally {
        setBusyMemberId(null);
      }
    },
    [busyMemberId, loadAll, mapErrorCodeToMessage, t],
  );

  const handleConfirmRemoveMember = React.useCallback(async () => {
    if (!removeTarget || busyMemberId) return;
    const targetId = removeTarget.userId;
    setBusyMemberId(targetId);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/household/members/${targetId}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
        },
      });
      if (!res.ok) {
        const errJson: unknown = await res.json().catch(() => null);
        setBannerError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
        return;
      }
      setRemoveTarget(null);
      setBannerSuccess(t("household.members.memberRemovedToast"));
      await loadAll();
    } catch {
      setBannerError(t("household.errors.generic"));
    } finally {
      setBusyMemberId(null);
    }
  }, [busyMemberId, loadAll, mapErrorCodeToMessage, removeTarget, t]);

  const handleDownloadPreLeaveExport = React.useCallback(async () => {
    if (exportingBeforeLeave) return;
    setExportingBeforeLeave(true);
    setLeaveExportError(null);
    setLeaveExportSuccess(null);
    try {
      const res = await fetch("/api/v1/export", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) {
        setLeaveExportError(t("household.leaveDialog.exportError"));
        return;
      }
      const blob = await res.blob();
      const filename = parseSafeDownloadFilename(
        res.headers.get("content-disposition"),
        "tresorium-export.zip",
      );
      triggerBlobDownload(blob, filename);
      setLeaveExportSuccess({ filename, bytes: blob.size });
    } catch {
      setLeaveExportError(t("household.leaveDialog.exportError"));
    } finally {
      setExportingBeforeLeave(false);
    }
  }, [exportingBeforeLeave, t]);

  const handleConfirmLeave = React.useCallback(async () => {
    if (leaving) return;
    setLeaving(true);
    setLeaveError(null);
    setBannerError(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/household/leave", {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
        },
      });
      if (!res.ok) {
        const errJson: unknown = await res.json().catch(() => null);
        setLeaveError(mapErrorCodeToMessage(extractApiErrorCode(errJson)));
        return;
      }
      setLeaveOpen(false);
      setLeaveExportSuccess(null);
      setBannerSuccess(t("household.leaveDialog.leftToast"));
      await onWorkspaceSwitched();
      if (isMountedRef.current) {
        await loadAll();
      }
    } catch {
      if (isMountedRef.current) {
        setLeaveError(t("household.errors.generic"));
      }
    } finally {
      if (isMountedRef.current) {
        setLeaving(false);
      }
    }
  }, [leaving, loadAll, mapErrorCodeToMessage, onWorkspaceSwitched, t]);

  const [pendingRoleChange, setPendingRoleChange] = React.useState<{
    readonly member: HouseholdMemberItemDto;
    readonly nextRole: Role;
  } | null>(null);
  const [privacyTechOpen, setPrivacyTechOpen] = React.useState(false);
  const inviteEmailInputRef = React.useRef<HTMLInputElement | null>(null);

  const handleRequestRoleChange = React.useCallback(
    (member: HouseholdMemberItemDto, nextRole: Role) => {
      if (member.role === nextRole) return;
      if (nextRole === "owner" || (member.isCurrentUser && member.role === "owner")) {
        setPendingRoleChange({ member, nextRole });
        return;
      }
      void handleRoleChange(member.userId, nextRole);
    },
    [handleRoleChange],
  );

  const handleFocusInviteForm = React.useCallback(() => {
    inviteEmailInputRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
    inviteEmailInputRef.current?.focus();
  }, []);

  if (status === "loading") {
    return (
      <StatePanel
        state="loading"
        testId="household-loading-state"
        title={t("household.loadingTitle")}
        description={t("household.loadingDescription")}
      />
    );
  }

  if (status === "error") {
    return (
      <StatePanel
        state="error"
        testId="household-error-state"
        title={t("household.errorTitle")}
        description={t("household.errorDescription")}
        action={
          <Button variant="primary" size="sm" onClick={() => void loadAll()}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("common.retry")}</span>
          </Button>
        }
      />
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6" data-testid="household-page">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight">
              {t("household.title")}
            </h1>
            {activeWorkspace ? (
              <Badge
                variant="accent"
                className="inline-flex items-center gap-1.5"
                data-testid="active-workspace-badge"
              >
                <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {activeWorkspace.name ||
                    t(`household.kinds.${activeWorkspace.kind}`)}
                </span>
              </Badge>
            ) : null}
          </div>
          <p className="tr-muted max-w-2xl text-sm">
            {t("household.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "household-privacy" }}
            testId="household-help-btn"
          />
          {isOwner && !isPersonalWorkspace && householdModuleEnabled ? (
            <Button
              variant="primary"
              size="sm"
              data-testid="header-invite-member-btn"
              onClick={handleFocusInviteForm}
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              <span>{t("household.invites.headerInviteCta")}</span>
            </Button>
          ) : null}
          <Button
            variant={
              isOwner && !isPersonalWorkspace && householdModuleEnabled
                ? "secondary"
                : "primary"
            }
            size="sm"
            data-testid="create-household-btn"
            onClick={() => {
              setCreateError(null);
              setCreateOpen(true);
            }}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t("household.workspaces.createButton")}</span>
          </Button>
          {!isPersonalWorkspace && membersPayload ? (
            <Button
              variant="secondary"
              size="sm"
              data-testid="open-leave-dialog-btn"
              onClick={() => {
                setLeaveError(null);
                setLeaveExportError(null);
                setLeaveExportSuccess(null);
                setLeaveOpen(true);
              }}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>{t("household.leave.button")}</span>
            </Button>
          ) : null}
        </div>
      </header>

      {!householdModuleEnabled ? (
        <Card
          className="border-[var(--tr-border-strong)]"
          data-testid="household-module-disabled-notice"
        >
          <CardContent className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <ShieldAlert
                className="mt-0.5 h-5 w-5 shrink-0 text-[var(--tr-warn)]"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-sm font-semibold">
                  {t("household.disabledNotice.title")}
                </p>
                <p className="tr-muted text-xs leading-relaxed">
                  {t("household.disabledNotice.description")}
                </p>
              </div>
            </div>
            <Button variant="secondary" size="sm" onClick={onOpenSetup}>
              {t("household.disabledNotice.openSetup")}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {bannerError ? (
        <div
          role="alert"
          data-testid="household-error-banner"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-4 py-3 text-sm text-[var(--tr-danger)]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{bannerError}</span>
        </div>
      ) : null}

      {bannerSuccess ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="household-success-banner"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] px-4 py-3 text-sm"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{bannerSuccess}</span>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Workspace Switcher */}
        <Card className="lg:col-span-7" data-testid="workspace-switcher-card">
          <CardHeader>
            <div className="flex items-start gap-3">
              <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <ArrowRightLeft className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <CardTitle>{t("household.workspaces.title")}</CardTitle>
                <CardDescription>
                  {t("household.workspaces.description")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {workspaces.map((ws) => {
              const isCurrent = ws.id === activeWorkspaceId;
              const isSwitching = busyWorkspaceId === ws.id;
              return (
                <div
                  key={ws.id}
                  data-testid={`workspace-item-${ws.id}`}
                  className="tr-surface-2 tr-border flex flex-col gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold">
                        {ws.name || t(`household.kinds.${ws.kind}`)}
                      </span>
                      <Badge variant={isCurrent ? "accent" : "default"}>
                        {t(`household.kinds.${ws.kind}`)}
                      </Badge>
                      <Badge variant="default">
                        {t(`household.roles.${ws.role}`)}
                      </Badge>
                    </div>
                    <p className="tr-muted text-xs">
                      {ws.baseCurrency} · {ws.country} · {ws.timezone}
                    </p>
                  </div>
                  <div className="shrink-0">
                    {isCurrent ? (
                      <Badge
                        variant="accent"
                        className="inline-flex items-center gap-1"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("household.workspaces.current")}</span>
                      </Badge>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyWorkspaceId !== null}
                        data-testid={`switch-workspace-${ws.id}`}
                        onClick={() => void handleSwitchWorkspace(ws.id)}
                      >
                        <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
                        <span>
                          {isSwitching
                            ? t("household.workspaces.switching")
                            : t("household.workspaces.switch")}
                        </span>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            <p className="tr-muted text-xs leading-relaxed">
              {t("household.workspaces.isolationHint")}
            </p>
          </CardContent>
        </Card>

        {/* Accept Invite */}
        <Card className="lg:col-span-5" data-testid="accept-invite-card">
          <CardHeader>
            <div className="flex items-start gap-3">
              <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <KeyRound className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <CardTitle>{t("household.accept.title")}</CardTitle>
                <CardDescription>
                  {t("household.accept.description")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={(e) => void handleAcceptInvite(e)}
              className="space-y-3"
            >
              <div className="space-y-1.5">
                <label
                  htmlFor="accept-invite-token"
                  className="block text-xs font-semibold"
                >
                  {t("household.accept.tokenLabel")}
                </label>
                <input
                  id="accept-invite-token"
                  type="text"
                  autoComplete="off"
                  value={acceptTokenInput}
                  onChange={(e) => {
                    setAcceptTokenInput(e.target.value);
                    setAcceptError(null);
                  }}
                  placeholder={t("household.accept.tokenPlaceholder")}
                  className={INPUT_CLASS}
                  data-testid="accept-invite-input"
                />
              </div>

              {acceptError ? (
                <p
                  role="alert"
                  data-testid="accept-invite-error"
                  className="text-xs font-medium text-[var(--tr-danger)]"
                >
                  {acceptError}
                </p>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                size="sm"
                className="w-full"
                disabled={accepting || !acceptTokenInput.trim()}
                data-testid="accept-invite-submit"
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>
                  {accepting
                    ? t("household.accept.submitting")
                    : t("household.accept.submit")}
                </span>
              </Button>
              <p className="tr-muted text-xs leading-relaxed">
                {t("household.accept.securityNote")}
              </p>
            </form>
          </CardContent>
        </Card>
      </div>

      {/* Members List */}
      {membersPayload ? (
        <Card data-testid="household-members-card">
          <CardHeader>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                  <Users className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <CardTitle>{t("household.members.title")}</CardTitle>
                  <CardDescription>
                    {t("household.members.description")}
                  </CardDescription>
                </div>
              </div>
              <Badge variant="default">
                {t("household.members.count", {
                  count: membersPayload.members.length,
                })}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {membersPayload.members.map((member) => {
              const isBusy = busyMemberId === member.userId;
              const isLastOwnerRow =
                member.role === "owner" && activeOwnerCount <= 1;
              return (
                <div
                  key={member.userId}
                  data-testid={`member-row-${member.userId}`}
                  className="tr-surface-2 tr-border flex flex-col gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold">
                        {member.name || member.email || member.userId}
                      </span>
                      {member.isCurrentUser ? (
                        <Badge variant="accent">
                          {t("household.members.youBadge")}
                        </Badge>
                      ) : null}
                      <Badge variant="default">
                        {t(`household.roles.${member.role}`)}
                      </Badge>
                    </div>
                    <p className="tr-muted truncate text-xs">
                      {member.email ? `${member.email} · ` : ""}
                      {t("household.members.joinedOn", {
                        date: formatDateTime(member.joinedAt, fmtLocale),
                      })}
                    </p>
                  </div>

                  {isOwner && !isPersonalWorkspace && (householdModuleEnabled || !member.isCurrentUser) ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {householdModuleEnabled ? (
                        <div className="w-36">
                          <Select
                            value={member.role}
                            disabled={isBusy || isLastOwnerRow}
                            onValueChange={(val) =>
                              handleRequestRoleChange(member, val as Role)
                            }
                          >
                            <SelectTrigger
                              aria-label={t("household.members.roleSelectAria", {
                                member: member.name || member.email || member.userId,
                              })}
                              data-testid={`member-role-select-${member.userId}`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {ROLE_OPTIONS.map((roleOpt) => (
                                  <SelectItem key={roleOpt} value={roleOpt}>
                                    {t(`household.roles.${roleOpt}`)}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}

                      {!member.isCurrentUser ? (
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={isBusy}
                          data-testid={`remove-member-${member.userId}`}
                          onClick={() => setRemoveTarget(member)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          <span>{t("household.members.remove")}</span>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
            <div className="rounded-xl border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5 text-xs space-y-2" data-testid="household-privacy-card">
              <p className="font-semibold text-[var(--tr-fg)]">
                {t("household.privacy.title")}
              </p>
              <p className="tr-muted leading-relaxed">
                {t("household.members.privateDataGuarantee")}
              </p>
              <Collapsible open={privacyTechOpen} onOpenChange={setPrivacyTechOpen}>
                <CollapsibleTrigger className="inline-flex items-center gap-1 font-medium text-[var(--tr-accent)] hover:underline">
                  <span>{t("household.privacy.technicalDetails")}</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${privacyTechOpen ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  />
                </CollapsibleTrigger>
                <CollapsibleContent className="tr-muted mt-1.5 leading-relaxed">
                  {t("household.privacy.technicalBody")}
                </CollapsibleContent>
              </Collapsible>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Owner Invitation Manager */}
      {isOwner && householdModuleEnabled ? (
        <Card data-testid="household-invites-card">
          <CardHeader>
            <div className="flex items-start gap-3">
              <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <UserPlus className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <CardTitle>{t("household.invites.title")}</CardTitle>
                <CardDescription>
                  {t("household.invites.description")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-5">
            {isPersonalWorkspace ? (
              <div className="tr-surface-2 tr-border flex flex-col gap-3 rounded-xl border p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <p className="text-sm font-semibold">
                    {t("household.invites.personalOnlyTitle")}
                  </p>
                  <p className="tr-muted text-xs leading-relaxed">
                    {t("household.invites.personalOnlyDescription")}
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setCreateError(null);
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  <span>{t("household.workspaces.createButton")}</span>
                </Button>
              </div>
            ) : (
              <>
                <form
                  onSubmit={(e) => void handleCreateInvite(e)}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end"
                >
                  <div className="space-y-1.5 sm:col-span-6">
                    <label
                      htmlFor="invite-email-input"
                      className="block text-xs font-semibold"
                    >
                      {t("household.invites.emailLabel")}
                    </label>
                    <input
                      ref={inviteEmailInputRef}
                      id="invite-email-input"
                      type="email"
                      required
                      value={inviteEmail}
                      onChange={(e) => {
                        setInviteEmail(e.target.value);
                        setInviteError(null);
                      }}
                      placeholder={t("household.invites.emailPlaceholder")}
                      className={INPUT_CLASS}
                      data-testid="invite-email-input"
                    />
                  </div>

                  <div className="space-y-1.5 sm:col-span-3">
                    <label
                      htmlFor="invite-role-trigger"
                      className="block text-xs font-semibold"
                    >
                      {t("household.invites.roleLabel")}
                    </label>
                    <Select
                      value={inviteRole}
                      onValueChange={(v) => setInviteRole(v as Role)}
                    >
                      <SelectTrigger
                        id="invite-role-trigger"
                        data-testid="invite-role-select"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {ROLE_OPTIONS.map((roleOpt) => (
                            <SelectItem key={roleOpt} value={roleOpt}>
                              {t(`household.roles.${roleOpt}`)}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="sm:col-span-3">
                    <Button
                      type="submit"
                      variant="primary"
                      size="md"
                      className="w-full"
                      disabled={inviting}
                      data-testid="create-invite-submit"
                    >
                      <Link2 className="h-4 w-4" aria-hidden="true" />
                      <span>
                        {inviting
                          ? t("household.invites.creating")
                          : t("household.invites.createButton")}
                      </span>
                    </Button>
                  </div>
                </form>

                {inviteError ? (
                  <p
                    role="alert"
                    data-testid="create-invite-error"
                    className="text-xs font-medium text-[var(--tr-danger)]"
                  >
                    {inviteError}
                  </p>
                ) : null}

                {generatedInvite ? (
                  <div
                    data-testid="generated-invite-box"
                    className="space-y-3 rounded-xl border border-[var(--tr-accent)] bg-[var(--tr-accent-soft)] p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-semibold">
                        {t("household.invites.generatedTitle", {
                          email: generatedInvite.email,
                        })}
                      </p>
                      <Badge variant="default" className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" aria-hidden="true" />
                        <span>
                          {t("household.invites.expiresAt", {
                            time: formatDateTime(
                              generatedInvite.expiresAt,
                              fmtLocale,
                            ),
                          })}
                        </span>
                      </Badge>
                    </div>
                    <p className="tr-muted text-xs leading-relaxed">
                      {t("household.invites.shownOnceHint")}
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        ref={inviteLinkInputRef}
                        type="text"
                        readOnly
                        value={generatedInvite.link}
                        aria-label={t("household.invites.linkInputAria")}
                        className={`${INPUT_CLASS} font-mono text-xs`}
                        data-testid="generated-invite-link-input"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        className="shrink-0"
                        data-testid="copy-invite-link-btn"
                        onClick={() => void handleCopyInviteLink()}
                      >
                        {copiedLink ? (
                          <Check className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <Copy className="h-4 w-4" aria-hidden="true" />
                        )}
                        <span>
                          {copiedLink
                            ? t("household.invites.copied")
                            : t("household.invites.copyLink")}
                        </span>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {/* Invite history */}
                <div className="space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider tr-muted">
                    {t("household.invites.listTitle")}
                  </h2>
                  {invites.length === 0 ? (
                    <p className="tr-muted text-xs">
                      {t("household.invites.empty")}
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {invites.map((inv) => (
                        <div
                          key={inv.id}
                          data-testid={`invite-row-${inv.id}`}
                          className="tr-surface-2 tr-border flex flex-col gap-2.5 rounded-xl border p-3 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-medium">
                                {inv.email}
                              </span>
                              <Badge variant="default">
                                {t(`household.roles.${inv.role}`)}
                              </Badge>
                              <Badge
                                variant={
                                  inv.status === "pending"
                                    ? "accent"
                                    : inv.status === "accepted"
                                      ? "outline"
                                      : "warn"
                                }
                              >
                                {t(`household.invites.statuses.${inv.status}`)}
                              </Badge>
                            </div>
                            <p className="tr-muted text-xs">
                              {t("household.invites.expiresAt", {
                                time: formatDateTime(inv.expiresAt, fmtLocale),
                              })}
                            </p>
                          </div>

                          {inv.status === "pending" ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busyInviteId === inv.id}
                              data-testid={`revoke-invite-${inv.id}`}
                              onClick={() => void handleRevokeInvite(inv.id)}
                            >
                              <XCircle className="h-4 w-4" aria-hidden="true" />
                              <span>{t("household.invites.revoke")}</span>
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Create Household Workspace Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent data-testid="create-household-dialog">
          <DialogHeader>
            <DialogTitle>{t("household.createDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("household.createDialog.description")}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => void handleCreateWorkspace(e)}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <label
                htmlFor="new-household-name"
                className="block text-xs font-semibold"
              >
                {t("household.createDialog.nameLabel")}
              </label>
              <input
                id="new-household-name"
                type="text"
                required
                maxLength={120}
                value={newWsName}
                onChange={(e) => {
                  setNewWsName(e.target.value);
                  setCreateError(null);
                }}
                placeholder={t("household.createDialog.namePlaceholder")}
                className={INPUT_CLASS}
                data-testid="new-household-name-input"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="new-household-currency"
                  className="block text-xs font-semibold"
                >
                  {t("household.createDialog.currencyLabel")}
                </label>
                <Select value={newWsCurrency} onValueChange={setNewWsCurrency}>
                  <SelectTrigger id="new-household-currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {CURRENCY_OPTIONS.map((ccy) => (
                        <SelectItem key={ccy} value={ccy}>
                          {ccy}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="new-household-country"
                  className="block text-xs font-semibold"
                >
                  {t("household.createDialog.countryLabel")}
                </label>
                <Select value={newWsCountry} onValueChange={setNewWsCountry}>
                  <SelectTrigger id="new-household-country">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {COUNTRY_OPTIONS.map((code) => (
                        <SelectItem key={code} value={code}>
                          {t(`countries.${code}`)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="new-household-tz"
                  className="block text-xs font-semibold"
                >
                  {t("household.createDialog.timezoneLabel")}
                </label>
                <Select value={newWsTimezone} onValueChange={setNewWsTimezone}>
                  <SelectTrigger id="new-household-tz">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {TIMEZONE_OPTIONS.map((tz) => (
                        <SelectItem key={tz} value={tz}>
                          {tz}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {createError ? (
              <p role="alert" className="text-xs font-medium text-[var(--tr-danger)]">
                {createError}
              </p>
            ) : null}

            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost" size="sm">
                  {t("common.cancel")}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={creatingWs}
                data-testid="confirm-create-household-btn"
              >
                {creatingWs
                  ? t("household.createDialog.submitting")
                  : t("household.createDialog.submit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Remove Member Confirmation Dialog */}
      <Dialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
      >
        <DialogContent data-testid="remove-member-dialog">
          <DialogHeader>
            <DialogTitle>{t("household.removeDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("household.removeDialog.description", {
                member:
                  removeTarget?.name ||
                  removeTarget?.email ||
                  removeTarget?.userId ||
                  "",
              })}
            </DialogDescription>
          </DialogHeader>
          <p className="tr-muted text-xs leading-relaxed">
            {t("household.removeDialog.privacyNote")}
          </p>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              variant="danger"
              size="sm"
              disabled={busyMemberId !== null}
              data-testid="confirm-remove-member-btn"
              onClick={() => void handleConfirmRemoveMember()}
            >
              {t("household.removeDialog.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Voluntary Leave Dialog with 1-Click Pre-Leave Export */}
      <Dialog open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DialogContent data-testid="leave-workspace-dialog">
          <DialogHeader>
            <DialogTitle>{t("household.leaveDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("household.leaveDialog.description", {
                workspace:
                  activeWorkspace?.name || t("household.kinds.household"),
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* Mandatory pre-leave export offer */}
            <div className="tr-surface-2 tr-border space-y-2.5 rounded-xl border p-3.5">
              <div className="flex items-start gap-2.5">
                <Download
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold">
                    {t("household.leaveDialog.exportTitle")}
                  </p>
                  <p className="tr-muted text-xs leading-relaxed">
                    {t("household.leaveDialog.exportDescription")}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exportingBeforeLeave}
                  data-testid="pre-leave-export-btn"
                  onClick={() => void handleDownloadPreLeaveExport()}
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {exportingBeforeLeave
                      ? t("household.leaveDialog.exporting")
                      : t("household.leaveDialog.exportButton")}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setLeaveOpen(false);
                    onOpenExport();
                  }}
                >
                  {t("household.leaveDialog.openExportPage")}
                </Button>
              </div>
              {leaveExportSuccess ? (
                <p
                  role="status"
                  className="text-xs font-medium text-[var(--tr-accent)]"
                >
                  {t("household.leaveDialog.exportSuccess", {
                    filename: leaveExportSuccess.filename,
                    size: formatArchiveBytes(leaveExportSuccess.bytes),
                  })}
                </p>
              ) : null}
              {leaveExportError ? (
                <p role="alert" className="text-xs font-medium text-[var(--tr-danger)]">
                  {leaveExportError}
                </p>
              ) : null}
            </div>

            {isSoleOwner ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] p-3 text-xs"
              >
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tr-warn)]"
                  aria-hidden="true"
                />
                <span>{t("household.leaveDialog.soleOwnerWarning")}</span>
              </div>
            ) : null}

            {leaveError ? (
              <p
                role="alert"
                data-testid="leave-workspace-error"
                className="text-xs font-medium text-[var(--tr-danger)]"
              >
                {leaveError}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">
                {t("common.cancel")}
              </Button>
            </DialogClose>
            <Button
              variant="danger"
              size="sm"
              disabled={leaving || isSoleOwner}
              data-testid="confirm-leave-workspace-btn"
              onClick={() => void handleConfirmLeave()}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>
                {leaving
                  ? t("household.leaveDialog.leaving")
                  : t("household.leaveDialog.confirm")}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={pendingRoleChange !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRoleChange(null);
        }}
        testId="household-role-confirm-dialog"
        confirmTestId="household-role-confirm-btn"
        cancelTestId="household-role-cancel-btn"
        variant="warn"
        title={t("household.roleConfirmDialog.title")}
        description={t("household.roleConfirmDialog.description", {
          member:
            pendingRoleChange?.member.name ||
            pendingRoleChange?.member.email ||
            pendingRoleChange?.member.userId ||
            "",
          role: pendingRoleChange
            ? t(`household.roles.${pendingRoleChange.nextRole}`)
            : "",
        })}
        confirmLabel={t("household.roleConfirmDialog.confirm")}
        confirmingLabel={t("common.saving")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        busy={busyMemberId !== null}
        onConfirm={async () => {
          if (!pendingRoleChange) return;
          const { member, nextRole } = pendingRoleChange;
          setPendingRoleChange(null);
          await handleRoleChange(member.userId, nextRole);
        }}
      />

      {familyAllowancesEnabled && onOpenAllowances ? (
        <Card data-testid="household-allowances-card">
          <CardHeader>
            <CardTitle className="text-base">
              {t("modules.family_allowances.title")}
            </CardTitle>
            <CardDescription>
              {t("modules.family_allowances.description")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              size="sm"
              variant="secondary"
              onClick={onOpenAllowances}
              data-testid="household-open-allowances-btn"
            >
              {t("modules.family_allowances.title")}
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
