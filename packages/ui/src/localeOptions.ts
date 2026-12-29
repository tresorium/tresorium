export const UI_LOCALE_IDS = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;

export type UiLocaleId = (typeof UI_LOCALE_IDS)[number];

export interface UiLocaleOption {
  readonly id: UiLocaleId;
  readonly label: string;
  readonly latinName: string;
  readonly nonLatinScript?: boolean;
}

export const UI_LOCALE_OPTIONS: readonly UiLocaleOption[] = [
  { id: "en", label: "English", latinName: "English" },
  { id: "pl", label: "Polski", latinName: "Polish" },
  { id: "pt-BR", label: "Português (Brasil)", latinName: "Portuguese (Brazil)" },
  { id: "cs", label: "Čeština", latinName: "Czech" },
  { id: "sk", label: "Slovenčina", latinName: "Slovak" },
  { id: "hu", label: "Magyar", latinName: "Hungarian" },
  { id: "ro", label: "Română", latinName: "Romanian" },
  { id: "uk", label: "Українська", latinName: "Ukrainian" },
  { id: "de", label: "Deutsch", latinName: "German" },
  { id: "fr", label: "Français", latinName: "French" },
  { id: "es", label: "Español", latinName: "Spanish" },
  { id: "it", label: "Italiano", latinName: "Italian" },
  { id: "nl", label: "Nederlands", latinName: "Dutch" },
  { id: "sv", label: "Svenska", latinName: "Swedish" },
  {
    id: "zh-CN",
    label: "简体中文",
    latinName: "Chinese (Simplified)",
    nonLatinScript: true,
  },
  {
    id: "zh-TW",
    label: "繁體中文",
    latinName: "Chinese (Traditional)",
    nonLatinScript: true,
  },
  {
    id: "ja",
    label: "日本語",
    latinName: "Japanese",
    nonLatinScript: true,
  },
  {
    id: "ko",
    label: "한국어",
    latinName: "Korean",
    nonLatinScript: true,
  },
  { id: "tr", label: "Türkçe", latinName: "Turkish" },
  {
    id: "hi",
    label: "हिन्दी",
    latinName: "Hindi",
    nonLatinScript: true,
  },
  { id: "id", label: "Bahasa Indonesia", latinName: "Indonesian" },
  { id: "vi", label: "Tiếng Việt", latinName: "Vietnamese" },
] as const;

type ScriptBucket = "cjk" | "hangul" | "devanagari";

const SCRIPT_PROBES: Readonly<
  Record<ScriptBucket, readonly [sparse: string, dense: string]>
> = {
  // Real CJK fonts draw "一" (1 stroke) with far fewer ink pixels than "龍" (16 strokes);
  // missing-font tofu/hex-boxes render nearly identical boxes for both.
  cjk: ["一", "龍"],
  hangul: ["ㅣ", "뷁"],
  devanagari: ["।", "क्ष"],
};

const scriptSupportCache = new Map<ScriptBucket, boolean>();

interface Canvas2DLike {
  font: string;
  fillStyle: string;
  textBaseline: string;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  getImageData(x: number, y: number, w: number, h: number): {
    readonly data: ArrayLike<number>;
  };
}

interface BrowserGlobalsLike {
  readonly document?: {
    readonly documentElement?: unknown;
    createElement(tag: string): {
      width: number;
      height: number;
      getContext(
        id: "2d",
        options?: { willReadFrequently?: boolean },
      ): Canvas2DLike | null;
    };
  };
  readonly window?: {
    getComputedStyle(el: unknown): { readonly fontFamily?: string };
  };
}

function getScriptBucket(localeId: UiLocaleId): ScriptBucket | null {
  if (localeId === "zh-CN" || localeId === "zh-TW" || localeId === "ja") {
    return "cjk";
  }
  if (localeId === "ko") return "hangul";
  if (localeId === "hi") return "devanagari";
  return null;
}

function measureInkPixels(
  ctx: Canvas2DLike,
  glyph: string,
  font: string,
): number {
  ctx.clearRect(0, 0, 28, 28);
  ctx.font = font;
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "top";
  ctx.fillText(glyph, 2, 4);
  const data = ctx.getImageData(0, 0, 28, 28).data;
  let ink = 0;
  for (let i = 3; i < data.length; i += 4) {
    if ((data[i] ?? 0) > 20) ink++;
  }
  return ink;
}

/**
 * Checks in-memory (no storage, no network) whether the host OS/browser has
 * real font glyphs for non-Latin scripts (`zh-CN`, `zh-TW`, `ja`, `ko`, `hi`),
 * preventing ugly empty tofu rectangles on systems without CJK/Devanagari fonts.
 */
export function canRenderLocaleNativeScript(localeId: UiLocaleId): boolean {
  const bucket = getScriptBucket(localeId);
  if (!bucket) return true;
  const cached = scriptSupportCache.get(bucket);
  if (cached !== undefined) return cached;

  let supported = false;
  try {
    const g = globalThis as unknown as BrowserGlobalsLike;
    if (g.document) {
      const canvas = g.document.createElement("canvas");
      canvas.width = 28;
      canvas.height = 28;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        const computedFamily =
          g.window && g.document.documentElement
            ? (g.window.getComputedStyle(g.document.documentElement).fontFamily ??
              "")
            : "";
        const font = `18px ${computedFamily || "sans-serif"}`;
        const [sparse, dense] = SCRIPT_PROBES[bucket];
        const sparseInk = measureInkPixels(ctx, sparse, font);
        const denseInk = measureInkPixels(ctx, dense, font);
        supported = sparseInk > 0 && denseInk >= sparseInk * 1.9;
      }
    }
  } catch {
    supported = false;
  }
  scriptSupportCache.set(bucket, supported);
  return supported;
}

/**
 * Formats a locale option safely for `<option>` and dropdown items so
 * CJK/Devanagari locales never appear as blank tofu squares.
 */
export function formatUiLocaleOptionText(
  opt: UiLocaleOption,
  includeCode = false,
): string {
  if (opt.nonLatinScript) {
    if (canRenderLocaleNativeScript(opt.id)) {
      return includeCode
        ? `${opt.label} · ${opt.latinName} (${opt.id})`
        : `${opt.label} — ${opt.latinName}`;
    }
    return `${opt.latinName} (${opt.id})`;
  }
  return includeCode ? `${opt.label} (${opt.id})` : opt.label;
}
