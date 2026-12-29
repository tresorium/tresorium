import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@tresorium/ui";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";

export interface BrokerSyncPortfolioOption {
  readonly id: string;
  readonly name: string;
}

export interface BrokerSyncProps {
  readonly brokerSyncEnabled?: boolean;
  readonly portfolios?: readonly BrokerSyncPortfolioOption[];
  readonly onOpenFileImport?: () => void;
}

interface BrokerConnectionItem {
  readonly id: string;
  readonly provider: string;
  readonly status: string;
  readonly checkedAt: string | null;
  readonly accounts: readonly {
    readonly id: string;
    readonly remoteRef: string;
    readonly portfolioId: string | null;
    readonly active: boolean;
  }[];
}

interface BrokerPreviewState {
  readonly connectionId: string;
  readonly digest: string;
  readonly added: number;
  readonly linked: number;
  readonly revised: number;
  readonly unresolved: readonly string[];
  readonly basisMissing: readonly string[];
}

const KNOWN_BROKERS = [
  { id: "ibkr", label: "Interactive Brokers (Flex)", gateStatus: "file-only" },
  { id: "trading212", label: "Trading 212", gateStatus: "file-only" },
  { id: "kraken", label: "Kraken", gateStatus: "active" },
  { id: "coinbase", label: "Coinbase Advanced Trade", gateStatus: "file-only" },
  { id: "binance", label: "Binance Spot", gateStatus: "file-only" },
  { id: "bybit", label: "Bybit V5", gateStatus: "file-only" },
] as const;

async function fetchCsrfToken(): Promise<string> {
  const csrfRes = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
  });
  if (!csrfRes.ok) throw new Error("CSRF");
  const data = (await csrfRes.json()) as { csrfToken: string };
  return data.csrfToken;
}

export function BrokerSync({
  brokerSyncEnabled = false,
  portfolios = [],
  onOpenFileImport,
}: BrokerSyncProps): React.ReactElement {
  const { t } = useTranslation();
  const [connections, setConnections] = React.useState<
    readonly BrokerConnectionItem[]
  >([]);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<BrokerPreviewState | null>(null);

  // Connect form state (when a provider is active)
  const [selectedProvider, setSelectedProvider] = React.useState<string>("kraken");
  const [authMethod, setAuthMethod] = React.useState<"api" | "report" | "oauth">("api");
  const [secretInput, setSecretInput] = React.useState<string>("");
  const [accountsInput, setAccountsInput] = React.useState<string>("KRAKEN-MAIN");

  const tRef = React.useRef(t);
  tRef.current = t;

  const loadConnections = React.useCallback(async () => {
    try {
      const res = await fetch("/api/v1/brokers", { credentials: "include" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        connections?: readonly BrokerConnectionItem[];
      };
      setConnections(data.connections ?? []);
    } catch {
      if (brokerSyncEnabled) {
        setError(tRef.current("brokerSync.loadError"));
      }
    }
  }, [brokerSyncEnabled]);

  React.useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  const handleConnect = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const accounts = accountsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!secretInput.trim() || accounts.length === 0) {
      setError(t("brokerSync.connectValidationError", "Provide a read-only credential and at least one account ID."));
      return;
    }
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch("/api/v1/brokers/connect", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          provider:
            KNOWN_BROKERS.find(
              (b) =>
                b.id === selectedProvider &&
                (b.gateStatus as string) !== "file-only",
            )?.id ??
            KNOWN_BROKERS.find((b) => (b.gateStatus as string) !== "file-only")
              ?.id ??
            selectedProvider,
          method: authMethod,
          secret: secretInput,
          accounts,
        }),
      });
      setSecretInput("");
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? t("brokerSync.connectError", "Broker connection rejected."));
        return;
      }
      await loadConnections();
      setNotice(t("brokerSync.connectedNotice", "Broker connection verified and sealed."));
    } catch {
      setSecretInput("");
      setError(t("brokerSync.connectError", "Broker connection rejected."));
    }
  };

  const handleBindAccount = async (
    connectionId: string,
    remoteRef: string,
    portfolioId: string | null,
  ): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/brokers/${connectionId}/accounts`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `bind-${connectionId}-${remoteRef}-${Date.now()}`,
        },
        body: JSON.stringify({
          accounts: [{ remoteRef, portfolioId, active: true }],
        }),
      });
      if (!res.ok) throw new Error("BIND");
      await loadConnections();
    } catch {
      setError(t("brokerSync.bindError", "Failed to map broker account to portfolio."));
    }
  };

  const handlePreview = async (connectionId: string): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/brokers/${connectionId}/preview`, {
        credentials: "include",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? t("brokerSync.previewError", "Preview failed."));
        return;
      }
      const data = (await res.json()) as Omit<BrokerPreviewState, "connectionId">;
      setPreview({ connectionId, ...data });
    } catch {
      setError(t("brokerSync.previewError", "Preview failed."));
    }
  };

  const handleCommit = async (connectionId: string, digest: string): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/brokers/${connectionId}/commit`, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": `commit-${connectionId}-${digest.slice(0, 12)}`,
        },
        body: JSON.stringify({ digest }),
      });
      if (!res.ok) throw new Error("COMMIT");
      setPreview(null);
      setNotice(t("brokerSync.committedNotice", "Broker events committed to ledger."));
    } catch {
      setError(t("brokerSync.commitError", "Commit failed or preview digest expired."));
    }
  };

  const handleSync = async (connectionId: string): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/brokers/${connectionId}/sync`, {
        method: "POST",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": `sync-${connectionId}-${Date.now()}`,
        },
      });
      if (!res.ok) throw new Error("SYNC");
      setNotice(t("brokerSync.syncEnqueued", "Incremental broker sync enqueued."));
    } catch {
      setError(t("brokerSync.syncError", "Failed to enqueue broker sync."));
    }
  };

  const handleDisconnect = async (id: string): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const csrfToken = await fetchCsrfToken();
      const res = await fetch(`/api/v1/brokers/${id}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "x-csrf-token": csrfToken,
          "idempotency-key": `revoke-${id}-${Date.now()}`,
        },
      });
      if (!res.ok) throw new Error("REVOKE");
      const data = (await res.json().catch(() => ({}))) as {
        manualRevokeRequired?: boolean;
        manualRevokeMessage?: string | null;
      };
      setConnections((prev) =>
        prev.map((c) => (c.id === id ? { ...c, status: "revoked" } : c)),
      );
      if (data.manualRevokeMessage) {
        setNotice(data.manualRevokeMessage);
      }
    } catch {
      setError(t("brokerSync.revokeError"));
    }
  };

  return (
    <Card data-testid="broker-sync-panel">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <CardTitle>{t("brokerSync.title")}</CardTitle>
          <CardDescription>{t("brokerSync.description")}</CardDescription>
        </div>
        <ContextHelpButton
          target={{ guideId: "broker-file-import" }}
          testId="broker-sync-help-btn"
        />
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {KNOWN_BROKERS.map((b) => (
            <div
              key={b.id}
              data-testid={`broker-gate-${b.id}`}
              className="flex items-center justify-between rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-xs"
            >
              <span className="font-medium">{b.label}</span>
              <Badge variant="outline">{b.gateStatus}</Badge>
            </div>
          ))}
        </div>

        {(() => {
          const apiEligibleBrokers = KNOWN_BROKERS.filter(
            (b) => (b.gateStatus as string) !== "file-only",
          );
          if (!brokerSyncEnabled) return null;
          if (apiEligibleBrokers.length === 0) {
            return (
              <div
                role="note"
                data-testid="broker-file-only-notice"
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3.5 py-3 text-xs text-[var(--tr-fg-muted)]"
              >
                <span>{t("brokerSync.fileOnlyNotice")}</span>
                {onOpenFileImport ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="broker-file-only-import-btn"
                    onClick={onOpenFileImport}
                  >
                    {t("brokerSync.fileOnlyImportAction")}
                  </Button>
                ) : null}
              </div>
            );
          }
          const activeProvider =
            apiEligibleBrokers.find((b) => b.id === selectedProvider)?.id ??
            apiEligibleBrokers[0]!.id;
          return (
            <div className="space-y-3">
              <form
                onSubmit={(e) => void handleConnect(e)}
                className="grid grid-cols-1 gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs sm:grid-cols-4"
                data-testid="broker-connect-form"
              >
                <select
                  aria-label={t("brokerSync.providerLabel")}
                  className="tr-input px-2 py-1"
                  value={activeProvider}
                  onChange={(e) => setSelectedProvider(e.target.value)}
                >
                  {apiEligibleBrokers.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label} ({b.gateStatus})
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t("brokerSync.authMethodLabel")}
                  className="tr-input px-2 py-1"
                  value={authMethod}
                  onChange={(e) =>
                    setAuthMethod(e.target.value as "api" | "report" | "oauth")
                  }
                >
                  <option value="api">{t("brokerSync.authMethodApi")}</option>
                  <option value="report">{t("brokerSync.authMethodReport")}</option>
                  <option value="oauth">{t("brokerSync.authMethodOauth")}</option>
                </select>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder={t("brokerSync.secretPlaceholder")}
                  className="tr-input px-2 py-1"
                  value={secretInput}
                  onChange={(e) => setSecretInput(e.target.value)}
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder={t("brokerSync.accountsPlaceholder")}
                    className="tr-input min-w-0 flex-1 px-2 py-1"
                    value={accountsInput}
                    onChange={(e) => setAccountsInput(e.target.value)}
                  />
                  <Button type="submit" size="sm" variant="primary">
                    {t("brokerSync.connectAction")}
                  </Button>
                </div>
              </form>
              <div
                role="note"
                data-testid="broker-file-only-notice"
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-3.5 py-3 text-xs text-[var(--tr-fg-muted)]"
              >
                <span>{t("brokerSync.fileOnlyNotice")}</span>
                {onOpenFileImport ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="broker-file-only-import-btn"
                    onClick={onOpenFileImport}
                  >
                    {t("brokerSync.fileOnlyImportAction")}
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })()}

        {notice ? (
          <p className="text-xs text-[var(--tr-fg-muted)]" role="status">
            {notice}
          </p>
        ) : null}

        {error ? (
          <p className="text-xs text-[var(--tr-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        {preview ? (
          <div
            data-testid="broker-preview-card"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] p-3 text-xs"
          >
            <span>
              {t("brokerSync.previewSummary", {
                added: preview.added,
                linked: preview.linked,
                revised: preview.revised,
                unresolved: preview.unresolved.length,
              })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => void handleCommit(preview.connectionId, preview.digest)}
            >
              {t("brokerSync.commitAction", "Confirm & Commit")}
            </Button>
          </div>
        ) : null}

        {connections.length === 0 ? (
          <p className="text-xs text-[var(--tr-fg-muted)]">
            {t("brokerSync.emptyDescription")}
          </p>
        ) : (
          <div className="space-y-2">
            {connections.map((conn) => (
              <div
                key={conn.id}
                className="space-y-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-border)] px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold">{conn.provider}</span>{" "}
                    <Badge variant="outline">{conn.status}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {conn.status === "active" ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void handlePreview(conn.id)}
                        >
                          {t("brokerSync.previewAction", "Preview")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void handleSync(conn.id)}
                        >
                          {t("brokerSync.syncAction", "Sync")}
                        </Button>
                      </>
                    ) : null}
                    {conn.status !== "revoked" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => void handleDisconnect(conn.id)}
                      >
                        {t("brokerSync.disconnectAction")}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {conn.accounts.length > 0 && portfolios.length > 0 ? (
                  <div className="space-y-1 border-t border-[var(--tr-border)] pt-2">
                    {conn.accounts.map((acc) => (
                      <div
                        key={acc.id}
                        className="flex items-center justify-between gap-2"
                      >
                        <span>{acc.remoteRef}</span>
                        <select
                          aria-label={t("brokerSync.mapAccountAria", {
                            account: acc.remoteRef,
                          })}
                          className="rounded border border-[var(--tr-border)] bg-[var(--tr-bg)] px-2 py-1"
                          value={acc.portfolioId ?? ""}
                          onChange={(e) =>
                            void handleBindAccount(
                              conn.id,
                              acc.remoteRef,
                              e.target.value || null,
                            )
                          }
                        >
                          <option value="">{t("brokerSync.unmappedOption")}</option>
                          {portfolios.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
