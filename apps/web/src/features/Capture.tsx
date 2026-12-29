import {
  assertNoCardSecretsInText,
  minor,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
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
  Camera,
  CheckCircle2,
  Eraser,
  FileText,
  Info,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Upload,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { subscribeSessionClear } from "../session.js";
import { ContextHelpButton } from "../treso/components/ContextHelpButton.js";
import { focusDomElementSafely } from "../treso/context/focusRegistry.js";
import type { TresoSignalId } from "../treso/context/signalRegistry.js";
import { useTresoFocusTarget } from "../treso/context/useTresoFocusTarget.js";
import { useTresoScreen } from "../treso/context/useTresoScreen.js";

export type CaptureDocType = "receipt" | "invoice" | "bill";

export interface SanitizedDocumentSummary {
  readonly id?: string;
  readonly mime: "image/webp" | "application/pdf";
  readonly width: number | null;
  readonly height: number | null;
  readonly sizeBytes: number;
  readonly sha256Hex: string;
  readonly docType: CaptureDocType;
  readonly exifStripped: boolean;
  readonly b2bFieldsPresent: boolean;
}

export interface CaptureProps {
  readonly locale: UiLocaleId;
  readonly baseCurrency: string;
  readonly view?: View;
  readonly receiptsModuleEnabled: boolean;
  readonly householdModuleEnabled: boolean;
  readonly onOpenSetup: () => void;
  readonly onOpenDocument?: (documentId: string) => void;
}

interface RedactionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB
const ACCEPTED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const ACCEPTED_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".jpe", ".png", ".webp"]);
const ACCEPTED_ALL_EXTS = new Set([
  ".jpg",
  ".jpeg",
  ".jpe",
  ".png",
  ".webp",
  ".pdf",
]);

const INPUT_CLASS = "tr-input";

async function fetchCsrfToken(signal?: AbortSignal): Promise<string> {
  const res = await fetch("/api/security/csrf", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error("CSRF_FETCH_FAILED");
  const data = (await res.json()) as { csrfToken?: string };
  if (!data.csrfToken) throw new Error("CSRF_MISSING");
  return data.csrfToken;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function getLowerExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return "";
  return filename.slice(dot).toLowerCase();
}

function replaceExtension(filename: string, nextExt: string): string {
  const clean = filename.trim() || "capture";
  const dot = clean.lastIndexOf(".");
  const base = dot > 0 ? clean.slice(0, dot) : clean;
  return `${base}${nextExt}`;
}

function normalizeDecimalInput(raw: string): string {
  return raw.trim().replace(/\s+/g, "").replace(",", ".");
}

function parseVatRateToBps(raw: string): string | null {
  const normalized = normalizeDecimalInput(raw);
  if (!normalized) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
    return null;
  }
  const [intPart = "0", fracPart = ""] = normalized.split(".");
  const paddedFrac = `${fracPart}00`.slice(0, 2);
  const bps = Number.parseInt(intPart, 10) * 100 + Number.parseInt(paddedFrac, 10);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) {
    return null;
  }
  return String(bps);
}

function classifySelectedFile(file: File): "image" | "pdf" | "unsupported" {
  const mime = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = getLowerExtension(file.name);

  if (mime === "image/svg+xml" || ext === ".svg") {
    return "unsupported";
  }
  if (mime === "application/pdf" || (!mime && ext === ".pdf")) {
    return ext === "" || ext === ".pdf" ? "pdf" : "unsupported";
  }
  if (ACCEPTED_IMAGE_MIMES.has(mime)) {
    return ext === "" || ACCEPTED_IMAGE_EXTS.has(ext) ? "image" : "unsupported";
  }
  if (!mime && ACCEPTED_ALL_EXTS.has(ext)) {
    return ext === ".pdf" ? "pdf" : "image";
  }
  return "unsupported";
}

function canvasToBlobAsync(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("IMAGE_LOAD_FAILED"));
    };
    reader.onerror = () => reject(new Error("IMAGE_LOAD_FAILED"));
    reader.readAsDataURL(file);
  });
}

export function Capture({
  baseCurrency,
  view = "all",
  receiptsModuleEnabled,
  householdModuleEnabled,
  onOpenSetup,
  onOpenDocument,
}: CaptureProps): React.JSX.Element {
  const { t } = useTranslation();

  const [selectedFile, setSelectedFile] = React.useState<File | null>(null);
  const [selectedKind, setSelectedKind] = React.useState<"image" | "pdf" | null>(
    null,
  );
  const [imageDimensions, setImageDimensions] = React.useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [redactions, setRedactions] = React.useState<readonly RedactionRect[]>(
    [],
  );
  const [draftRect, setDraftRect] = React.useState<RedactionRect | null>(null);
  const [docType, setDocType] = React.useState<CaptureDocType>("receipt");
  const [visibility, setVisibility] = React.useState<Visibility>(
    view === "ours" ? "shared" : "private",
  );
  const [notes, setNotes] = React.useState("");
  const [counterpartyTaxId, setCounterpartyTaxId] = React.useState("");
  const [netAmount, setNetAmount] = React.useState("");
  const [vatAmount, setVatAmount] = React.useState("");
  const [vatRatePercent, setVatRatePercent] = React.useState("");

  const [uploading, setUploading] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const captureSignals = React.useMemo<readonly TresoSignalId[]>(() => {
    if (!receiptsModuleEnabled) return [];
    const sigs: TresoSignalId[] = [];
    if (selectedKind === "pdf") {
      sigs.push("capture_pdf_selected");
    }
    return sigs;
  }, [receiptsModuleEnabled, selectedKind]);

  useTresoScreen({
    screenId: "capture",
    subTab: selectedKind ?? docType,
    realSignals: captureSignals,
    entityHint: "receipt",
    dataState: receiptsModuleEnabled ? "ready" : "disabled",
  });

  useTresoFocusTarget("capture.redaction", () => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="capture-redaction-canvas"], [data-testid="capture-privacy-notice"], [data-testid="capture-screen"]',
    );
    focusDomElementSafely(el);
  });
  const [resultSummary, setResultSummary] =
    React.useState<SanitizedDocumentSummary | null>(null);

  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const bitmapRef = React.useRef<ImageBitmap | HTMLImageElement | null>(null);
  const objectUrlRef = React.useRef<string | null>(null);
  const dragOriginRef = React.useRef<{ x: number; y: number } | null>(null);
  const cameraInputRef = React.useRef<HTMLInputElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const loadSeqRef = React.useRef(0);

  const isB2bDocType = docType === "invoice" || docType === "bill";

  const clearCanvasSurface = React.useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    canvas.width = 0;
    canvas.height = 0;
  }, []);

  /**
   * Immediately scrubs all ephemeral in-memory plaintext file references,
   * GPU bitmaps, object URLs, and canvas pixel buffers so zero preview or raw
   * file persists in PWA memory after discard, upload, close, logout, or offline.
   */
  const wipeEphemeralMedia = React.useCallback(() => {
    loadSeqRef.current += 1;
    const current = bitmapRef.current;
    if (current && typeof ImageBitmap !== "undefined" && current instanceof ImageBitmap) {
      try {
        current.close();
      } catch {
        // Already closed
      }
    }
    bitmapRef.current = null;
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    dragOriginRef.current = null;
    clearCanvasSurface();
    if (cameraInputRef.current) cameraInputRef.current.value = "";
    if (fileInputRef.current) fileInputRef.current.value = "";
    setSelectedFile(null);
    setSelectedKind(null);
    setImageDimensions(null);
    setRedactions([]);
    setDraftRect(null);
  }, [clearCanvasSurface]);

  React.useEffect(() => {
    const handleUnload = () => {
      wipeEphemeralMedia();
    };
    window.addEventListener("pagehide", handleUnload);
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("offline", handleUnload);
    const unsubscribeSession = subscribeSessionClear(() => {
      wipeEphemeralMedia();
      setResultSummary(null);
    });
    return () => {
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("offline", handleUnload);
      unsubscribeSession();
      wipeEphemeralMedia();
    };
  }, [wipeEphemeralMedia]);

  const redrawCanvas = React.useCallback(
    (
      rects: readonly RedactionRect[],
      previewRect: RedactionRect | null,
    ): void => {
      const canvas = canvasRef.current;
      const source = bitmapRef.current;
      if (!canvas || !source) return;
      const width =
        "naturalWidth" in source ? source.naturalWidth : source.width;
      const height =
        "naturalHeight" in source ? source.naturalHeight : source.height;
      if (width <= 0 || height <= 0) return;

      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);

      // Draw committed irreversible solid-black redaction bars
      ctx.fillStyle = "#000000";
      for (const rect of rects) {
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      }

      // Draw active drag preview
      if (previewRect && previewRect.width > 0 && previewRect.height > 0) {
        ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
        ctx.fillRect(
          previewRect.x,
          previewRect.y,
          previewRect.width,
          previewRect.height,
        );
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = Math.max(2, Math.round(Math.max(width, height) / 300));
        ctx.strokeRect(
          previewRect.x,
          previewRect.y,
          previewRect.width,
          previewRect.height,
        );
      }
    },
    [],
  );

  React.useEffect(() => {
    if (selectedKind === "image" && imageDimensions) {
      redrawCanvas(redactions, draftRect);
    }
  }, [selectedKind, imageDimensions, redactions, draftRect, redrawCanvas]);

  const mapServerError = React.useCallback(
    (httpStatus: number, code?: string): string => {
      switch (code) {
        case "DOCUMENT_TOO_LARGE":
        case "PAYLOAD_TOO_LARGE":
          return t("capture.errors.tooLarge");
        case "DOCUMENT_EMPTY":
          return t("capture.errors.empty");
        case "UNSUPPORTED_MEDIA_TYPE":
          return t("capture.errors.unsupportedType");
        case "SPOOFED_FILE_TYPE":
          return t("capture.errors.spoofedType");
        case "ANIMATED_IMAGE_NOT_ALLOWED":
          return t("capture.errors.animatedNotAllowed");
        case "IMAGE_PIXEL_LIMIT_EXCEEDED":
          return t("capture.errors.pixelLimitExceeded");
        case "IMAGE_DECODE_TIMEOUT":
          return t("capture.errors.decodeTimeout");
        case "IMAGE_DECODE_FAILED":
          return t("capture.errors.decodeFailed");
        case "INVALID_PDF":
          return t("capture.errors.invalidPdf");
        case "CARD_SECRET_FORBIDDEN":
          return t("capture.errors.cardSecretForbidden");
        case "MODULE_DISABLED":
          return t("capture.errors.moduleDisabled");
        default:
          if (httpStatus === 403) return t("capture.errors.forbidden");
          return t("capture.errors.generic");
      }
    },
    [t],
  );

  const handleFileChosen = React.useCallback(
    async (file: File | null) => {
      setErrorMessage(null);
      setResultSummary(null);
      wipeEphemeralMedia();

      if (!file) return;

      if (file.size === 0) {
        setErrorMessage(t("capture.errors.empty"));
        return;
      }
      if (file.size > MAX_FILE_BYTES) {
        setErrorMessage(t("capture.errors.tooLarge"));
        return;
      }

      try {
        assertNoCardSecretsInText(file.name, "originalFilename");
      } catch (err) {
        if (err instanceof ValidationError) {
          setErrorMessage(t("capture.errors.cardSecretForbidden"));
          return;
        }
        throw err;
      }

      const kind = classifySelectedFile(file);
      if (kind === "unsupported") {
        setErrorMessage(t("capture.errors.unsupportedType"));
        return;
      }

      if (kind === "pdf") {
        setSelectedFile(file);
        setSelectedKind("pdf");
        return;
      }

      const seq = ++loadSeqRef.current;
      try {
        let loadedSource: ImageBitmap | HTMLImageElement;
        let width: number;
        let height: number;

        if (typeof createImageBitmap === "function") {
          const bmp = await createImageBitmap(file);
          if (seq !== loadSeqRef.current) {
            bmp.close();
            return;
          }
          loadedSource = bmp;
          width = bmp.width;
          height = bmp.height;
        } else {
          // CSP-safe data: URL fallback (never requires blob: in img-src)
          const dataUrl = await readFileAsDataUrl(file);
          if (seq !== loadSeqRef.current) return;
          const img = new Image();
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error("IMAGE_LOAD_FAILED"));
            img.src = dataUrl;
          });
          if (seq !== loadSeqRef.current) return;
          loadedSource = img;
          width = img.naturalWidth;
          height = img.naturalHeight;
        }

        if (width <= 0 || height <= 0) {
          if (typeof ImageBitmap !== "undefined" && loadedSource instanceof ImageBitmap) {
            loadedSource.close();
          }
          setErrorMessage(t("capture.errors.decodeFailed"));
          return;
        }

        if (width * height > 30_000_000) {
          if (typeof ImageBitmap !== "undefined" && loadedSource instanceof ImageBitmap) {
            loadedSource.close();
          }
          setErrorMessage(t("capture.errors.pixelLimitExceeded"));
          return;
        }

        bitmapRef.current = loadedSource;
        setSelectedFile(file);
        setSelectedKind("image");
        setImageDimensions({ width, height });
        setRedactions([]);
        setDraftRect(null);
      } catch {
        if (seq === loadSeqRef.current) {
          setErrorMessage(t("capture.errors.decodeFailed"));
        }
      }
    },
    [t, wipeEphemeralMedia],
  );

  const getCanvasPoint = (
    e: React.PointerEvent<HTMLCanvasElement>,
  ): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(
      0,
      Math.min(canvas.width, ((e.clientX - rect.left) * canvas.width) / rect.width),
    );
    const y = Math.max(
      0,
      Math.min(
        canvas.height,
        ((e.clientY - rect.top) * canvas.height) / rect.height,
      ),
    );
    return { x, y };
  };

  const handleCanvasPointerDown = (
    e: React.PointerEvent<HTMLCanvasElement>,
  ) => {
    const pt = getCanvasPoint(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = pt;
    setDraftRect({ x: pt.x, y: pt.y, width: 0, height: 0 });
  };

  const handleCanvasPointerMove = (
    e: React.PointerEvent<HTMLCanvasElement>,
  ) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    const pt = getCanvasPoint(e);
    if (!pt) return;
    setDraftRect({
      x: Math.min(origin.x, pt.x),
      y: Math.min(origin.y, pt.y),
      width: Math.abs(pt.x - origin.x),
      height: Math.abs(pt.y - origin.y),
    });
  };

  const finalizeDraftRect = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    dragOriginRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const pt = getCanvasPoint(e);
    const finalized: RedactionRect | null = pt
      ? {
          x: Math.min(origin.x, pt.x),
          y: Math.min(origin.y, pt.y),
          width: Math.abs(pt.x - origin.x),
          height: Math.abs(pt.y - origin.y),
        }
      : draftRect;
    setDraftRect(null);
    if (finalized && finalized.width >= 4 && finalized.height >= 4) {
      setRedactions((prev) => [...prev, finalized]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setResultSummary(null);

    if (!selectedFile || !selectedKind) {
      setErrorMessage(t("capture.errors.noFile"));
      return;
    }

    const trimmedNotes = notes.trim();
    const trimmedTaxId = counterpartyTaxId.trim();
    try {
      assertNoCardSecretsInText(selectedFile.name, "originalFilename");
      if (trimmedNotes) assertNoCardSecretsInText(trimmedNotes, "notes");
      if (isB2bDocType && trimmedTaxId) {
        assertNoCardSecretsInText(trimmedTaxId, "counterpartyTaxId");
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorMessage(t("capture.errors.cardSecretForbidden"));
        return;
      }
      throw err;
    }

    let netMinorStr: string | null = null;
    let vatMinorStr: string | null = null;
    let vatRateBpsStr: string | null = null;

    if (isB2bDocType) {
      if (netAmount.trim()) {
        try {
          netMinorStr = minor(
            normalizeDecimalInput(netAmount),
            baseCurrency,
          ).toString();
        } catch {
          setErrorMessage(t("capture.errors.invalidB2bAmount"));
          return;
        }
      }
      if (vatAmount.trim()) {
        try {
          vatMinorStr = minor(
            normalizeDecimalInput(vatAmount),
            baseCurrency,
          ).toString();
        } catch {
          setErrorMessage(t("capture.errors.invalidB2bAmount"));
          return;
        }
      }
      if (vatRatePercent.trim()) {
        vatRateBpsStr = parseVatRateToBps(vatRatePercent);
        if (vatRateBpsStr === null) {
          setErrorMessage(t("capture.errors.invalidVatRate"));
          return;
        }
      }
    }

    setUploading(true);
    try {
      let uploadBlob: Blob = selectedFile;
      let uploadFilename = selectedFile.name;

      // Bake manual black-box redactions irreversibly into pixels before upload
      if (selectedKind === "image" && redactions.length > 0 && canvasRef.current) {
        redrawCanvas(redactions, null);
        const webpBlob = await canvasToBlobAsync(
          canvasRef.current,
          "image/webp",
          0.9,
        );
        if (webpBlob && webpBlob.type === "image/webp") {
          uploadBlob = webpBlob;
          uploadFilename = replaceExtension(selectedFile.name, ".webp");
        } else {
          const pngBlob = await canvasToBlobAsync(canvasRef.current, "image/png");
          if (!pngBlob) {
            setErrorMessage(t("capture.errors.decodeFailed"));
            return;
          }
          uploadBlob = pngBlob;
          uploadFilename = replaceExtension(selectedFile.name, ".png");
        }
      }

      if (uploadBlob.size > MAX_FILE_BYTES) {
        setErrorMessage(t("capture.errors.tooLarge"));
        return;
      }

      const csrfToken = await fetchCsrfToken();
      const formData = new FormData();
      formData.append("docType", docType);
      formData.append("visibility", visibility);
      if (trimmedNotes) formData.append("notes", trimmedNotes);
      if (isB2bDocType) {
        if (trimmedTaxId) formData.append("counterpartyTaxId", trimmedTaxId);
        if (netMinorStr !== null) formData.append("netMinor", netMinorStr);
        if (vatMinorStr !== null) formData.append("vatMinor", vatMinorStr);
        if (vatRateBpsStr !== null) formData.append("vatRateBps", vatRateBpsStr);
      }
      formData.append("file", uploadBlob, uploadFilename);

      const res = await fetch("/api/v1/documents", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "X-CSRF-Token": csrfToken,
        },
        body: formData,
      });

      const bodyJson = (await res.json().catch(() => null)) as
        | {
            document?: {
              id: string;
              mimeType: "image/webp" | "application/pdf";
              width: number | null;
              height: number | null;
              plainSizeBytes: number;
              sha256Hex: string;
              docType: CaptureDocType;
              counterpartyTaxId: string | null;
              netMinor: string | null;
              vatMinor: string | null;
              vatRateBps: number | null;
            };
            code?: string;
          }
        | null;

      if (!res.ok || !bodyJson?.document) {
        setErrorMessage(mapServerError(res.status, bodyJson?.code));
        return;
      }

      const stored = bodyJson.document;
      // Immediately clear in-memory plaintext file & canvas upon completion
      wipeEphemeralMedia();
      setNotes("");
      setCounterpartyTaxId("");
      setNetAmount("");
      setVatAmount("");
      setVatRatePercent("");
      setResultSummary({
        id: stored.id,
        mime: stored.mimeType,
        width: stored.width,
        height: stored.height,
        sizeBytes: stored.plainSizeBytes,
        sha256Hex: stored.sha256Hex,
        docType: stored.docType,
        exifStripped: stored.mimeType === "image/webp",
        b2bFieldsPresent: Boolean(
          stored.counterpartyTaxId !== null ||
            stored.netMinor !== null ||
            stored.vatMinor !== null ||
            stored.vatRateBps !== null,
        ),
      });
    } catch {
      setErrorMessage(t("capture.errors.generic"));
    } finally {
      setUploading(false);
    }
  };

  if (!receiptsModuleEnabled) {
    return (
      <StatePanel
        state="empty"
        testId="capture-module-disabled"
        title={t("capture.disabledTitle")}
        description={t("capture.disabledDescription")}
        action={
          <Button variant="primary" size="sm" onClick={onOpenSetup}>
            {t("capture.enableModuleAction")}
          </Button>
        }
      />
    );
  }

  return (
    <section
      className="space-y-6"
      aria-labelledby="capture-heading"
      data-testid="capture-screen"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1
              id="capture-heading"
              className="text-2xl font-semibold tracking-tight"
            >
              {t("capture.title")}
            </h1>
            <Badge variant="accent">{t("capture.badgeExifStrip")}</Badge>
            <Badge variant="outline">{t("capture.badgeMaxSize")}</Badge>
            <ContextHelpButton
              target={{ guideId: "receipt-lifecycle" }}
              testId="capture-help-btn"
            />
          </div>
          <p className="tr-muted max-w-2xl text-sm">{t("capture.subtitle")}</p>
          <p className="tr-muted flex items-center gap-1.5 text-xs">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--tr-warn)]" aria-hidden="true" />
            <span>{t("capture.privacyShortNote")}</span>
          </p>
        </div>
      </header>

      <form onSubmit={(e) => void handleSubmit(e)} className="grid gap-6 lg:grid-cols-12">
        {/* Left column: Camera / File Input & Ephemeral Redaction Stage */}
        <Card className="lg:col-span-7">
          <CardHeader>
            <CardTitle>{t("capture.stage.title")}</CardTitle>
            <CardDescription>{t("capture.stage.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Hidden native camera & file inputs */}
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              capture="environment"
              className="sr-only"
              data-testid="capture-camera-input"
              aria-label={t("capture.actions.takePhoto")}
              onChange={(e) =>
                void handleFileChosen(e.target.files?.[0] ?? null)
              }
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              className="sr-only"
              data-testid="capture-file-input"
              aria-label={t("capture.actions.chooseFile")}
              onChange={(e) =>
                void handleFileChosen(e.target.files?.[0] ?? null)
              }
            />

            <div className="grid grid-cols-1 gap-2.5 sm:flex sm:flex-wrap">
              <Button
                type="button"
                variant="primary"
                size="md"
                className="min-h-[48px] w-full sm:w-auto"
                data-testid="capture-camera-btn"
                disabled={uploading}
                onClick={() => cameraInputRef.current?.click()}
              >
                <Camera className="h-4 w-4" aria-hidden="true" />
                <span>{t("capture.actions.takePhoto")}</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                className="min-h-[48px] w-full sm:w-auto"
                data-testid="capture-file-btn"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                <span>{t("capture.actions.chooseFile")}</span>
              </Button>
              {selectedFile ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  className="min-h-[44px]"
                  data-testid="capture-discard-btn"
                  disabled={uploading}
                  onClick={() => {
                    wipeEphemeralMedia();
                    setErrorMessage(null);
                  }}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  <span>{t("capture.actions.discard")}</span>
                </Button>
              ) : null}
            </div>

            {selectedKind === "image" && selectedFile && imageDimensions ? (
              <div className="space-y-3" data-testid="capture-redaction-stage">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="default">
                      {selectedFile.name} ({formatByteSize(selectedFile.size)})
                    </Badge>
                    <Badge variant="outline">
                      {imageDimensions.width} × {imageDimensions.height} px
                    </Badge>
                    {redactions.length > 0 ? (
                      <Badge variant="warn" data-testid="capture-redaction-count">
                        {t("capture.redaction.countBadge", {
                          count: redactions.length,
                        })}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={redactions.length === 0 || uploading}
                      data-testid="capture-redaction-undo"
                      onClick={() =>
                        setRedactions((prev) => prev.slice(0, -1))
                      }
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("capture.redaction.undo")}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={redactions.length === 0 || uploading}
                      data-testid="capture-redaction-clear"
                      onClick={() => setRedactions([])}
                    >
                      <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("capture.redaction.clear")}</span>
                    </Button>
                  </div>
                </div>

                <p className="tr-muted text-xs">{t("capture.redaction.hint")}</p>

                <div className="flex items-center justify-center overflow-hidden rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-2">
                  <canvas
                    ref={canvasRef}
                    data-testid="capture-redaction-canvas"
                    aria-label={t("capture.redaction.canvasAria")}
                    className="block max-h-[420px] max-w-full cursor-crosshair touch-none rounded-[var(--tr-radius-sm)]"
                    onPointerDown={handleCanvasPointerDown}
                    onPointerMove={handleCanvasPointerMove}
                    onPointerUp={finalizeDraftRect}
                    onPointerCancel={finalizeDraftRect}
                  />
                </div>
              </div>
            ) : selectedKind === "pdf" && selectedFile ? (
              /* Strictly NO inline PDF renderer / iframe / embed / object */
              <div
                data-testid="capture-pdf-card"
                className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-4"
              >
                <div className="flex items-start gap-3">
                  <div className="tr-accent-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
                    <FileText className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-semibold">
                        {selectedFile.name}
                      </p>
                      <Badge variant="outline">PDF</Badge>
                      <Badge variant="default">
                        {formatByteSize(selectedFile.size)}
                      </Badge>
                    </div>
                    <p className="tr-muted text-xs leading-relaxed">
                      {t("capture.pdf.untrustedNotice")}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 rounded-[var(--tr-radius-md)] border border-dashed border-[var(--tr-border-strong)] bg-[var(--tr-surface-2)] px-6 py-10 text-center">
                <Camera className="tr-muted h-7 w-7" aria-hidden="true" />
                <p className="text-sm font-medium">
                  {t("capture.stage.emptyTitle")}
                </p>
                <p className="tr-muted max-w-md text-xs">
                  {t("capture.stage.emptyHint")}
                </p>
              </div>
            )}

            <div className="tr-muted flex items-start gap-2 text-xs">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("capture.stage.ephemeralMemoryNote")}</span>
            </div>
          </CardContent>
        </Card>

        {/* Right column: Document Type, Scope, Optional B2B Gate Fields & Verification */}
        <Card className="lg:col-span-5">
          <CardHeader>
            <CardTitle>{t("capture.metadata.title")}</CardTitle>
            <CardDescription>{t("capture.metadata.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="capture-doc-type" className="text-xs font-semibold">
                {t("capture.metadata.docTypeLabel")}
              </label>
              <Select
                value={docType}
                onValueChange={(val) => setDocType(val as CaptureDocType)}
              >
                <SelectTrigger id="capture-doc-type" data-testid="capture-doc-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="receipt">
                      {t("capture.docTypes.receipt")}
                    </SelectItem>
                    <SelectItem value="invoice">
                      {t("capture.docTypes.invoice")}
                    </SelectItem>
                    <SelectItem value="bill">
                      {t("capture.docTypes.bill")}
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            {householdModuleEnabled ? (
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold">
                  {t("capture.metadata.scopeLabel")}
                </span>
                <div
                  role="group"
                  aria-label={t("capture.metadata.scopeLabel")}
                  data-testid="capture-scope"
                  className="grid grid-cols-2 gap-2"
                >
                  <Button
                    type="button"
                    variant={visibility === "private" ? "primary" : "secondary"}
                    size="sm"
                    className="min-h-[44px]"
                    aria-pressed={visibility === "private"}
                    data-testid="capture-scope-private"
                    onClick={() => setVisibility("private")}
                  >
                    {t("capture.scopes.private")}
                  </Button>
                  <Button
                    type="button"
                    variant={visibility === "shared" ? "primary" : "secondary"}
                    size="sm"
                    className="min-h-[44px]"
                    aria-pressed={visibility === "shared"}
                    data-testid="capture-scope-shared"
                    onClick={() => setVisibility("shared")}
                  >
                    {t("capture.scopes.shared")}
                  </Button>
                </div>
                <p className="tr-muted text-[11px]">
                  {visibility === "shared"
                    ? t("capture.scopes.sharedHint")
                    : t("capture.scopes.privateHint")}
                </p>
              </div>
            ) : null}

            {isB2bDocType ? (
              <div
                data-testid="capture-b2b-fields"
                className="space-y-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-border)] bg-[var(--tr-surface-2)] p-3.5"
              >
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold">
                    {t("capture.b2b.heading")}
                  </p>
                  <p className="tr-muted text-[11px]">
                    {t("capture.b2b.hint")}
                  </p>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="capture-tax-id"
                    className="text-xs font-medium"
                  >
                    {t("capture.b2b.taxIdLabel")}
                  </label>
                  <input
                    id="capture-tax-id"
                    type="text"
                    maxLength={64}
                    value={counterpartyTaxId}
                    onChange={(e) => setCounterpartyTaxId(e.target.value)}
                    placeholder={t("capture.b2b.taxIdPlaceholder")}
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="capture-net-amount"
                      className="text-xs font-medium"
                    >
                      {t("capture.b2b.netLabel", { currency: baseCurrency })}
                    </label>
                    <input
                      id="capture-net-amount"
                      type="text"
                      inputMode="decimal"
                      value={netAmount}
                      onChange={(e) => setNetAmount(e.target.value)}
                      placeholder="100.00"
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="capture-vat-amount"
                      className="text-xs font-medium"
                    >
                      {t("capture.b2b.vatLabel", { currency: baseCurrency })}
                    </label>
                    <input
                      id="capture-vat-amount"
                      type="text"
                      inputMode="decimal"
                      value={vatAmount}
                      onChange={(e) => setVatAmount(e.target.value)}
                      placeholder="23.00"
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="capture-vat-rate"
                    className="text-xs font-medium"
                  >
                    {t("capture.b2b.vatRateLabel")}
                  </label>
                  <input
                    id="capture-vat-rate"
                    type="text"
                    inputMode="decimal"
                    value={vatRatePercent}
                    onChange={(e) => setVatRatePercent(e.target.value)}
                    placeholder="23"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label htmlFor="capture-notes" className="text-xs font-semibold">
                {t("capture.metadata.notesLabel")}
              </label>
              <textarea
                id="capture-notes"
                rows={2}
                maxLength={500}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t("capture.metadata.notesPlaceholder")}
                className={INPUT_CLASS}
              />
            </div>

            {errorMessage ? (
              <div
                role="alert"
                data-testid="capture-error"
                className="flex items-start gap-2 rounded-[var(--tr-radius-sm)] border border-[var(--tr-danger)] bg-[var(--tr-danger-soft)] px-3 py-2.5 text-xs font-medium text-[var(--tr-danger-fg)]"
              >
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{errorMessage}</span>
              </div>
            ) : null}

            {resultSummary ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="capture-result"
                className="space-y-2 rounded-[var(--tr-radius-md)] border border-[var(--tr-success)] bg-[var(--tr-success-soft)] px-3.5 py-3 text-xs text-[var(--tr-success-fg)]"
              >
                <div className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("capture.result.title")}</span>
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                  <dt className="opacity-80">{t("capture.result.mime")}</dt>
                  <dd className="font-mono font-medium">{resultSummary.mime}</dd>
                  <dt className="opacity-80">{t("capture.result.size")}</dt>
                  <dd className="font-mono font-medium">
                    {formatByteSize(resultSummary.sizeBytes)}
                  </dd>
                  {resultSummary.width && resultSummary.height ? (
                    <>
                      <dt className="opacity-80">
                        {t("capture.result.dimensions")}
                      </dt>
                      <dd className="font-mono font-medium">
                        {resultSummary.width} × {resultSummary.height} px
                      </dd>
                    </>
                  ) : null}
                  <dt className="opacity-80">{t("capture.result.exif")}</dt>
                  <dd className="font-medium">
                    {resultSummary.exifStripped
                      ? t("capture.result.exifStrippedYes")
                      : t("capture.result.pdfUntrusted")}
                  </dd>
                  <dt className="opacity-80">{t("capture.result.sha256")}</dt>
                  <dd className="truncate font-mono">
                    {resultSummary.sha256Hex.slice(0, 16)}…
                  </dd>
                </dl>
                <p className="text-[11px] opacity-90">
                  {t("capture.result.memoryCleared")}
                </p>
                {resultSummary.id && onOpenDocument ? (
                  <div className="pt-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid="capture-open-receipt-btn"
                      onClick={() => onOpenDocument(resultSummary.id!)}
                    >
                      {t("capture.result.openDetails")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <Button
              type="submit"
              variant="primary"
              size="md"
              className="min-h-[48px] w-full"
              data-testid="capture-submit-btn"
              disabled={!selectedFile || uploading}
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              <span>
                {uploading
                  ? t("capture.actions.verifying")
                  : householdModuleEnabled
                    ? visibility === "shared"
                      ? t("capture.actions.verifyAndUploadShared")
                      : t("capture.actions.verifyAndUploadPrivate")
                    : t("capture.actions.verifyAndUpload")}
              </span>
            </Button>
          </CardContent>
        </Card>
      </form>

      {/* Full Privacy, No-OCR Card-Secret & No-Auto-AI Notice (below primary capture stage) */}
      <div
        role="note"
        data-testid="capture-privacy-notice"
        className="flex items-start gap-3 rounded-[var(--tr-radius-md)] border border-[var(--tr-warn)] bg-[var(--tr-warn-soft)] px-4 py-3.5 text-sm text-[var(--tr-warn-fg)]"
      >
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="space-y-1">
          <p className="font-semibold">{t("capture.privacyWarning.title")}</p>
          <p className="text-xs leading-relaxed">
            {t("capture.privacyWarning.body")}
          </p>
          <p className="text-xs font-medium">
            {t("capture.privacyWarning.noAutoAi")}
          </p>
        </div>
      </div>
    </section>
  );
}
