import type { InteractiveGuideId } from "./guideRegistry.js";

export interface LocalizedGuideStep {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

export interface LocalizedGuideCopyBox {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  /** Localized example/checklist text (ignored when literalContent is defined on metadata). */
  readonly content?: string;
}

export interface LocalizedGuideVariant {
  readonly id: string;
  readonly label: string;
  readonly body: string;
}

export interface LocalizedGuideWarning {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

export interface LocalizedGuideExternalLink {
  readonly id: string;
  readonly label: string;
}

export interface LocalizedInteractiveGuide {
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly steps: readonly LocalizedGuideStep[];
  readonly copyBoxes?: readonly LocalizedGuideCopyBox[];
  readonly variants?: readonly LocalizedGuideVariant[];
  readonly conditionalWarnings?: readonly LocalizedGuideWarning[];
  readonly externalLinks?: readonly LocalizedGuideExternalLink[];
  readonly caveat: string;
  readonly primaryCtaLabel: string;
  readonly keywords: readonly string[];
}

export interface InteractiveGuideLocaleCatalog {
  readonly locale: string;
  readonly version: string;
  readonly guides: Readonly<
    Record<InteractiveGuideId, LocalizedInteractiveGuide>
  >;
}

/**
 * Lightweight per-locale guide card & search index (`strings/<locale>/guides/index.json`).
 * Loaded on demand for Poradnik guide cards and local search without pulling all 17 full bodies.
 */
export interface LocalizedGuideIndexEntry {
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly keywords: readonly string[];
}

export type LocalizedGuideIndexMap = Readonly<
  Record<InteractiveGuideId, LocalizedGuideIndexEntry>
>;

/**
 * Text-only per-guide file schema (`strings/<locale>/guides/items/<guideId>.json`).
 * Contains ZERO structural metadata (step order, URLs, tones, signals, country gates live in `guideRegistry.ts`).
 */
export interface LocalizedGuideFilePayload {
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly steps: Readonly<
    Record<string, { readonly title: string; readonly body: string }>
  >;
  readonly copyBoxes?: Readonly<
    Record<
      string,
      {
        readonly label: string;
        readonly hint?: string;
        readonly content?: string;
      }
    >
  >;
  readonly variants?: Readonly<
    Record<string, { readonly label: string; readonly body: string }>
  >;
  readonly conditionalWarnings?: Readonly<
    Record<string, { readonly title: string; readonly body: string }>
  >;
  readonly externalLinks?: Readonly<Record<string, string>>;
  readonly caveat: string;
  readonly primaryCtaLabel: string;
  readonly keywords: readonly string[];
}
