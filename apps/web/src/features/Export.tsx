import type { View } from "@tresorium/core";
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
  Braces,
  CheckCircle2,
  Download,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  Fingerprint,
  Layers,
  Lock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { ensureNamespacesLoaded } from "../i18n.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

const Restore = React.lazy(() =>
  Promise.all([
    import("./Restore.js"),
    ensureNamespacesLoaded(["day0"]),
  ]).then(([mod]) => ({ default: mod.Restore })),
);

interface OpenApiSummary {
  readonly openapi: string;
  readonly apiVersion: string;
  readonly pathCount: number;
  readonly operationCount: number;
  readonly schemaCount: number;
}

const HTTP_METHOD_KEYS = new Set(["get", "post", "put", "patch", "delete"]);
const SAFE_DOWNLOAD_FILENAME_RE = /^[a-zA-Z0-9._-]{1,160}$/;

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

function summarizeOpenApiDocument(doc: unknown): OpenApiSummary | null {
  if (!doc || typeof doc !== "object") return null;
  const record = doc as Record<string, unknown>;
  const openapi = typeof record.openapi === "string" ? record.openapi : "";
  const info =
    record.info && typeof record.info === "object"
      ? (record.info as Record<string, unknown>)
      : null;
  const apiVersion =
    info && typeof info.version === "string" ? info.version : "1.0.0";
  const paths =
    record.paths && typeof record.paths === "object"
      ? (record.paths as Record<string, unknown>)
      : {};
  const pathKeys = Object.keys(paths);
  let operationCount = 0;
  for (const key of pathKeys) {
    const item = paths[key];
    if (!item || typeof item !== "object") continue;
    for (const methodKey of Object.keys(item as Record<string, unknown>)) {
      if (HTTP_METHOD_KEYS.has(methodKey.toLowerCase())) {
        operationCount += 1;
      }
    }
  }
  const components =
    record.components && typeof record.components === "object"
      ? (record.components as Record<string, unknown>)
      : null;
  const schemas =
    components?.schemas && typeof components.schemas === "object"
      ? (components.schemas as Record<string, unknown>)
      : {};

  if (!openapi) return null;
  return {
    openapi,
    apiVersion,
    pathCount: pathKeys.length,
    operationCount,
    schemaCount: Object.keys(schemas).length,
  };
}

export interface ExportProps {
  readonly activeView?: View;
}

export function Export({ activeView = "all" }: ExportProps = {}) {
  const { t } = useTranslation();

  const [downloading, setDownloading] = React.useState(false);
  const [downloadSuccess, setDownloadSuccess] = React.useState<{
    readonly filename: string;
    readonly bytes: number;
  } | null>(null);
  const [downloadError, setDownloadError] = React.useState<string | null>(null);

  const [openApiState, setOpenApiState] = React.useState<
    "loading" | "ready" | "error"
  >("loading");
  const [openApiSummary, setOpenApiSummary] =
    React.useState<OpenApiSummary | null>(null);
  const [downloadingSpec, setDownloadingSpec] = React.useState(false);
  const [specError, setSpecError] = React.useState<string | null>(null);
  const [exportSubTab, setExportSubTab] = React.useState<"export" | "restore">(
    "export",
  );
  const archiveCardRef = React.useRef<HTMLDivElement | null>(null);
  const restoreSectionRef = React.useRef<HTMLDivElement | null>(null);

  const exportSignals = React.useMemo<readonly TresoSignalId[]>(
    () => (activeView !== "all" ? ["export_scope_warning"] : []),
    [activeView],
  );

  useTresoScreen({
    screenId: "export",
    subTab: exportSubTab,
    realSignals: exportSignals,
    dataState: "ready",
  });

  useTresoFocusTarget("export.archive", () => {
    setExportSubTab("export");
    focusDomElementSafely(archiveCardRef.current);
  });

  useTresoFocusTarget("export.restore", () => {
    setExportSubTab("restore");
    const restoreFileInput = restoreSectionRef.current?.querySelector(
      '[data-testid="restore-file-input"]',
    );
    focusDomElementSafely(
      (restoreFileInput as HTMLElement | null) ?? restoreSectionRef.current,
    );
  });

  const loadOpenApiSummary = React.useCallback(async (signal?: AbortSignal) => {
    setOpenApiState("loading");
    setSpecError(null);
    try {
      const res = await fetch("/api/v1/openapi.json", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        signal,
      });
      if (!res.ok) {
        setOpenApiState("error");
        return;
      }
      const parsed: unknown = await res.json();
      const summary = summarizeOpenApiDocument(parsed);
      if (!summary) {
        setOpenApiState("error");
        return;
      }
      setOpenApiSummary(summary);
      setOpenApiState("ready");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      setOpenApiState("error");
    }
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    void loadOpenApiSummary(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadOpenApiSummary]);

  const handleDownloadArchive = React.useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    setDownloadSuccess(null);

    try {
      const res = await fetch("/api/v1/export", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });

      if (!res.ok) {
        if (res.status === 401) {
          setDownloadError(t("export.errors.unauthorized"));
        } else if (res.status === 403) {
          setDownloadError(t("export.errors.forbidden"));
        } else if (res.status === 429) {
          setDownloadError(t("export.errors.rateLimited"));
        } else {
          setDownloadError(t("export.errors.generic"));
        }
        return;
      }

      const blob = await res.blob();
      const filename = parseSafeDownloadFilename(
        res.headers.get("content-disposition"),
        "tresorium-export.zip",
      );
      triggerBlobDownload(blob, filename);
      setDownloadSuccess({
        filename,
        bytes: blob.size,
      });
    } catch {
      setDownloadError(t("export.errors.network"));
    } finally {
      setDownloading(false);
    }
  }, [downloading, t]);

  const handleDownloadOpenApi = React.useCallback(async () => {
    if (downloadingSpec) return;
    setDownloadingSpec(true);
    setSpecError(null);
    try {
      const res = await fetch("/api/v1/openapi.json", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) {
        setSpecError(t("export.openapi.downloadError"));
        return;
      }
      const text = await res.text();
      const blob = new Blob([text], {
        type: "application/json; charset=utf-8",
      });
      triggerBlobDownload(blob, "tresorium-openapi-3.0.3.json");
    } catch {
      setSpecError(t("export.openapi.downloadError"));
    } finally {
      setDownloadingSpec(false);
    }
  }, [downloadingSpec, t]);

  return (
    <div className="mx-auto max-w-5xl space-y-6" data-testid="export-page">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight">
              {t("export.title")}
            </h1>
            <Badge
              variant="accent"
              className="inline-flex items-center gap-1.5"
              data-testid="export-always-available-badge"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("export.alwaysAvailableBadge")}</span>
            </Badge>
            <Badge
              variant="default"
              className="inline-flex items-center gap-1.5"
              data-testid="export-default-all-badge"
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("export.archive.defaultAllBadge")}</span>
            </Badge>
          </div>
          <p className="tr-muted max-w-2xl text-sm">{t("export.subtitle")}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ContextHelpButton
            target={{ guideId: "backup-restore" }}
            testId="export-backup-restore-help-btn"
          />
        </div>
      </header>

      <div
        ref={archiveCardRef}
        className="grid grid-cols-1 gap-6 lg:grid-cols-12"
      >
        <Card className="lg:col-span-7" data-testid="export-archive-card">
          <CardHeader>
            <div className="flex items-start gap-3">
              <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <FileArchive className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <CardTitle>{t("export.archive.title")}</CardTitle>
                <CardDescription>
                  {t("export.archive.description")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="tr-surface-2 tr-border rounded-xl border p-3.5">
                <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold">
                  <FileSpreadsheet
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t("export.archive.features.csvTitle")}</span>
                </div>
                <p className="tr-muted text-xs leading-relaxed">
                  {t("export.archive.features.csvBody")}
                </p>
              </div>

              <div className="tr-surface-2 tr-border rounded-xl border p-3.5">
                <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold">
                  <Braces className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("export.archive.features.jsonTitle")}</span>
                </div>
                <p className="tr-muted text-xs leading-relaxed">
                  {t("export.archive.features.jsonBody")}
                </p>
              </div>

              <div className="tr-surface-2 tr-border rounded-xl border p-3.5">
                <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold">
                  <Fingerprint
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t("export.archive.features.manifestTitle")}</span>
                </div>
                <p className="tr-muted text-xs leading-relaxed">
                  {t("export.archive.features.manifestBody")}
                </p>
              </div>

              <div className="tr-surface-2 tr-border rounded-xl border p-3.5">
                <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold">
                  <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("export.archive.features.modulesTitle")}</span>
                </div>
                <p className="tr-muted text-xs leading-relaxed">
                  {t("export.archive.features.modulesBody")}
                </p>
              </div>
            </div>

            <div className="tr-surface-2 tr-border flex items-start gap-3 rounded-xl border p-3.5">
              <Lock className="tr-muted mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="space-y-1 text-xs leading-relaxed">
                <p className="font-semibold">
                  {t("export.archive.privacyTitle")}
                </p>
                <p className="tr-muted">{t("export.archive.privacyBody")}</p>
                <p className="tr-muted" data-testid="export-default-all-note">
                  {t("export.archive.defaultAllNote")}
                </p>
                {activeView !== "all" ? (
                  <p
                    className="font-medium text-[var(--tr-accent-soft-fg)]"
                    data-testid="export-active-tab-notice"
                  >
                    {t("export.archive.activeTabNotice", {
                      view: t(`viewSwitcher.${activeView}`),
                    })}
                  </p>
                ) : null}
                <p
                  role="note"
                  data-testid="export-decrypted-docs-notice"
                  className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-2.5 py-2 font-medium text-[var(--tr-warn-fg)]"
                >
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t("export.archive.documentsM2Note")}</span>
                </p>
              </div>
            </div>

            {downloadError ? (
              <div
                role="alert"
                data-testid="export-error"
                className="tr-danger-soft flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-sm"
              >
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{downloadError}</span>
              </div>
            ) : null}

            {downloadSuccess ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="export-success"
                className="tr-success-soft flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-sm"
              >
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {t("export.archive.downloadSuccess", {
                    filename: downloadSuccess.filename,
                    size: formatArchiveBytes(downloadSuccess.bytes),
                  })}
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button
                type="button"
                variant="primary"
                size="md"
                data-testid="export-download-btn"
                disabled={downloading}
                onClick={() => void handleDownloadArchive()}
              >
                {downloading ? (
                  <RefreshCw
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Download className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {downloading
                    ? t("export.archive.downloading")
                    : t("export.archive.downloadButton")}
                </span>
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-5" data-testid="export-openapi-card">
          <CardHeader>
            <div className="flex items-start gap-3">
              <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                <FileCode2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle>{t("export.openapi.title")}</CardTitle>
                  <Badge variant="default">
                    {openApiSummary
                      ? `OpenAPI ${openApiSummary.openapi}`
                      : "OpenAPI 3.0.3"}
                  </Badge>
                </div>
                <CardDescription>
                  {t("export.openapi.description")}
                </CardDescription>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {openApiState === "loading" ? (
              <p className="tr-muted text-xs" role="status">
                {t("export.openapi.loading")}
              </p>
            ) : openApiState === "ready" && openApiSummary ? (
              <dl
                className="grid grid-cols-3 gap-2.5 text-center"
                data-testid="export-openapi-stats"
              >
                <div className="tr-surface-2 tr-border rounded-xl border px-2.5 py-2.5">
                  <dt className="tr-muted text-[11px] font-medium">
                    {t("export.openapi.specVersion")}
                  </dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold">
                    {openApiSummary.openapi}
                  </dd>
                </div>
                <div className="tr-surface-2 tr-border rounded-xl border px-2.5 py-2.5">
                  <dt className="tr-muted text-[11px] font-medium">
                    {t("export.openapi.endpointsLabel")}
                  </dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold">
                    {openApiSummary.operationCount}
                  </dd>
                </div>
                <div className="tr-surface-2 tr-border rounded-xl border px-2.5 py-2.5">
                  <dt className="tr-muted text-[11px] font-medium">
                    {t("export.openapi.schemasLabel")}
                  </dt>
                  <dd className="mt-0.5 font-mono text-sm font-semibold">
                    {openApiSummary.schemaCount}
                  </dd>
                </div>
              </dl>
            ) : (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="tr-muted">{t("export.openapi.loadError")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadOpenApiSummary()}
                >
                  {t("common.retry")}
                </Button>
              </div>
            )}

            <ul className="tr-muted space-y-2 text-xs leading-relaxed">
              <li>• {t("export.openapi.highlights.moneyStrings")}</li>
              <li>• {t("export.openapi.highlights.pagination")}</li>
              <li>• {t("export.openapi.highlights.authAndIdempotency")}</li>
              <li>• {t("export.openapi.highlights.errors")}</li>
            </ul>

            {specError ? (
              <div
                role="alert"
                className="tr-danger-soft flex items-start gap-2 rounded-xl px-3 py-2.5 text-xs"
              >
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{specError}</span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="export-openapi-download-btn"
                disabled={downloadingSpec}
                onClick={() => void handleDownloadOpenApi()}
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>
                  {downloadingSpec
                    ? t("export.openapi.downloading")
                    : t("export.openapi.downloadButton")}
                </span>
              </Button>

              <a
                href="/api/v1/openapi.json"
                target="_blank"
                rel="noopener noreferrer"
                data-testid="export-openapi-view-link"
                className="tr-border tr-surface-2 inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-opacity hover:opacity-85"
              >
                <span>{t("export.openapi.openJsonLink")}</span>
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
          </CardContent>
        </Card>
      </div>

      <div
        ref={restoreSectionRef}
        onFocusCapture={() => setExportSubTab("restore")}
      >
        <React.Suspense
          fallback={
            <Card data-testid="restore-lazy-loading">
              <CardContent className="py-6">
                <p className="tr-muted text-xs" role="status">
                  {t("common.loading")}
                </p>
              </CardContent>
            </Card>
          }
        >
          <Restore />
        </React.Suspense>
      </div>
    </div>
  );
}
