import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  StatePanel,
} from "@tresorium/ui";
import { Briefcase, Download, Lock } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch("/api/security/csrf", { credentials: "include" });
  if (!res.ok) throw new Error(`CSRF fetch failed (${res.status})`);
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("Missing CSRF token");
  return data.csrfToken;
}

const INPUT_CLASS = "tr-input";
const LABEL_CLASS = "block text-xs font-semibold text-[var(--tr-fg)]";

export interface AccountantPackProps {
  readonly defaultPeriod: string;
}

export interface AccountantPackPageProps {
  readonly workspaceKind: "personal" | "household" | "business";
  readonly defaultPeriod: string;
  readonly onOpenBusiness: () => void;
  readonly onOpenExport: () => void;
}

/**
 * Full `/business/accountant` route page rendered inside the lazy `business`-namespaced
 * chunk so cold entries NEVER flash raw `business.accountantPackPageTitle` keys.
 */
export function AccountantPackPage({
  workspaceKind,
  defaultPeriod,
  onOpenBusiness,
  onOpenExport,
}: AccountantPackPageProps): React.JSX.Element {
  const { t } = useTranslation();

  const accountantSignals = React.useMemo<readonly TresoSignalId[]>(
    () => (workspaceKind !== "business" ? ["jdg_workspace_required"] : []),
    [workspaceKind],
  );

  useTresoScreen({
    screenId: "accountant_pack",
    subTab: workspaceKind !== "business" ? "workspace_required" : "period",
    realSignals: accountantSignals,
    entityHint: "accountant_pack",
    dataState: workspaceKind !== "business" ? "disabled" : "ready",
  });

  useTresoFocusTarget("accountant.period", () => {
    const el = document.getElementById("accountant-period-input");
    focusDomElementSafely(el);
  });

  if (workspaceKind !== "business") {
    return (
      <StatePanel
        state="empty"
        testId="accountant-pack-workspace-required"
        title={t("business.accountantPackTitle")}
        description={t("business.workspaceRequired", {
          kind: t("onboarding.workspaceKinds.business"),
        })}
        action={
          <Button variant="primary" size="sm" onClick={onOpenBusiness}>
            {t("modules.business.title")}
          </Button>
        }
      />
    );
  }

  return (
    <div
      className="mx-auto max-w-4xl space-y-6"
      data-testid="accountant-pack-page"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="tr-heading text-2xl font-bold tracking-tight">
              {t("business.accountantPackPageTitle")}
            </h1>
            <ContextHelpButton
              target={{ guideId: "accountant-pack" }}
              testId="accountant-pack-help-btn"
            />
          </div>
          <p className="tr-muted max-w-2xl text-sm">
            {t("business.accountantPackPageSubtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="accountant-pack-open-business-btn"
            onClick={onOpenBusiness}
          >
            <Briefcase className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("nav.businessCosts")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="accountant-pack-open-full-export-btn"
            onClick={onOpenExport}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("nav.export")}</span>
          </Button>
        </div>
      </div>
      <AccountantPack defaultPeriod={defaultPeriod} />
    </div>
  );
}

export function AccountantPack({
  defaultPeriod,
}: AccountantPackProps): React.JSX.Element {
  const { t } = useTranslation();
  const [period, setPeriod] = React.useState(defaultPeriod);
  const [recipient, setRecipient] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [exporting, setExporting] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);

  React.useEffect(() => {
    setPeriod(defaultPeriod);
  }, [defaultPeriod]);

  const handleDownload = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (!password) return;
    setExporting(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const csrf = await fetchCsrfToken();
      const trimmedRecipient = recipient.trim();
      const params: Record<string, unknown> = {
        period: period.trim(),
        ...(trimmedRecipient ? { recipient: trimmedRecipient } : {}),
      };

      const reauthRes = await fetch("/api/security/reauthenticate", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          password,
          exportGrant: {
            purpose: "accountant_pack",
            params,
          },
        }),
      });
      if (!reauthRes.ok) {
        throw new Error(`Reauthentication failed (${reauthRes.status})`);
      }
      const reauthData = (await reauthRes.json()) as {
        exportGrant?: { nonce?: string };
      };
      const nonce = reauthData.exportGrant?.nonce;
      if (!nonce) {
        throw new Error("Missing export grant nonce");
      }

      const packRes = await fetch("/api/v1/business/accountant-pack", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          ...params,
          exportGrantNonce: nonce,
        }),
      });
      if (!packRes.ok) {
        throw new Error(`Export failed (${packRes.status})`);
      }

      const blob = await packRes.blob();
      const downloadUrl = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = downloadUrl;
        a.download = trimmedRecipient
          ? `tresorium-accountant-pack-${period}.zip.age`
          : `tresorium-accountant-pack-${period}.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(downloadUrl);
      }

      setPassword("");
      setSuccessMessage(t("business.accountantPackSuccess"));
    } catch {
      setErrorMessage(t("business.accountantPackError"));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card data-testid="accountant-pack-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Download className="h-5 w-5 text-[var(--tr-accent)]" aria-hidden="true" />
          <span>{t("business.accountantPackTitle")}</span>
        </CardTitle>
        <CardDescription>
          {t("business.accountantPackDescription")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="tr-muted text-xs">
          {t("business.accountantPackManualDeliveryNotice")}
        </p>

        <form
          onSubmit={(e) => {
            void handleDownload(e);
          }}
          className="grid gap-3 sm:grid-cols-2"
          data-testid="accountant-pack-form"
        >
          <div className="space-y-1">
            <label htmlFor="accountant-period-input" className={LABEL_CLASS}>
              {t("business.periodLabel")}
            </label>
            <input
              id="accountant-period-input"
              className={INPUT_CLASS}
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              placeholder="2026-03"
              required
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="accountant-password-input" className={LABEL_CLASS}>
              {t("business.accountantPackPasswordLabel")}
            </label>
            <input
              id="accountant-password-input"
              type="password"
              autoComplete="current-password"
              className={INPUT_CLASS}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label htmlFor="accountant-recipient-input" className={LABEL_CLASS}>
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                {t("business.accountantPackRecipientLabel")}
              </span>
            </label>
            <input
              id="accountant-recipient-input"
              className={INPUT_CLASS}
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              placeholder="age1... / age1pq1..."
            />
          </div>
          <div className="sm:col-span-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={exporting || !password}
              data-testid="download-accountant-pack-btn"
            >
              {exporting
                ? t("business.accountantPackGenerating")
                : t("business.accountantPackDownload")}
            </Button>
          </div>
        </form>

        {errorMessage ? (
          <p role="alert" className="text-sm text-[var(--tr-danger)]">
            {errorMessage}
          </p>
        ) : null}
        {successMessage ? (
          <p role="status" className="text-sm text-[var(--tr-accent)]">
            {successMessage}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
