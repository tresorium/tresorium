import type { ModuleKey } from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@tresorium/ui";
import {
  AlertTriangle,
  CheckCircle2,
  FileArchive,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
  Upload,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

export interface RestorePlanDto {
  digest: string;
  counts: Record<string, number>;
  missing: string[];
  modules: ModuleKey[];
}

function formatArchiveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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
  const json = (await res.json()) as { csrfToken?: unknown };
  if (typeof json.csrfToken !== "string" || json.csrfToken.length === 0) {
    throw new Error("CSRF_FETCH_FAILED");
  }
  return json.csrfToken;
}

export function Restore(): React.JSX.Element {
  const { t } = useTranslation();
  const fileInputId = React.useId();
  const passwordInputId = React.useId();

  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);
  const [includePrivate, setIncludePrivate] = React.useState(true);
  const [includeShared, setIncludeShared] = React.useState(false);

  const [previewing, setPreviewing] = React.useState(false);
  const [committing, setCommitting] = React.useState(false);
  const [plan, setPlan] = React.useState<RestorePlanDto | null>(null);
  const [commitResult, setCommitResult] = React.useState<{
    readonly totalRecords: number;
  } | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const [reauthNeeded, setReauthNeeded] = React.useState(false);
  const [reauthPassword, setReauthPassword] = React.useState("");
  const [reauthing, setReauthing] = React.useState(false);
  const [reauthSuccess, setReauthSuccess] = React.useState(false);

  const resetPlanState = React.useCallback(() => {
    setPlan(null);
    setCommitResult(null);
    setErrorMessage(null);
  }, []);

  const handleFileChange = React.useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.files?.[0] ?? null;
      setSelectedFile(next);
      resetPlanState();
    },
    [resetPlanState],
  );

  const mapHttpError = React.useCallback(
    (status: number, code: string | null): string => {
      if (status === 401) {
        return t("day0.restore.errors.unauthorized");
      }
      if (status === 403 && code === "REAUTHENTICATION_REQUIRED") {
        setReauthNeeded(true);
        setReauthSuccess(false);
        return t("day0.restore.errors.reauthRequired");
      }
      if (status === 403) {
        return t("day0.restore.errors.forbidden");
      }
      if (status === 409) {
        return t("day0.restore.errors.conflict");
      }
      if (status === 413) {
        return t("day0.restore.errors.tooLarge");
      }
      if (status === 415 || status === 422) {
        return t("day0.restore.errors.invalidArchive");
      }
      if (status === 429) {
        return t("day0.restore.errors.rateLimited");
      }
      return t("day0.restore.errors.generic");
    },
    [t],
  );

  const handleReauthenticate = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (reauthing || reauthPassword.length === 0) return;
      setReauthing(true);
      setErrorMessage(null);
      setReauthSuccess(false);
      const submittedPassword = reauthPassword;
      setReauthPassword("");
      try {
        const csrfToken = await fetchCsrfToken();
        const res = await fetch("/api/security/reauthenticate", {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": csrfToken,
          },
          body: JSON.stringify({ password: submittedPassword }),
        });
        if (!res.ok) {
          setErrorMessage(t("day0.restore.errors.reauthFailed"));
          return;
        }
        setReauthNeeded(false);
        setReauthSuccess(true);
      } catch {
        setErrorMessage(t("day0.restore.errors.network"));
      } finally {
        setReauthing(false);
      }
    },
    [reauthing, reauthPassword, t],
  );

  const handlePreview = React.useCallback(async () => {
    if (previewing || committing) return;
    if (!selectedFile) {
      setErrorMessage(t("day0.restore.errors.noFile"));
      return;
    }
    if (!includePrivate && !includeShared) {
      setErrorMessage(t("day0.restore.errors.noScopes"));
      return;
    }

    setPreviewing(true);
    setErrorMessage(null);
    setCommitResult(null);
    setPlan(null);

    try {
      const csrfToken = await fetchCsrfToken();
      const formData = new FormData();
      formData.append("file", selectedFile);
      formData.append("includePrivate", includePrivate ? "true" : "false");
      formData.append("includeShared", includeShared ? "true" : "false");

      const res = await fetch("/api/v1/restore/preview", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "x-csrf-token": csrfToken,
        },
        body: formData,
      });

      const body = (await res.json().catch(() => null)) as
        | RestorePlanDto
        | { code?: unknown }
        | null;

      if (!res.ok) {
        const code =
          body && typeof body === "object" && "code" in body && typeof body.code === "string"
            ? body.code
            : null;
        setErrorMessage(mapHttpError(res.status, code));
        return;
      }

      if (body && typeof body === "object" && "digest" in body) {
        setPlan(body as RestorePlanDto);
        setReauthNeeded(false);
      } else {
        setErrorMessage(t("day0.restore.errors.generic"));
      }
    } catch {
      setErrorMessage(t("day0.restore.errors.network"));
    } finally {
      setPreviewing(false);
    }
  }, [
    committing,
    includePrivate,
    includeShared,
    mapHttpError,
    previewing,
    selectedFile,
    t,
  ]);

  const handleCommit = React.useCallback(async () => {
    if (committing || previewing || !selectedFile || !plan) return;
    if (!includePrivate && !includeShared) {
      setErrorMessage(t("day0.restore.errors.noScopes"));
      return;
    }

    setCommitting(true);
    setErrorMessage(null);
    setCommitResult(null);

    try {
      const csrfToken = await fetchCsrfToken();
      const formData = new FormData();
      formData.append("file", selectedFile);
      formData.append("digest", plan.digest);
      formData.append("includePrivate", includePrivate ? "true" : "false");
      formData.append("includeShared", includeShared ? "true" : "false");

      const res = await fetch("/api/v1/restore/commit", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "x-csrf-token": csrfToken,
        },
        body: formData,
      });

      const body = (await res.json().catch(() => null)) as
        | RestorePlanDto
        | { code?: unknown }
        | null;

      if (!res.ok) {
        const code =
          body && typeof body === "object" && "code" in body && typeof body.code === "string"
            ? body.code
            : null;
        setErrorMessage(mapHttpError(res.status, code));
        return;
      }

      if (body && typeof body === "object" && "counts" in body) {
        const committed = body as RestorePlanDto;
        const totalRecords = Object.values(committed.counts).reduce(
          (sum, count) => sum + count,
          0,
        );
        setPlan(committed);
        setCommitResult({ totalRecords });
      } else {
        setErrorMessage(t("day0.restore.errors.generic"));
      }
    } catch {
      setErrorMessage(t("day0.restore.errors.network"));
    } finally {
      setCommitting(false);
    }
  }, [
    committing,
    includePrivate,
    includeShared,
    mapHttpError,
    plan,
    previewing,
    selectedFile,
    t,
  ]);

  const nonZeroCounts = React.useMemo(() => {
    if (!plan) return [];
    return Object.entries(plan.counts)
      .filter(([, count]) => count > 0)
      .sort(([a], [b]) => a.localeCompare(b));
  }, [plan]);

  return (
    <Card data-testid="restore-archive-card">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
              <Upload className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle>{t("day0.restore.title")}</CardTitle>
                <Badge
                  variant="default"
                  className="inline-flex items-center gap-1.5"
                  data-testid="restore-owner-badge"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("day0.restore.ownerBadge")}</span>
                </Badge>
              </div>
              <CardDescription>{t("day0.restore.description")}</CardDescription>
            </div>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        <div className="space-y-2">
          <label htmlFor={fileInputId} className="block text-sm font-semibold">
            {t("day0.restore.fileLabel")}
          </label>
          <input
            id={fileInputId}
            type="file"
            accept=".zip,application/zip"
            data-testid="restore-file-input"
            onChange={handleFileChange}
            disabled={previewing || committing}
            className="tr-input tr-border block w-full rounded-xl border px-3 py-2 text-sm file:mr-3 file:rounded-lg file:border-0 file:px-3 file:py-1.5 file:text-xs file:font-semibold"
          />
          <p className="tr-muted text-xs leading-relaxed">
            {selectedFile
              ? t("day0.restore.selectedFile", {
                  filename: selectedFile.name,
                  size: formatArchiveBytes(selectedFile.size),
                })
              : t("day0.restore.fileHint")}
          </p>
        </div>

        <fieldset className="tr-surface-2 tr-border space-y-2.5 rounded-xl border p-3.5">
          <legend className="px-1 text-xs font-semibold">
            {t("day0.restore.scopesLegend")}
          </legend>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-5">
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={includePrivate}
                disabled={previewing || committing}
                data-testid="restore-include-private"
                onChange={(e) => {
                  setIncludePrivate(e.target.checked);
                  resetPlanState();
                }}
                className="h-4 w-4 rounded"
              />
              <span>{t("day0.restore.includePrivate")}</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={includeShared}
                disabled={previewing || committing}
                data-testid="restore-include-shared"
                onChange={(e) => {
                  setIncludeShared(e.target.checked);
                  resetPlanState();
                }}
                className="h-4 w-4 rounded"
              />
              <span>{t("day0.restore.includeShared")}</span>
            </label>
          </div>
        </fieldset>

        <div className="tr-surface-2 tr-border flex items-start gap-3 rounded-xl border p-3.5">
          <Lock className="tr-muted mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="tr-muted text-xs leading-relaxed">
            {t("day0.restore.safetyNote")}
          </p>
        </div>

        {reauthNeeded ? (
          <form
            onSubmit={(e) => void handleReauthenticate(e)}
            data-testid="restore-reauth-form"
            className="tr-surface-2 tr-border space-y-3 rounded-xl border p-4"
          >
            <div className="flex items-start gap-2.5">
              <KeyRound className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold">
                  {t("day0.restore.reauthTitle")}
                </p>
                <p className="tr-muted text-xs">
                  {t("day0.restore.reauthDescription")}
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-1">
                <label
                  htmlFor={passwordInputId}
                  className="block text-xs font-medium"
                >
                  {t("day0.restore.passwordLabel")}
                </label>
                <input
                  id={passwordInputId}
                  type="password"
                  autoComplete="current-password"
                  value={reauthPassword}
                  onChange={(e) => setReauthPassword(e.target.value)}
                  disabled={reauthing}
                  data-testid="restore-reauth-password"
                  className="tr-input tr-border w-full rounded-xl border px-3 py-2 text-sm"
                />
              </div>
              <Button
                type="submit"
                variant="secondary"
                size="md"
                disabled={reauthing || reauthPassword.length === 0}
                data-testid="restore-reauth-submit"
              >
                {reauthing
                  ? t("day0.restore.reauthing")
                  : t("day0.restore.reauthButton")}
              </Button>
            </div>
          </form>
        ) : null}

        {reauthSuccess ? (
          <div
            role="status"
            aria-live="polite"
            className="tr-success-soft flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-sm"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t("day0.restore.reauthSuccess")}</span>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            data-testid="restore-error"
            className="tr-danger-soft flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-sm"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {commitResult ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="restore-success"
            className="tr-success-soft flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-sm"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {t("day0.restore.commitSuccess", {
                count: commitResult.totalRecords,
              })}
            </span>
          </div>
        ) : null}

        {plan ? (
          <div
            data-testid="restore-plan-summary"
            className="tr-surface-2 tr-border space-y-4 rounded-xl border p-4"
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <FileArchive className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("day0.restore.planHeading")}</span>
            </div>

            <div className="space-y-1">
              <p className="tr-muted text-xs font-medium">
                {t("day0.restore.digestLabel")}
              </p>
              <code
                data-testid="restore-plan-digest"
                className="block break-all font-mono text-xs"
              >
                {plan.digest}
              </code>
            </div>

            {nonZeroCounts.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="tr-border border-b">
                      <th className="py-1.5 pr-3 font-semibold">
                        {t("day0.restore.countsSectionCol")}
                      </th>
                      <th className="py-1.5 text-right font-semibold">
                        {t("day0.restore.countsRowsCol")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {nonZeroCounts.map(([section, count]) => (
                      <tr key={section} className="tr-border border-b last:border-b-0">
                        <td className="py-1.5 pr-3 font-mono">{section}</td>
                        <td className="py-1.5 text-right font-mono font-semibold">
                          {count}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="tr-muted text-xs">{t("day0.restore.countsEmpty")}</p>
            )}

            <div className="space-y-1.5">
              <p className="text-xs font-semibold">
                {t("day0.restore.modulesHeading")}
              </p>
              {plan.modules.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {plan.modules.map((mod) => (
                    <Badge key={mod} variant="accent">
                      {mod}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="tr-muted text-xs">{t("day0.restore.modulesNone")}</p>
              )}
            </div>

            {plan.missing.length > 0 ? (
              <div className="space-y-1.5" data-testid="restore-plan-missing">
                <p className="text-xs font-semibold">
                  {t("day0.restore.missingHeading")}
                </p>
                <ul className="tr-muted space-y-1 font-mono text-xs">
                  {plan.missing.map((item) => (
                    <li key={item} className="break-all">
                      • {item}
                    </li>
                  ))}
                </ul>
                {plan.missing.some((item) =>
                  item.startsWith("non_redistributable:"),
                ) ? (
                  <p className="tr-muted text-xs leading-relaxed">
                    {t("day0.restore.recoveryHint")}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button
            type="button"
            variant="secondary"
            size="md"
            data-testid="restore-preview-btn"
            disabled={!selectedFile || previewing || committing}
            onClick={() => void handlePreview()}
          >
            {previewing ? (
              <RefreshCw
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <FileArchive className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {previewing
                ? t("day0.restore.previewing")
                : t("day0.restore.previewButton")}
            </span>
          </Button>

          <Button
            type="button"
            variant="primary"
            size="md"
            data-testid="restore-commit-btn"
            disabled={!selectedFile || !plan || previewing || committing}
            onClick={() => void handleCommit()}
          >
            {committing ? (
              <RefreshCw
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Upload className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {committing
                ? t("day0.restore.committing")
                : t("day0.restore.commitButton")}
            </span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
