import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_ALLOWED_SCREEN_IDS,
  ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN,
} from "../../packages/contracts/src/http.js";
import { MODULE_KEYS } from "../../packages/core/src/index.js";
import { listSkills } from "../../packages/skills/index.js";
import {
  buildHistoryPayload,
  createTresoChatStore,
} from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const WEB_MODULES_DIR = path.join(REPO_ROOT, "apps/web/node_modules");
const STRINGS_ROOT = path.join(
  REPO_ROOT,
  "apps/web/src/treso/catalog/strings",
);

const ALL_22_LOCALES = [
  "cs",
  "de",
  "en",
  "es",
  "fr",
  "hi",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt-BR",
  "ro",
  "sk",
  "sv",
  "tr",
  "uk",
  "vi",
  "zh-CN",
  "zh-TW",
] as const;

const FORBIDDEN_METADATA_KEYS_IN_JSON = new Set([
  "id",
  "screenIds",
  "subTabs",
  "relatedScreens",
  "requiredSignals",
  "excludeSignals",
  "countries",
  "excludeCountries",
  "workspaceKinds",
  "requiredModules",
  "canWriteRequired",
  "requiresWrite",
  "touchHidden",
  "desktopOnly",
  "priority",
  "pose",
  "path",
  "target",
  "guideId",
  "stepId",
  "focusTarget",
  "code",
  "estimatedMinutes",
  "url",
  "tone",
  "activeOnSignals",
  "alwaysHighlighted",
  "literalContent",
  "primaryFocusTarget",
  "connectionProvider",
]);

const FORBIDDEN_COPY_RE =
  /\(null\)|\b0[-–](?:AI|IA|KI|YZ)\b|Podłącz z Treso|Connect with Treso/i;
const RAW_UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PL_ONLY_TERMS_RE =
  /\b(pit-?38|oki|ppk|ike|ikze|oipe|ppe|belk[ia]|zus|jdg|edo|coi|tos|ots|ror|dor|rod|ros)\b/i;

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{\{\s*[a-zA-Z0-9_.]+\s*\}\}/g) ?? [];
  return [...new Set(matches.map((m) => m.replace(/\s+/g, "")))].sort();
}

async function loadWebModule<T>(relPath: string): Promise<T> {
  return (await import(path.join(REPO_ROOT, relPath))) as T;
}

// Lightweight standards-compatible DOM host for real React 19 `createRoot` + `StrictMode` + `Suspense` + `useEffect` tests
interface MiniElementLike {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName?: string;
  readonly childNodes: MiniElementLike[];
  parentNode: MiniElementLike | null;
  readonly attrs?: Map<string, string>;
  readonly textContent?: string;
  getAttribute?: (name: string) => string | null;
  value?: string;
  dispatchEvent?: (evt: {
    type: string;
    bubbles?: boolean;
    target?: unknown;
    currentTarget?: unknown;
    preventDefault: () => void;
    defaultPrevented: boolean;
  }) => boolean;
}

function installMiniDom() {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>)
    .HTMLIFrameElement;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  const prevActEnv = (globalThis as Record<string, unknown>)
    .IS_REACT_ACT_ENVIRONMENT;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  class MiniNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: MiniDocument | null;
    childNodes: MiniNode[] = [];
    parentNode: MiniNode | null = null;
    listeners = new Map<string, Set<(e: unknown) => void>>();

    constructor(
      nodeType: number,
      nodeName: string,
      ownerDocument: MiniDocument | null,
    ) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
    }
    appendChild(child: MiniNode): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    addEventListener(type: string, fn: (e: unknown) => void): void {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: (e: unknown) => void): void {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt: {
      type: string;
      bubbles?: boolean;
      target?: unknown;
      currentTarget?: unknown;
    }): boolean {
      evt.target = evt.target ?? this;
      let cur: MiniNode | null = this;
      while (cur) {
        evt.currentTarget = cur;
        for (const fn of cur.listeners.get(evt.type) ?? []) {
          fn(evt);
        }
        cur = evt.bubbles ? cur.parentNode : null;
      }
      return true;
    }
  }

  class MiniText extends MiniNode {
    private _v: string;
    constructor(text: string, doc: MiniDocument) {
      super(3, "#text", doc);
      this._v = String(text);
    }
    get nodeValue(): string {
      return this._v;
    }
    set nodeValue(v: string) {
      this._v = String(v);
    }
    get textContent(): string {
      return this._v;
    }
    set textContent(v: string) {
      this._v = String(v);
    }
  }

  class MiniComment extends MiniNode {
    nodeValue: string;
    constructor(text: string, doc: MiniDocument) {
      super(8, "#comment", doc);
      this.nodeValue = String(text);
    }
  }

  class MiniElement extends MiniNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    attrs = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string | undefined> = {};
    private _value = "";

    constructor(tag: string, doc: MiniDocument) {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
    }
    get className(): string {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", String(v));
    }
    get value(): string {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v ?? "");
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, String(v));
    }
    getAttribute(k: string): string | null {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    hasAttribute(k: string): boolean {
      return this.attrs.has(k);
    }
    removeAttribute(k: string): void {
      this.attrs.delete(k);
    }
    get textContent(): string {
      return this.childNodes
        .map((c) =>
          c.nodeType === 3
            ? (c as MiniText).nodeValue
            : c.nodeType === 1
              ? (c as MiniElement).textContent
              : "",
        )
        .join("");
    }
    set textContent(v: string) {
      this.childNodes = [];
      if (v !== "" && v != null && this.ownerDocument) {
        this.appendChild(new MiniText(v, this.ownerDocument));
      }
    }
    focus(): void {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    scrollIntoView(): void {}
  }

  class MiniIFrame extends MiniElement {}

  class MiniDocument extends MiniNode {
    defaultView: unknown = null;
    documentElement: MiniElement;
    body: MiniElement;
    activeElement: MiniElement;
    constructor() {
      super(9, "#document", null);
      this.documentElement = new MiniElement("html", this);
      this.body = new MiniElement("body", this);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    createElement(tag: string): MiniElement {
      return new MiniElement(tag, this);
    }
    createElementNS(_ns: string, tag: string): MiniElement {
      return new MiniElement(tag, this);
    }
    createTextNode(text: string): MiniText {
      return new MiniText(text, this);
    }
    createComment(text: string): MiniComment {
      return new MiniComment(text, this);
    }
    querySelector(): null {
      return null;
    }
  }

  const doc = new MiniDocument();
  const win = {
    document: doc,
    navigator: { userAgent: "node-vitest-react19" },
    innerWidth: 1440,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    setTimeout,
    clearTimeout,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrame,
    Event: class {
      type: string;
      bubbles: boolean;
      defaultPrevented = false;
      constructor(type: string, opts: { bubbles?: boolean } = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
      preventDefault(): void {
        this.defaultPrevented = true;
      }
    },
  };
  doc.defaultView = win;

  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  Object.defineProperty(globalThis, "navigator", {
    value: win.navigator,
    configurable: true,
  });
  (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MiniIFrame;
  (globalThis as Record<string, unknown>).Element = MiniElement;
  (globalThis as Record<string, unknown>).Node = MiniNode;

  const findByTestId = (
    root: MiniElementLike,
    testId: string,
  ): MiniElementLike | null => {
    if (root.getAttribute?.("data-testid") === testId) return root;
    for (const child of root.childNodes) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  };

  const findAllByTestIdPrefix = (
    root: MiniElementLike,
    prefix: string,
    out: MiniElementLike[] = [],
  ): MiniElementLike[] => {
    const tid = root.getAttribute?.("data-testid");
    if (tid && tid.startsWith(prefix)) out.push(root);
    for (const child of root.childNodes) {
      findAllByTestIdPrefix(child, prefix, out);
    }
    return out;
  };

  const cleanup = () => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
    }
    (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).HTMLIFrameElement =
      prevHTMLIFrameElement;
    (globalThis as Record<string, unknown>).Element = prevElement;
    (globalThis as Record<string, unknown>).Node = prevNode;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
      prevActEnv;
  };

  return { doc, win, findByTestId, findAllByTestIdPrefix, cleanup };
}

describe("Wave T4 · Part A & C: 22-Locale Domain Parity CI Gate, Single Metadata Registry & Lazy Loading", () => {
  it("verifies zero legacy monolithic catalogs, 22-locale x 7-domain + 17-guide text-only parity, placeholder match, valid registries, zero secrets, and zero static catalog import in shell", async () => {
    const [
      { ROUTE_META_REGISTRY },
      { TRESO_SCREEN_METADATA },
      { TRESO_SIGNAL_IDS, isTresoSignalId },
      { TRESO_FOCUS_TARGET_IDS, TRESO_FOCUS_TARGETS, isTresoFocusId },
      {
        TRESO_CATALOG_DOMAINS,
        SCREEN_TO_CATALOG_DOMAIN,
        TIP_METADATA_LIST,
        TIP_METADATA_BY_ID,
        TIP_IDS_BY_DOMAIN,
        resolveTipActionMeta,
      },
      { INTERACTIVE_GUIDE_IDS, INTERACTIVE_GUIDES, isInteractiveGuideId },
      { detectUnsafeCopyBoxSecrets, isTrustedGuideExternalUrl },
      { resolveTresoTipActionPath, isAllowlistedTresoPath },
    ] = await Promise.all([
      loadWebModule<{
        ROUTE_META_REGISTRY: Readonly<Record<string, { path: string; aliases?: readonly string[] }>>;
      }>("apps/web/src/routeMeta.ts"),
      loadWebModule<{
        TRESO_SCREEN_METADATA: Readonly<
          Record<string, { id: string; domain: string; relatedScreens: readonly string[] }>
        >;
      }>("apps/web/src/treso/context/screenRegistry.ts"),
      loadWebModule<{
        TRESO_SIGNAL_IDS: readonly string[];
        isTresoSignalId: (v: unknown) => boolean;
      }>("apps/web/src/treso/context/signalRegistry.ts"),
      loadWebModule<{
        TRESO_FOCUS_TARGET_IDS: readonly string[];
        TRESO_FOCUS_TARGETS: Readonly<
          Record<string, { screenId: string; routeUrl: string; fallbackSelectors: readonly string[] }>
        >;
        isTresoFocusId: (v: unknown) => boolean;
      }>("apps/web/src/treso/context/focusRegistry.ts"),
      loadWebModule<{
        TRESO_CATALOG_DOMAINS: readonly string[];
        SCREEN_TO_CATALOG_DOMAIN: Readonly<Record<string, string>>;
        TIP_METADATA_LIST: readonly {
          id: string;
          domain: string;
          screenIds: readonly string[];
          subTabs?: readonly string[];
          relatedScreens?: readonly string[];
          requiredSignals?: readonly string[];
          excludeSignals?: readonly string[];
          countries?: readonly string[];
          excludeCountries?: readonly string[];
          requiredModules?: readonly string[];
          action?: {
            kind: "route" | "guide" | "focus";
            target?: Record<string, unknown>;
            guideId?: string;
            stepId?: string;
            focusTarget?: string;
          };
        }[];
        TIP_METADATA_BY_ID: Readonly<Record<string, unknown>>;
        TIP_IDS_BY_DOMAIN: Readonly<Record<string, readonly string[]>>;
        resolveTipActionMeta: (action: unknown, label: string) => Record<string, unknown>;
      }>("apps/web/src/treso/catalog/tipMetadata.ts"),
      loadWebModule<{
        INTERACTIVE_GUIDE_IDS: readonly string[];
        INTERACTIVE_GUIDES: Readonly<
          Record<
            string,
            {
              id: string;
              code: string;
              screenIds: readonly string[];
              subTabs?: readonly string[];
              stepIds: readonly string[];
              copyBoxes: readonly { id: string; kind: string; literalContent?: string }[];
              variantIds?: readonly string[];
              conditionalWarnings?: readonly {
                id: string;
                activeOnSignals?: readonly string[];
                alwaysHighlighted?: boolean;
              }[];
              externalLinks?: readonly { id: string; url: string }[];
              primaryFocusTarget: string;
              countries?: readonly string[];
              requiredModules?: readonly string[];
            }
          >
        >;
        isInteractiveGuideId: (v: unknown) => boolean;
      }>("apps/web/src/treso/guides/guideRegistry.ts"),
      loadWebModule<{
        detectUnsafeCopyBoxSecrets: (s: string) => readonly string[];
        isTrustedGuideExternalUrl: (u: string) => boolean;
      }>("apps/web/src/treso/guides/guideSafety.ts"),
      loadWebModule<{
        resolveTresoTipActionPath: (action: Record<string, unknown> | undefined) => string | null;
        isAllowlistedTresoPath: (p: string) => boolean;
      }>("apps/web/src/treso/selectTips.ts"),
    ]);

    // 1. Legacy duplicated monolithic JSON files are completely removed
    const legacyCatalogJsons = fs
      .readdirSync(path.join(REPO_ROOT, "apps/web/src/treso/catalog"))
      .filter((f) => f.endsWith(".json"));
    expect(legacyCatalogJsons).toEqual([]);
    expect(
      fs.existsSync(path.join(REPO_ROOT, "apps/web/src/treso/guides/locales")),
    ).toBe(false);

    // 2. Shell & TresoContextProvider have ZERO static imports of catalog/strings or guide loaders
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    const providerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/context/TresoContextProvider.tsx"),
      "utf8",
    );
    expect(mainSrc).not.toMatch(/catalog\/strings|loadCatalog|loadGuideCatalog|tipMetadata/);
    expect(providerSrc).not.toMatch(/catalog\/strings|loadCatalog|loadGuideCatalog|tipMetadata/);
    expect(mainSrc).not.toContain('country={prefs?.country ?? "PL"}');
    expect(mainSrc).not.toContain('country={prefs.country ?? "PL"}');

    // 3. Registry integrity: 44/44 screens, all signals, all focus targets, all modules, all subTabs
    const allRoutes = Object.keys(ROUTE_META_REGISTRY).sort();
    expect(allRoutes).toHaveLength(44);
    expect(Object.keys(TRESO_SCREEN_METADATA).sort()).toEqual(allRoutes);
    expect(Object.keys(SCREEN_TO_CATALOG_DOMAIN).sort()).toEqual(allRoutes);
    expect(TRESO_CATALOG_DOMAINS).toEqual([
      "common",
      "daily",
      "planning",
      "documents",
      "wealth",
      "system",
      "business",
    ]);

    const validRoutePaths = new Set<string>();
    for (const def of Object.values(ROUTE_META_REGISTRY)) {
      validRoutePaths.add(def.path);
      for (const alias of def.aliases ?? []) validRoutePaths.add(alias);
    }
    for (const focusId of TRESO_FOCUS_TARGET_IDS) {
      const meta = TRESO_FOCUS_TARGETS[focusId]!;
      expect(allRoutes).toContain(meta.screenId);
      const basePath = meta.routeUrl.split("?")[0]!;
      expect(
        validRoutePaths.has(basePath),
        `Focus target ${focusId} routeUrl "${meta.routeUrl}" must match a real ROUTE_META_REGISTRY path`,
      ).toBe(true);
      expect(isAllowlistedTresoPath(meta.routeUrl)).toBe(true);
    }

    const moduleKeySet = new Set<string>(MODULE_KEYS);
    const seenTipIds = new Set<string>();
    for (const meta of TIP_METADATA_LIST) {
      expect(seenTipIds.has(meta.id), `Duplicate tipId ${meta.id}`).toBe(false);
      seenTipIds.add(meta.id);
      expect(TIP_METADATA_BY_ID[meta.id]).toBeDefined();

      for (const sc of meta.screenIds) {
        if (sc !== "*") {
          expect(allRoutes, `Invalid screenId "${sc}" in ${meta.id}`).toContain(sc);
        }
      }
      for (const rel of meta.relatedScreens ?? []) {
        expect(allRoutes, `Invalid relatedScreen "${rel}" in ${meta.id}`).toContain(rel);
      }
      if (meta.subTabs && meta.subTabs.length > 0) {
        for (const sc of meta.screenIds) {
          if (sc === "*") continue;
          const allowedTabs =
            ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN[
              sc as keyof typeof ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN
            ] ?? [];
          for (const st of meta.subTabs) {
            expect(
              allowedTabs,
              `Tip ${meta.id} subTab "${st}" must be registered for screen "${sc}"`,
            ).toContain(st);
          }
        }
      }
      for (const sig of [
        ...(meta.requiredSignals ?? []),
        ...(meta.excludeSignals ?? []),
      ]) {
        expect(isTresoSignalId(sig), `Unknown signal "${sig}" in ${meta.id}`).toBe(true);
      }
      for (const mod of meta.requiredModules ?? []) {
        expect(moduleKeySet.has(mod), `Unknown module "${mod}" in ${meta.id}`).toBe(true);
      }
      if (meta.action) {
        const resolved = resolveTipActionMeta(meta.action, "CTA");
        if (meta.action.kind === "route") {
          const p = resolveTresoTipActionPath(resolved);
          expect(p, `Unsafe/invalid route action on ${meta.id}`).not.toBeNull();
          expect(validRoutePaths.has(p!.split("?")[0]!)).toBe(true);
        } else if (meta.action.kind === "guide") {
          expect(isInteractiveGuideId(meta.action.guideId)).toBe(true);
          if (meta.action.stepId) {
            expect(INTERACTIVE_GUIDES[meta.action.guideId!]!.stepIds).toContain(
              meta.action.stepId,
            );
          }
        } else if (meta.action.kind === "focus") {
          expect(isTresoFocusId(meta.action.focusTarget)).toBe(true);
        }
      }
    }

    // Validate all 17 InteractiveGuides metadata
    expect(INTERACTIVE_GUIDE_IDS).toHaveLength(17);
    for (const gid of INTERACTIVE_GUIDE_IDS) {
      const spec = INTERACTIVE_GUIDES[gid]!;
      expect(spec.stepIds.length).toBeGreaterThanOrEqual(3);
      expect(spec.stepIds.length).toBeLessThanOrEqual(5);
      expect(isTresoFocusId(spec.primaryFocusTarget)).toBe(true);
      for (const sc of spec.screenIds) expect(allRoutes).toContain(sc);
      for (const w of spec.conditionalWarnings ?? []) {
        for (const sig of w.activeOnSignals ?? []) {
          expect(isTresoSignalId(sig), `Invalid signal ${sig} in ${gid}`).toBe(true);
        }
      }
      for (const link of spec.externalLinks ?? []) {
        expect(isTrustedGuideExternalUrl(link.url)).toBe(true);
      }
      for (const box of spec.copyBoxes) {
        if (box.literalContent) {
          expect(detectUnsafeCopyBoxSecrets(box.literalContent)).toEqual([]);
        }
      }
    }

    // 4. Exhaustive 22-locale domain & per-guide parity + placeholder + zero-metadata-in-JSON + translation checks
    const enTipsById = new Map<
      string,
      { title: string; body: string; actionLabel?: string; keywords: string[] }
    >();
    for (const dom of TRESO_CATALOG_DOMAINS) {
      const enDom = JSON.parse(
        fs.readFileSync(path.join(STRINGS_ROOT, "en", `${dom}.json`), "utf8"),
      ) as Record<
        string,
        { title: string; body: string; actionLabel?: string; keywords: string[] }
      >;
      for (const [id, entry] of Object.entries(enDom)) {
        enTipsById.set(id, entry);
      }
    }

    const enGuidesById = new Map<string, Record<string, unknown>>();
    for (const gid of INTERACTIVE_GUIDE_IDS) {
      enGuidesById.set(
        gid,
        JSON.parse(
          fs.readFileSync(
            path.join(STRINGS_ROOT, "en", "guides", "items", `${gid}.json`),
            "utf8",
          ),
        ) as Record<string, unknown>,
      );
    }

    const violations: string[] = [];
    for (const locale of ALL_22_LOCALES) {
      for (const dom of TRESO_CATALOG_DOMAINS) {
        const filePath = path.join(STRINGS_ROOT, locale, `${dom}.json`);
        if (!fs.existsSync(filePath)) {
          violations.push(`Missing domain file ${locale}/${dom}.json`);
          continue;
        }
        const raw = fs.readFileSync(filePath, "utf8");
        if (FORBIDDEN_COPY_RE.test(raw)) {
          violations.push(`Forbidden token in ${locale}/${dom}.json`);
        }
        if (RAW_UUID_RE.test(raw)) {
          violations.push(`Raw UUID in ${locale}/${dom}.json`);
        }
        const parsed = JSON.parse(raw) as Record<
          string,
          Record<string, unknown>
        >;
        const expectedIds = [...TIP_IDS_BY_DOMAIN[dom]!].sort();
        const actualIds = Object.keys(parsed).sort();
        if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
          violations.push(`Tip ID mismatch in ${locale}/${dom}.json`);
          continue;
        }

        for (const [tipId, entry] of Object.entries(parsed)) {
          const meta = TIP_METADATA_LIST.find((m) => m.id === tipId)!;
          const enEntry = enTipsById.get(tipId)!;
          for (const key of Object.keys(entry)) {
            if (FORBIDDEN_METADATA_KEYS_IN_JSON.has(key)) {
              violations.push(
                `Duplicated structural metadata key "${key}" in ${locale}/${dom}.json:${tipId}`,
              );
            }
          }
          const title = String(entry.title ?? "");
          const body = String(entry.body ?? "");
          const keywords = Array.isArray(entry.keywords)
            ? (entry.keywords as string[])
            : [];
          if (!title.trim() || !body.trim() || keywords.length === 0) {
            violations.push(`Empty required fields in ${locale}/${dom}.json:${tipId}`);
          }
          if (meta.action && !String(entry.actionLabel ?? "").trim()) {
            violations.push(`Missing actionLabel in ${locale}/${dom}.json:${tipId}`);
          }
          if (!meta.action && entry.actionLabel !== undefined) {
            violations.push(`Unexpected actionLabel in ${locale}/${dom}.json:${tipId}`);
          }
          if (
            JSON.stringify(extractPlaceholders(title)) !==
              JSON.stringify(extractPlaceholders(enEntry.title)) ||
            JSON.stringify(extractPlaceholders(body)) !==
              JSON.stringify(extractPlaceholders(enEntry.body))
          ) {
            violations.push(`Placeholder mismatch in ${locale}/${dom}.json:${tipId}`);
          }

          // Strict non-PL-gated Polish-term leak prevention across ALL 22 locales
          const isPlOnly = meta.countries?.includes("PL") === true;
          if (!isPlOnly) {
            const combined = `${title} ${body} ${String(entry.actionLabel ?? "")} ${keywords.join(" ")}`;
            const plMatch = combined.match(PL_ONLY_TERMS_RE);
            if (plMatch) {
              violations.push(
                `PL-only term "${plMatch[0]}" leaked into non-PL tip ${locale}/${dom}.json:${tipId}`,
              );
            }
          }

          // Strict translation checks:
          // - Polish: 100% of all 122 tips translated (0 identical English titles/bodies)
          // - All 22 locales: common.json & 4 neutral non-PL fallbacks genuinely translated
          if (locale === "pl" && (title === enEntry.title || body === enEntry.body)) {
            violations.push(`Untranslated PL tip ${tipId}`);
          }
          if (
            locale !== "en" &&
            (dom === "common" || tipId.endsWith("-neutral-overview")) &&
            title === enEntry.title
          ) {
            violations.push(`Untranslated required key ${locale}/${dom}.json:${tipId}`);
          }
        }
      }

      // Guide index + all 17 per-guide JSONs
      const idxPath = path.join(STRINGS_ROOT, locale, "guides", "index.json");
      const idxParsed = JSON.parse(fs.readFileSync(idxPath, "utf8")) as Record<
        string,
        { title: string; badge: string; summary: string; keywords: string[] }
      >;
      if (
        JSON.stringify(Object.keys(idxParsed).sort()) !==
        JSON.stringify([...INTERACTIVE_GUIDE_IDS].sort())
      ) {
        violations.push(`Guide index mismatch in ${locale}`);
      }

      for (const gid of INTERACTIVE_GUIDE_IDS) {
        const spec = INTERACTIVE_GUIDES[gid]!;
        const gPath = path.join(
          STRINGS_ROOT,
          locale,
          "guides",
          "items",
          `${gid}.json`,
        );
        if (!fs.existsSync(gPath)) {
          violations.push(`Missing guide file ${locale}/${gid}.json`);
          continue;
        }
        const rawG = fs.readFileSync(gPath, "utf8");
        if (FORBIDDEN_COPY_RE.test(rawG) || RAW_UUID_RE.test(rawG)) {
          violations.push(`Forbidden copy or UUID in ${locale}/guides/items/${gid}.json`);
        }
        const parsedG = JSON.parse(rawG) as Record<string, unknown>;
        for (const k of Object.keys(parsedG)) {
          if (FORBIDDEN_METADATA_KEYS_IN_JSON.has(k)) {
            violations.push(`Metadata key "${k}" duplicated in ${locale}/${gid}.json`);
          }
        }
        const steps = (parsedG.steps ?? {}) as Record<
          string,
          { title: string; body: string }
        >;
        if (
          JSON.stringify(Object.keys(steps).sort()) !==
          JSON.stringify([...spec.stepIds].sort())
        ) {
          violations.push(`Steps mismatch in ${locale}/${gid}.json`);
        }
        if (spec.conditionalWarnings) {
          const warns = (parsedG.conditionalWarnings ?? {}) as Record<
            string,
            { title: string; body: string }
          >;
          if (
            JSON.stringify(Object.keys(warns).sort()) !==
            JSON.stringify(spec.conditionalWarnings.map((w) => w.id).sort())
          ) {
            violations.push(`Conditional warnings mismatch in ${locale}/${gid}.json`);
          }
          for (const [wid, wVal] of Object.entries(warns)) {
            if (!wVal.title?.trim() || !wVal.body?.trim()) {
              violations.push(`Empty warning ${wid} in ${locale}/${gid}.json`);
            }
          }
        }
        const boxes = (parsedG.copyBoxes ?? {}) as Record<
          string,
          { label: string; content?: string }
        >;
        for (const [bid, bVal] of Object.entries(boxes)) {
          if (bVal.content && detectUnsafeCopyBoxSecrets(bVal.content).length > 0) {
            violations.push(`Secret detected in copyBox ${locale}/${gid}.json:${bid}`);
          }
        }
        const enG = enGuidesById.get(gid)!;
        if (locale === "pl" && parsedG.summary === enG.summary) {
          violations.push(`Untranslated PL guide summary ${gid}`);
        }
        if (
          locale === "de" &&
          (gid === "tax-pit38" || gid === "tax-oki" || gid === "business-jdg") &&
          parsedG.title === enG.title
        ) {
          violations.push(`Untranslated DE Polish-pack guide ${gid}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces zero untranslated English copies across all 21 non-English locales for all Treso tips, all 17 interactive guides (G01–G17), and Wave T5a UI keys", async () => {
    const [{ TRESO_CATALOG_DOMAINS }, { INTERACTIVE_GUIDE_IDS }] =
      await Promise.all([
        loadWebModule<{
          TRESO_CATALOG_DOMAINS: readonly string[];
        }>("apps/web/src/treso/catalog/tipMetadata.ts"),
        loadWebModule<{
          INTERACTIVE_GUIDE_IDS: readonly string[];
        }>("apps/web/src/treso/guides/guideRegistry.ts"),
      ]);

    type TipEntry = {
      title: string;
      body: string;
      actionLabel?: string;
      keywords: string[];
    };
    type GuideIndexEntry = {
      title: string;
      badge: string;
      summary: string;
      keywords: string[];
    };
    type GuideItemPayload = {
      title: string;
      badge: string;
      summary: string;
      steps: Record<string, { title: string; body: string }>;
      conditionalWarnings?: Record<string, { title: string; body: string }>;
      copyBoxes?: Record<
        string,
        { label: string; hint?: string; content?: string }
      >;
      variants?: Record<string, { label: string; body: string }>;
      externalLinks?: Record<string, string>;
      caveat?: string;
      primaryCtaLabel?: string;
      keywords: string[];
    };

    const enDomains = new Map<string, Record<string, TipEntry>>();
    for (const dom of TRESO_CATALOG_DOMAINS) {
      enDomains.set(
        dom,
        JSON.parse(
          fs.readFileSync(path.join(STRINGS_ROOT, "en", `${dom}.json`), "utf8"),
        ) as Record<string, TipEntry>,
      );
    }
    const enGuideIndex = JSON.parse(
      fs.readFileSync(
        path.join(STRINGS_ROOT, "en", "guides", "index.json"),
        "utf8",
      ),
    ) as Record<string, GuideIndexEntry>;
    const enGuides = new Map<string, GuideItemPayload>();
    for (const gid of INTERACTIVE_GUIDE_IDS) {
      enGuides.set(
        gid,
        JSON.parse(
          fs.readFileSync(
            path.join(STRINGS_ROOT, "en", "guides", "items", `${gid}.json`),
            "utf8",
          ),
        ) as GuideItemPayload,
      );
    }

    const LOCALES_ROOT = path.join(REPO_ROOT, "apps/web/src/locales");
    const waveT5aUiKeys: Readonly<Record<string, readonly string[]>> = {
      "ai.json": [
        "suggestions.optInBanner.partialOffTitle",
        "suggestions.optInBanner.partialOffDescription",
        "assistant.proposalsHistoryTitle",
        "assistant.proposalsHistoryShow",
        "assistant.proposalsHistoryHide",
        "tresoChat.partialProposalFailure",
        "tresoChat.allProposalsFailed",
        "tresoWorkbench.quickForm.hint",
        "tresoWorkbench.commandPlaceholderMasked",
        "tresoWorkbench.showQuickActions",
        "tresoWorkbench.hideQuickActions",
        "tresoPrivacy.amountPlaceholderNeutral",
      ],
      "core.json": [
        "treso.searchPlaceholderGlobal",
        "treso.footerHintMobile",
        "treso.pendingReviewSplitBoth",
        "treso.pendingReviewSplitOps",
        "treso.pendingReviewSplitDrafts",
      ],
      "pl.json": [
        "retirement.yearLabel",
        "retirement.nonPl.title",
        "retirement.nonPl.subtitle",
        "retirement.nonPl.cardTitle",
        "retirement.nonPl.cardDescription",
        "retirement.nonPl.generalPlanningHint",
        "retirement.nonPl.openInvestmentsCta",
        "retirement.nonPl.openFireCta",
        "retirement.nonPl.openGoalsCta",
      ],
    };
    const readNestedString = (
      obj: Record<string, unknown>,
      dottedPath: string,
    ): string | undefined => {
      let cur: unknown = obj;
      for (const seg of dottedPath.split(".")) {
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
          return undefined;
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      return typeof cur === "string" ? cur : undefined;
    };
    const enUiNamespaces = new Map<string, Record<string, unknown>>();
    for (const ns of Object.keys(waveT5aUiKeys)) {
      enUiNamespaces.set(
        ns,
        JSON.parse(
          fs.readFileSync(path.join(LOCALES_ROOT, "en", ns), "utf8"),
        ) as Record<string, unknown>,
      );
    }

    const untranslatedViolations: string[] = [];
    const nonEnglishLocales = ALL_22_LOCALES.filter((l) => l !== "en");
    expect(nonEnglishLocales).toHaveLength(21);

    for (const locale of nonEnglishLocales) {
      // 1. All 7 domain catalogs (123 tips): 0 identical English bodies or titles (>= 20 chars)
      for (const dom of TRESO_CATALOG_DOMAINS) {
        const enDom = enDomains.get(dom)!;
        const locDom = JSON.parse(
          fs.readFileSync(
            path.join(STRINGS_ROOT, locale, `${dom}.json`),
            "utf8",
          ),
        ) as Record<string, TipEntry>;
        for (const [tipId, enTip] of Object.entries(enDom)) {
          const locTip = locDom[tipId];
          if (!locTip) {
            untranslatedViolations.push(`Missing tip ${locale}/${dom}:${tipId}`);
            continue;
          }
          if (locTip.body.trim() === enTip.body.trim()) {
            untranslatedViolations.push(
              `Untranslated tip body: ${locale}/${dom}.json:${tipId}`,
            );
          }
          if (
            enTip.title.trim().length >= 20 &&
            locTip.title.trim() === enTip.title.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated tip title: ${locale}/${dom}.json:${tipId}`,
            );
          }
          if (
            enTip.actionLabel &&
            enTip.actionLabel.trim().length >= 20 &&
            locTip.actionLabel?.trim() === enTip.actionLabel.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated tip actionLabel: ${locale}/${dom}.json:${tipId}`,
            );
          }
        }
      }

      // 2. Guide index + all 17 interactive guides (G01–G17): 0 identical English summaries, steps, warnings, copyBoxes, variants, or caveats
      const locGuideIndex = JSON.parse(
        fs.readFileSync(
          path.join(STRINGS_ROOT, locale, "guides", "index.json"),
          "utf8",
        ),
      ) as Record<string, GuideIndexEntry>;

      for (const gid of INTERACTIVE_GUIDE_IDS) {
        const enG = enGuides.get(gid)!;
        const locG = JSON.parse(
          fs.readFileSync(
            path.join(STRINGS_ROOT, locale, "guides", "items", `${gid}.json`),
            "utf8",
          ),
        ) as GuideItemPayload;
        const idxEntry = locGuideIndex[gid];
        const enIdxEntry = enGuideIndex[gid]!;

        if (!idxEntry) {
          untranslatedViolations.push(`Missing guide index entry: ${locale}/${gid}`);
        } else {
          if (idxEntry.summary.trim() === enIdxEntry.summary.trim()) {
            untranslatedViolations.push(
              `Untranslated guide index summary: ${locale}/guides/index.json:${gid}`,
            );
          }
          if (idxEntry.badge.trim() === enIdxEntry.badge.trim()) {
            untranslatedViolations.push(
              `Untranslated guide index badge: ${locale}/guides/index.json:${gid}`,
            );
          }
          if (
            idxEntry.title !== locG.title ||
            idxEntry.badge !== locG.badge ||
            idxEntry.summary !== locG.summary
          ) {
            untranslatedViolations.push(
              `Guide index out of sync with item file: ${locale}/${gid}`,
            );
          }
        }

        if (locG.summary.trim() === enG.summary.trim()) {
          untranslatedViolations.push(
            `Untranslated guide summary: ${locale}/guides/items/${gid}.json`,
          );
        }
        if (locG.badge.trim() === enG.badge.trim()) {
          untranslatedViolations.push(
            `Untranslated guide badge: ${locale}/guides/items/${gid}.json`,
          );
        }
        if (
          enG.caveat &&
          enG.caveat.trim().length >= 20 &&
          locG.caveat?.trim() === enG.caveat.trim()
        ) {
          untranslatedViolations.push(
            `Untranslated guide caveat: ${locale}/guides/items/${gid}.json`,
          );
        }
        if (
          enG.primaryCtaLabel &&
          enG.primaryCtaLabel.trim().length >= 20 &&
          locG.primaryCtaLabel?.trim() === enG.primaryCtaLabel.trim()
        ) {
          untranslatedViolations.push(
            `Untranslated guide primaryCtaLabel: ${locale}/guides/items/${gid}.json`,
          );
        }

        for (const [stepId, enStep] of Object.entries(enG.steps)) {
          const locStep = locG.steps[stepId];
          if (!locStep) {
            untranslatedViolations.push(
              `Missing guide step: ${locale}/${gid}:${stepId}`,
            );
            continue;
          }
          if (locStep.title.trim() === enStep.title.trim()) {
            untranslatedViolations.push(
              `Untranslated guide step title: ${locale}/${gid}:${stepId}`,
            );
          }
          if (locStep.body.trim() === enStep.body.trim()) {
            untranslatedViolations.push(
              `Untranslated guide step body: ${locale}/${gid}:${stepId}`,
            );
          }
        }

        for (const [warnId, enWarn] of Object.entries(
          enG.conditionalWarnings ?? {},
        )) {
          const locWarn = locG.conditionalWarnings?.[warnId];
          if (!locWarn) {
            untranslatedViolations.push(
              `Missing guide warning: ${locale}/${gid}:${warnId}`,
            );
            continue;
          }
          if (
            enWarn.title.trim().length >= 20 &&
            locWarn.title.trim() === enWarn.title.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide warning title: ${locale}/${gid}:${warnId}`,
            );
          }
          if (
            enWarn.body.trim().length >= 20 &&
            locWarn.body.trim() === enWarn.body.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide warning body: ${locale}/${gid}:${warnId}`,
            );
          }
        }

        for (const [boxId, enBox] of Object.entries(enG.copyBoxes ?? {})) {
          const locBox = locG.copyBoxes?.[boxId];
          if (!locBox) continue;
          if (
            enBox.label.trim().length >= 20 &&
            locBox.label.trim() === enBox.label.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide copyBox label: ${locale}/${gid}:${boxId}`,
            );
          }
          if (
            enBox.hint &&
            enBox.hint.trim().length >= 20 &&
            locBox.hint?.trim() === enBox.hint.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide copyBox hint: ${locale}/${gid}:${boxId}`,
            );
          }
          if (
            enBox.content &&
            enBox.content.trim().length >= 20 &&
            locBox.content?.trim() === enBox.content.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide copyBox content: ${locale}/${gid}:${boxId}`,
            );
          }
        }

        for (const [varId, enVar] of Object.entries(enG.variants ?? {})) {
          const locVar = locG.variants?.[varId];
          if (
            locVar &&
            enVar.body.trim().length >= 20 &&
            locVar.body.trim() === enVar.body.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide variant body: ${locale}/${gid}:${varId}`,
            );
          }
        }

        for (const [linkId, enLinkLabel] of Object.entries(
          enG.externalLinks ?? {},
        )) {
          const locLinkLabel = locG.externalLinks?.[linkId];
          if (
            locLinkLabel &&
            enLinkLabel.trim().length >= 20 &&
            locLinkLabel.trim() === enLinkLabel.trim()
          ) {
            untranslatedViolations.push(
              `Untranslated guide externalLink label: ${locale}/${gid}:${linkId}`,
            );
          }
        }
      }

      // 3. Wave T5a UI keys in apps/web/src/locales/<locale>/{ai,core,pl}.json
      for (const [ns, keys] of Object.entries(waveT5aUiKeys)) {
        const enObj = enUiNamespaces.get(ns)!;
        const locObj = JSON.parse(
          fs.readFileSync(path.join(LOCALES_ROOT, locale, ns), "utf8"),
        ) as Record<string, unknown>;
        for (const keyPath of keys) {
          const enVal = readNestedString(enObj, keyPath);
          const locVal = readNestedString(locObj, keyPath);
          if (!locVal || locVal.trim() === enVal?.trim()) {
            untranslatedViolations.push(
              `Untranslated Wave T5a UI key: ${locale}/${ns}:${keyPath}`,
            );
          }
        }
      }
    }

    expect(untranslatedViolations).toEqual([]);
  });

  it("lazy-loads ONLY common + active screen domain on first open, loads full locale only on search, and loads individual InteractiveGuides strictly on demand", async () => {
    const [
      {
        loadTresoScreenCatalog,
        loadFullTresoCatalog,
        getCachedTresoDomainsForLocale,
        clearTresoCatalogCacheForTests,
      },
      {
        loadInteractiveGuideIndex,
        loadInteractiveGuide,
        getCachedGuideIdsForLocale,
        clearInteractiveGuideCacheForTests,
      },
    ] = await Promise.all([
      loadWebModule<{
        loadTresoScreenCatalog: (
          locale: string,
          screenId: string,
          opts?: { extraTipId?: string | null; includeCachedDomains?: boolean },
        ) => Promise<{ locale: string; tips: readonly { id: string }[] }>;
        loadFullTresoCatalog: (
          locale: string,
        ) => Promise<{ locale: string; tips: readonly { id: string }[] }>;
        getCachedTresoDomainsForLocale: (locale: string) => readonly string[];
        clearTresoCatalogCacheForTests: () => void;
      }>("apps/web/src/treso/loadCatalog.ts"),
      loadWebModule<{
        loadInteractiveGuideIndex: (
          locale: string,
        ) => Promise<Record<string, { title: string }> | null>;
        loadInteractiveGuide: (
          locale: string,
          guideId: string,
        ) => Promise<{ title: string; steps: readonly { id: string }[] } | null>;
        getCachedGuideIdsForLocale: (locale: string) => readonly string[];
        clearInteractiveGuideCacheForTests: () => void;
      }>("apps/web/src/treso/guides/loadGuideCatalog.ts"),
    ]);

    clearTresoCatalogCacheForTests();
    clearInteractiveGuideCacheForTests();

    // 1. Opening drawer on dashboard loads ONLY common + daily (2 of 7 domains)
    const dashCat = await loadTresoScreenCatalog("pl", "dashboard");
    expect(dashCat.locale).toBe("pl");
    expect(getCachedTresoDomainsForLocale("pl")).toEqual(["common", "daily"]);
    expect(getCachedTresoDomainsForLocale("en")).toEqual([]);
    expect(getCachedGuideIdsForLocale("pl")).toEqual([]);

    // 2. Loading guide index for cards/search downloads ZERO full InteractiveGuide bodies
    const guideIndex = await loadInteractiveGuideIndex("pl");
    expect(guideIndex).not.toBeNull();
    expect(Object.keys(guideIndex!)).toHaveLength(17);
    expect(getCachedGuideIdsForLocale("pl")).toEqual([]);

    // 3. Opening G01 csv-import downloads ONLY csv-import (1 of 17 guides)
    const g01 = await loadInteractiveGuide("pl", "csv-import");
    expect(g01?.steps).toHaveLength(5);
    expect(getCachedGuideIdsForLocale("pl")).toEqual(["csv-import"]);

    // 4. Search loads all 7 domains for the single active locale ("pl"), NEVER other locales
    const fullPl = await loadFullTresoCatalog("pl");
    expect(fullPl.tips.length).toBeGreaterThanOrEqual(122);
    expect(getCachedTresoDomainsForLocale("pl")).toHaveLength(7);
    expect(getCachedTresoDomainsForLocale("de")).toEqual([]);
  });

  it("verifies built entry chunk stays <= 256,000 B gzip and does not statically bundle Treso tips or 17 guides", () => {
    const assetsDir = path.join(REPO_ROOT, "apps/web/dist/assets");
    if (!fs.existsSync(assetsDir)) return;
    const entryFiles = fs
      .readdirSync(assetsDir)
      .filter((f) => /^index-[^.]+\.js$/.test(f));
    expect(entryFiles.length).toBeGreaterThanOrEqual(1);
    for (const file of entryFiles) {
      const raw = fs.readFileSync(path.join(assetsDir, file));
      const gzipBytes = zlib.gzipSync(raw).length;
      expect(
        gzipBytes,
        `${file} gzip size (${gzipBytes} B) exceeded 256,000 B budget`,
      ).toBeLessThanOrEqual(256_000);
      const text = raw.toString("utf8");
      // Confirm localized tip bodies & interactive guide procedures are NEVER inlined into entry chunk
      expect(text).not.toContain("Jak zacząć w 2 minuty?");
      expect(text).not.toContain("age-keygen -o emergency-recipient.key");
      expect(text).not.toContain("Polskie obligacje skarbowe i symulator");
    }
  });
});

describe("Wave T4 · Part B & §12.1: Hard Country Gating, Unit Coverage (selectTips, signalSelectors, searchTips, rankActions, rankSkills, privacy/noAi)", () => {
  it("enforces strict country === 'PL' gating independent of UI locale across selectTips, search, InteractiveGuide, and all 14 skills", async () => {
    const [
      { loadFullTresoCatalog, clearTresoCatalogCacheForTests },
      { loadInteractiveGuideIndex, loadInteractiveGuide, clearInteractiveGuideCacheForTests },
      { selectTips, selectGroupedTips, searchCatalogTipsAndGuides },
      { INTERACTIVE_GUIDES, isGuideEligibleForContext, selectInteractiveGuidesForScreen },
      { rankAndFilterSkills },
    ] = await Promise.all([
      loadWebModule<{
        loadFullTresoCatalog: (loc: string) => Promise<{ locale: string; tips: readonly any[] }>;
        clearTresoCatalogCacheForTests: () => void;
      }>("apps/web/src/treso/loadCatalog.ts"),
      loadWebModule<{
        loadInteractiveGuideIndex: (loc: string) => Promise<Record<string, any>>;
        loadInteractiveGuide: (loc: string, id: string) => Promise<any>;
        clearInteractiveGuideCacheForTests: () => void;
      }>("apps/web/src/treso/guides/loadGuideCatalog.ts"),
      loadWebModule<{
        selectTips: (...args: any[]) => readonly any[];
        selectGroupedTips: (...args: any[]) => any;
        searchCatalogTipsAndGuides: (...args: any[]) => {
          tips: readonly any[];
          guides: readonly { guideId: string }[];
        };
      }>("apps/web/src/treso/selectTips.ts"),
      loadWebModule<{
        INTERACTIVE_GUIDES: Record<string, any>;
        isGuideEligibleForContext: (spec: any, ctx?: any) => boolean;
        selectInteractiveGuidesForScreen: (screenId: string, opts?: any) => readonly { id: string }[];
      }>("apps/web/src/treso/guides/guideRegistry.ts"),
      loadWebModule<{
        rankAndFilterSkills: (skills: readonly any[], input: any) => readonly { skill: { name: string } }[];
      }>("apps/web/src/treso/ranking/rankSkills.ts"),
    ]);

    clearTresoCatalogCacheForTests();
    clearInteractiveGuideCacheForTests();

    const [plCat, enCat, deCat, plGuideIdx, dePit38Guide] = await Promise.all([
      loadFullTresoCatalog("pl"),
      loadFullTresoCatalog("en"),
      loadFullTresoCatalog("de"),
      loadInteractiveGuideIndex("pl"),
      loadInteractiveGuide("de", "tax-pit38"),
    ]);

    // 1. country="PL" + locale="pl" / "en" / "de" => Polish guides & tips visible in chosen UI language!
    for (const [loc, cat] of [
      ["pl", plCat],
      ["en", enCat],
      ["de", deCat],
    ] as const) {
      const pitTips = selectTips("tax_report", new Set(), cat, new Set(), {
        country: "PL",
        subTab: "pit38",
      });
      expect(pitTips[0]?.id, `${loc} PL PIT-38 tip`).toBe("tax-pit38-guide");
      const okiTips = selectTips("tax_report", new Set(), cat, new Set(), {
        country: "PL",
        subTab: "oki",
      });
      expect(okiTips[0]?.id, `${loc} PL OKI tip`).toBe("tax-oki-guide");
      const ppkTips = selectTips(
        "retirement",
        new Set(["missing_payroll"]),
        cat,
        new Set(),
        { country: "PL" },
      );
      expect(ppkTips[0]?.id, `${loc} PL PPK tip`).toBe("ret-ppk-calm");
      const bondsTips = selectTips("bonds", new Set(), cat, new Set(), {
        country: "PL",
      });
      expect(bondsTips[0]?.id, `${loc} PL bonds tip`).toBe(
        "bonds-polish-treasury-guide",
      );
      const bizTips = selectTips("business", new Set(), cat, new Set(), {
        country: "PL",
        subTab: "reserves",
      });
      expect(bizTips[0]?.id, `${loc} PL JDG tip`).toBe("business-jdg-reserves");
    }
    // Verify DE localized Polish guides render genuinely in German
    expect(dePit38Guide.title).toContain("PIT-38-Arbeitsentwurf");
    expect(
      selectTips("tax_report", new Set(), deCat, new Set(), {
        country: "PL",
        subTab: "pit38",
      })[0]?.title,
    ).toBe("So entsteht der PIT-38-Arbeitsentwurf");

    // 2. country="DE" / "US" / "" / null / undefined + locale="pl" => ZERO PL tax/PPK/IKE/IKZE/OKI/PIT-38/bonds/JDG tips, guides, or pl-* skills!
    const allSkills = listSkills();
    expect(allSkills).toHaveLength(14);
    for (const nonPlCountry of ["DE", "US", "", null, undefined] as const) {
      // Every single one of 44 routes still gets >=1 dedicated non-global neutral tip AND zero PL-only tips!
      for (const screenId of ASSISTANT_ALLOWED_SCREEN_IDS) {
        const grouped = selectGroupedTips(
          screenId,
          new Set([
            "missing_payroll",
            "tax_rules_mismatch",
            "oki_provisional_denominator",
            "bonds_maturing_soon",
            "jdg_workspace_required",
          ]),
          plCat,
          new Set(),
          { country: nonPlCountry, canWrite: false, workspaceKind: "personal" },
        );
        expect(
          grouped.forScreen.length + grouped.activeSignals.length,
          `Route ${screenId} with country=${String(nonPlCountry)} must have dedicated neutral tip`,
        ).toBeGreaterThanOrEqual(1);
        for (const tip of grouped.all) {
          expect(
            tip.countries?.includes("PL") ?? false,
            `PL-only tip ${tip.id} leaked for country=${String(nonPlCountry)}`,
          ).toBe(false);
        }
      }

      // Direct force-open (`includeTipId`) MUST STILL block PL-only tips outside PL!
      const forcedPit = selectTips("tax_report", new Set(), plCat, new Set(), {
        country: nonPlCountry,
        includeTipId: "tax-pit38-guide",
      });
      expect(forcedPit.some((t) => t.id === "tax-pit38-guide")).toBe(false);

      // Search in Polish UI for PL terms MUST return 0 PL-only tips & 0 PL-only guides!
      for (const term of ["pit 38", "oki", "ppk", "ike", "ikze", "jdg", "zus", "edo"]) {
        const res = searchCatalogTipsAndGuides(
          term,
          plCat,
          plGuideIdx,
          new Set(),
          { country: nonPlCountry },
        );
        for (const tip of res.tips) {
          expect(
            tip.countries?.includes("PL") ?? false,
            `Search "${term}" leaked PL tip ${tip.id} for country=${String(nonPlCountry)}`,
          ).toBe(false);
        }
        for (const g of res.guides) {
          expect(
            ["tax-pit38", "tax-oki", "business-jdg"],
            `Search "${term}" leaked PL guide ${g.guideId} for country=${String(nonPlCountry)}`,
          ).not.toContain(g.guideId);
        }
      }

      // InteractiveGuides G03, G04, G08 are strictly blocked
      expect(
        isGuideEligibleForContext(INTERACTIVE_GUIDES["tax-pit38"], {
          country: nonPlCountry,
        }),
      ).toBe(false);
      expect(
        isGuideEligibleForContext(INTERACTIVE_GUIDES["tax-oki"], {
          country: nonPlCountry,
        }),
      ).toBe(false);
      expect(
        isGuideEligibleForContext(INTERACTIVE_GUIDES["business-jdg"], {
          country: nonPlCountry,
        }),
      ).toBe(false);
      expect(
        selectInteractiveGuidesForScreen("tax_report", { country: nonPlCountry }),
      ).toEqual([]);

      // Zero pl-* skills visible outside PL!
      const rankedSkills = rankAndFilterSkills(allSkills, {
        screenId: "retirement",
        country: nonPlCountry,
        workspaceKind: "personal",
        enabledModules: MODULE_KEYS,
      });
      expect(
        rankedSkills.some((r) => r.skill.name.startsWith("pl-")),
        `pl-* skills leaked for country=${String(nonPlCountry)}`,
      ).toBe(false);
    }

    // In country="PL", all 3 pl-* skills are eligible when modules allow
    const plSkills = rankAndFilterSkills(allSkills, {
      screenId: "retirement",
      country: "PL",
      workspaceKind: "personal",
      enabledModules: MODULE_KEYS,
    });
    expect(plSkills.filter((r) => r.skill.name.startsWith("pl-"))).toHaveLength(3);
  });

  it("verifies §12.1 unit contracts: excludeSignals, signalSelectors (positive/negative/unknown), rankActions 10/10, and Privacy/noAi/ours isolation", async () => {
    const [
      { sanitizeSignals },
      { selectTips },
      { rankModeAQuickActions },
      { loadFullTresoCatalog },
      { SENSITIVE_PRIVACY_SIGNALS },
    ] = await Promise.all([
      loadWebModule<{
        sanitizeSignals: (
          raw: readonly string[] | undefined,
          dataState: "idle" | "loading" | "ready" | "empty" | "error" | "disabled",
        ) => ReadonlySet<string>;
      }>("apps/web/src/treso/context/TresoContextProvider.tsx"),
      loadWebModule<{
        selectTips: (...args: any[]) => readonly any[];
      }>("apps/web/src/treso/selectTips.ts"),
      loadWebModule<{
        rankModeAQuickActions: (input: any) => {
          suppressFinancialPromotion: boolean;
          writeActions: readonly { id: string }[];
          reportActions: readonly { id: string }[];
          allActions: readonly { id: string }[];
        };
      }>("apps/web/src/treso/ranking/rankActions.ts"),
      loadWebModule<{
        loadFullTresoCatalog: (loc: string) => Promise<{ locale: string; tips: readonly any[] }>;
      }>("apps/web/src/treso/loadCatalog.ts"),
      loadWebModule<{
        SENSITIVE_PRIVACY_SIGNALS: ReadonlySet<string>;
      }>("apps/web/src/treso/context/signalRegistry.ts"),
    ]);

    // 1. signalSelectors: positive ("ready"/"empty"), negative (absent), unknown ("loading"/"idle"/"error")
    const emptyStateSignals = [
      "day0_no_accounts",
      "day0_no_transactions",
      "allowances_no_programs",
      "portfolio_no_positions",
      "inbox_no_aliases",
      "emergency_vault_not_configured",
      "rules_no_active_rules",
      "budgets_none_configured",
      "goals_none_configured",
      "subscriptions_none_configured",
      "methods_missing_card",
      "bonds_no_positions",
      "crypto_no_wallets",
      "metals_no_lots",
    ];
    for (const sig of emptyStateSignals) {
      expect(sanitizeSignals([sig], "empty").has(sig)).toBe(true);
      expect(sanitizeSignals([sig], "ready").has(sig)).toBe(true);
      expect(sanitizeSignals([], "ready").has(sig)).toBe(false);
      expect(sanitizeSignals([sig], "loading").has(sig)).toBe(false);
      expect(sanitizeSignals([sig], "idle").has(sig)).toBe(false);
      expect(sanitizeSignals([sig], "error").has(sig)).toBe(false);
    }
    // Non-empty-state operational signal (e.g. connection_test_failed) IS preserved on error, unknown tokens dropped
    expect(
      sanitizeSignals(["connection_test_failed", "bogus_unknown_sig"], "error"),
    ).toEqual(new Set(["connection_test_failed"]));

    // 2. excludeSignals: dash-day0-first-tx is suppressed when day0_no_accounts is also active
    const plCat = await loadFullTresoCatalog("pl");
    const bothSignals = selectTips(
      "dashboard",
      new Set(["day0_no_accounts", "day0_no_transactions"]),
      plCat,
      new Set(),
      { country: "PL" },
    );
    expect(bothSignals[0]?.id).toBe("dash-day0-start");
    expect(bothSignals.some((t) => t.id === "dash-day0-first-tx")).toBe(false);

    const onlyNoTx = selectTips(
      "dashboard",
      new Set(["day0_no_transactions"]),
      plCat,
      new Set(),
      { country: "PL" },
    );
    expect(onlyNoTx[0]?.id).toBe("dash-day0-first-tx");

    // 3. rankActions covers all 10/10 TresoQuickActionId values cleanly
    const EXPECTED_10_QUICK_ACTIONS = [
      "attach_receipt",
      "new_budget",
      "new_expense",
      "new_goal",
      "new_income",
      "new_transfer",
      "refresh_free_quotes",
      "report_budgets",
      "report_forecast",
      "report_spending",
    ];
    const fullRanked = rankModeAQuickActions({
      screenId: "dashboard",
      enabledModules: MODULE_KEYS,
      canWrite: true,
    });
    expect(fullRanked.allActions.map((a) => a.id).sort()).toEqual(
      EXPECTED_10_QUICK_ACTIONS,
    );
    expect(fullRanked.allActions).toHaveLength(10);

    // 4. Privacy Mode suppresses sensitive signal boosts & noAi local_only excluded from LLM history
    expect(SENSITIVE_PRIVACY_SIGNALS.has("budgets_over_limit")).toBe(true);
    const maskedBudgets = selectTips(
      "budgets",
      new Set(["budgets_over_limit"]),
      plCat,
      new Set(),
      { country: "PL", privacyMasked: true },
    );
    expect(maskedBudgets.some((t) => t.id === "budgets-over-limit-signal")).toBe(
      false,
    );

    const store = createTresoChatStore();
    store.bindScope({
      userId: "u1",
      workspaceId: "w1",
      view: "ours",
      aiSettingsRevision: "1",
      providerSignature: "p1",
    });
    store.appendMessage({
      id: "m1",
      role: "user",
      content: "Local receipt",
      createdAt: "2026-12-27T10:00:00Z",
      disclosure: "local_only",
    });
    store.appendMessage({
      id: "m2",
      role: "user",
      content: "Shared budget summary",
      createdAt: "2026-12-27T10:01:00Z",
      disclosure: "assistant_allowed",
    });
    expect(buildHistoryPayload(store.getSnapshot().messages)).toEqual([
      { role: "user", content: "Shared budget summary" },
    ]);
  });
});

describe("Wave T4 · Part C (§12.2): Real React 19 Integration Tests (Suspense, StrictMode, Cleanup, Live SubTab, Locale Race, AI Mode Guard, Form Preservation, Hidden Tip, API Error, Privacy Mode)", () => {
  it("runs all 10 Paczka B §12.2 React lifecycle integration scenarios with real createRoot, StrictMode, Suspense, useEffect, and TresoDrawer", async () => {
    const dom = installMiniDom();
    const originalFetch = globalThis.fetch;

    try {
      const [
        ReactMod,
        ReactDomClient,
        i18nextMod,
        reactI18next,
        { QueryClient, QueryClientProvider },
        { TresoContextProvider },
        { useTresoContextState, useTresoContextDispatch },
        { useTresoScreen },
        { PrivacyModeProvider, usePrivacyMode },
        { TresoDrawer },
        loadCatalogMod,
        loadGuideMod,
      ] = await Promise.all([
        import(path.join(WEB_MODULES_DIR, "react/index.js")),
        import(path.join(WEB_MODULES_DIR, "react-dom/client.js")),
        import(path.join(WEB_MODULES_DIR, "i18next/dist/esm/i18next.js")),
        import(path.join(WEB_MODULES_DIR, "react-i18next/dist/es/index.js")),
        import(
          path.join(
            WEB_MODULES_DIR,
            "@tanstack/react-query/build/modern/index.js",
          )
        ),
        loadWebModule<{ TresoContextProvider: any }>(
          "apps/web/src/treso/context/TresoContextProvider.tsx",
        ),
        loadWebModule<{
          useTresoContextState: () => any;
          useTresoContextDispatch: () => any;
        }>("apps/web/src/treso/context/TresoContext.tsx"),
        loadWebModule<{ useTresoScreen: (reg: any) => void }>(
          "apps/web/src/treso/context/useTresoScreen.ts",
        ),
        loadWebModule<{
          PrivacyModeProvider: any;
          usePrivacyMode: () => { masked: boolean; setMasked: (v: boolean) => void };
        }>("apps/web/src/treso/PrivacyModeContext.tsx"),
        loadWebModule<{ TresoDrawer: any }>(
          "apps/web/src/treso/TresoDrawer.tsx",
        ),
        loadWebModule<{
          clearTresoCatalogCacheForTests: () => void;
        }>("apps/web/src/treso/loadCatalog.ts"),
        loadWebModule<{
          clearInteractiveGuideCacheForTests: () => void;
        }>("apps/web/src/treso/guides/loadGuideCatalog.ts"),
      ]);

      const React = ReactMod.default ?? ReactMod;
      const { createRoot } = ReactDomClient;

      const plCore = JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "apps/web/src/locales/pl/core.json"),
          "utf8",
        ),
      );
      const plAi = JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "apps/web/src/locales/pl/ai.json"),
          "utf8",
        ),
      );
      const i18n = i18nextMod.default.createInstance();
      await i18n.init({
        lng: "pl",
        fallbackLng: "pl",
        resources: { pl: { translation: { ...plCore, ...plAi } } },
        interpolation: { escapeValue: false },
      });

      const fetchSpy = vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("/api/v1/ai/settings")) {
          return new Response(
            JSON.stringify({
              providerMode: "local_operator",
              localOperator: { available: true, host: "127.0.0.1" },
              consents: {
                assistant: true,
                receiptOcr: false,
                categorySuggestions: false,
                bankPdfPreview: false,
              },
              canWrite: true,
              revision: "2",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ accounts: [], categories: [], tags: [], proposals: [], drafts: [], skills: [], canWrite: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      const root = createRoot(container);

      // --- Scenarios 1, 2, 3, 9: Suspense registration + Safe cleanup + React.StrictMode + API error never activates day0_no_accounts ---
      let latestCtx: any = null;
      let capturedDispatch: any = null;
      let resolveLazyScreen!: () => void;

      function ContextObserver() {
        latestCtx = useTresoContextState();
        capturedDispatch = useTresoContextDispatch();
        return null;
      }

      function DashboardScreen({
        dataState,
        signals,
      }: {
        dataState: string;
        signals: readonly string[];
      }) {
        useTresoScreen({
          screenId: "dashboard",
          subTab: "overview",
          realSignals: signals,
          dataState,
        });
        return React.createElement("div", { "data-testid": "screen-dashboard" }, "Dashboard");
      }

      const LazyTaxScreen = React.lazy(
        () =>
          new Promise<{ default: any }>((resolve) => {
            resolveLazyScreen = () =>
              resolve({
                default: function TaxScreen({ subTab }: { subTab: string }) {
                  useTresoScreen({
                    screenId: "tax_report",
                    subTab,
                    realSignals: ["tax_rules_mismatch"],
                    dataState: "ready",
                  });
                  return React.createElement("div", { "data-testid": "screen-tax" }, "Tax");
                },
              });
          }),
      );

      // Mount under React.StrictMode with Dashboard in API error state (day0_no_accounts MUST be stripped!)
      await React.act(async () => {
        root.render(
          React.createElement(
            React.StrictMode,
            null,
            React.createElement(
              TresoContextProvider,
              {
                sessionEpoch: 1,
                userId: "u1",
                workspaceId: "w1",
                view: "all",
                screenId: "dashboard",
                country: "PL",
                enabledModules: MODULE_KEYS,
              },
              React.createElement(ContextObserver),
              React.createElement(DashboardScreen, {
                dataState: "error",
                signals: ["day0_no_accounts"],
              }),
            ),
          ),
        );
      });

      // Scenario 3 (StrictMode) & Scenario 9 (API error never activates day0_no_accounts)
      expect(latestCtx.identity.screenId).toBe("dashboard");
      expect(latestCtx.subTab).toBe("overview");
      expect(latestCtx.realSignals.has("day0_no_accounts")).toBe(false);
      const staleDashboardIdentity = latestCtx.identity;

      // Scenario 1 (Suspense) & Scenario 2 (Safe cleanup of Dashboard never clobbers LazyTaxScreen)
      await React.act(async () => {
        root.render(
          React.createElement(
            React.StrictMode,
            null,
            React.createElement(
              TresoContextProvider,
              {
                sessionEpoch: 1,
                userId: "u1",
                workspaceId: "w1",
                view: "all",
                screenId: "tax_report",
                country: "PL",
                enabledModules: MODULE_KEYS,
              },
              React.createElement(ContextObserver),
              React.createElement(
                React.Suspense,
                { fallback: React.createElement("span", null, "Loading…") },
                React.createElement(LazyTaxScreen, { subTab: "pit38" }),
              ),
            ),
          ),
        );
      });
      expect(container.textContent).toContain("Loading…");

      await React.act(async () => {
        resolveLazyScreen();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(latestCtx.identity.screenId).toBe("tax_report");
      expect(latestCtx.subTab).toBe("pit38");
      expect(latestCtx.realSignals.has("tax_rules_mismatch")).toBe(true);

      // Scenario 5a: Delayed stale signal registration from old screen/identity is strictly ignored!
      await React.act(async () => {
        capturedDispatch.registerScreen(staleDashboardIdentity, {
          screenId: "dashboard",
          subTab: "day0",
          realSignals: ["day0_no_accounts"],
          dataState: "empty",
        });
      });
      expect(latestCtx.identity.screenId).toBe("tax_report");
      expect(latestCtx.subTab).toBe("pit38");
      expect(latestCtx.realSignals.has("day0_no_accounts")).toBe(false);

      // --- Scenarios 4, 5b, 6, 7, 8, 10: Live TresoDrawer integration ---
      loadCatalogMod.clearTresoCatalogCacheForTests();
      loadGuideMod.clearInteractiveGuideCacheForTests();
      fetchSpy.mockClear();

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      let setPrivacyRef!: (v: boolean) => void;
      function PrivacyController() {
        const { setMasked } = usePrivacyMode();
        setPrivacyRef = setMasked;
        return null;
      }

      function LiveHarness({
        screenId,
        subTab,
        signals,
        locale,
        aiAssistantEnabled,
        dismissedTipIds,
        openIntent,
      }: {
        screenId: string;
        subTab: string | null;
        signals: readonly string[];
        locale: "pl" | "en";
        aiAssistantEnabled: boolean;
        dismissedTipIds: readonly string[];
        openIntent: any;
      }) {
        const [draftNote, setDraftNote] = React.useState("Ważny opis faktury 2026");

        function ActiveScreen() {
          useTresoScreen({
            screenId,
            subTab,
            realSignals: signals,
            dataState: "ready",
          });
          return React.createElement(
            "form",
            { "data-testid": "sibling-form" },
            React.createElement("input", {
              "data-testid": "sibling-form-input",
              value: draftNote,
              onChange: (e: { target: { value: string } }) =>
                setDraftNote(e.target.value),
            }),
          );
        }

        return React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            reactI18next.I18nextProvider,
            { i18n },
            React.createElement(
              PrivacyModeProvider,
              null,
              React.createElement(PrivacyController),
              React.createElement(
                TresoContextProvider,
                {
                  sessionEpoch: 1,
                  userId: "u1",
                  workspaceId: "w1",
                  view: "all",
                  screenId,
                  country: "PL",
                  enabledModules: MODULE_KEYS,
                },
                React.createElement(ActiveScreen),
                React.createElement(TresoDrawer, {
                  open: true,
                  onOpenChange: () => {},
                  screenId,
                  locale,
                  userId: "u1",
                  workspaceId: "w1",
                  view: "all",
                  baseCurrency: "PLN",
                  aiAssistantEnabled,
                  enabledModules: MODULE_KEYS,
                  workspaceKind: "personal",
                  country: "PL",
                  openIntent,
                  dismissedTipIds,
                  muted: false,
                  onDismissTip: () => {},
                  onResetDismissedTips: () => {},
                  onToggleMuted: () => {},
                  onNavigate: () => {},
                }),
              ),
            ),
          ),
        );
      }

      // Open drawer directly on Poradnik (guide intent) on tax_report / pit38
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "pit38",
            signals: [],
            locale: "pl",
            aiAssistantEnabled: false,
            dismissedTipIds: [],
            openIntent: { kind: "guide", requestId: 1 },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      const drawerEl = dom.findByTestId(container, "treso-drawer");
      expect(drawerEl).not.toBeNull();
      expect(drawerEl?.getAttribute?.("data-active-tab")).toBe("guide");
      expect(dom.findByTestId(container, "treso-tip-tax-pit38-guide")).not.toBeNull();
      // Zero financial/AI requests fired while on Poradnik!
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      // Scenario 4: Live sub-tab switch (pit38 -> oki) immediately updates Poradnik inside open drawer!
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "oki",
            signals: [],
            locale: "pl",
            aiAssistantEnabled: false,
            dismissedTipIds: [],
            openIntent: { kind: "guide", requestId: 1 },
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(dom.findByTestId(container, "treso-tip-tax-oki-guide")).not.toBeNull();
      expect(dom.findByTestId(container, "treso-tip-tax-pit38-guide")).toBeNull();

      // Scenario 6: Enabling AI while reading Poradnik NEVER hijacks the active tab to Chat!
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "oki",
            signals: [],
            locale: "pl",
            aiAssistantEnabled: true,
            dismissedTipIds: [],
            openIntent: { kind: "guide", requestId: 1 },
          }),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(
        dom.findByTestId(container, "treso-drawer")?.getAttribute?.("data-active-tab"),
      ).toBe("guide");

      // Scenario 7: Opening & closing InteractiveGuide preserves sibling form input state!
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "oki",
            signals: [],
            locale: "pl",
            aiAssistantEnabled: true,
            dismissedTipIds: [],
            openIntent: {
              kind: "guide",
              requestId: 2,
              target: { guideId: "tax-oki" },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(dom.findByTestId(container, "treso-interactive-guide")).not.toBeNull();
      expect(dom.findByTestId(container, "sibling-form-input")?.value).toBe(
        "Ważny opis faktury 2026",
      );

      // Close InteractiveGuide via new guide intent (back to Poradnik) -> form input intact!
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "oki",
            signals: [],
            locale: "pl",
            aiAssistantEnabled: true,
            dismissedTipIds: ["ret-ppk-calm"],
            openIntent: {
              kind: "guide",
              requestId: 3,
              target: { tipId: "ret-ppk-calm" },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(dom.findByTestId(container, "sibling-form-input")?.value).toBe(
        "Ważny opis faktury 2026",
      );

      // Scenario 8: Direct open of a dismissed tip (`ret-ppk-calm`) renders focused despite being dismissed!
      const focusedDismissed = dom.findByTestId(container, "treso-tip-ret-ppk-calm");
      expect(focusedDismissed).not.toBeNull();
      expect(focusedDismissed?.getAttribute?.("data-focused")).toBe("true");

      // Scenario 5b: Rapid locale switch (pl -> en) keeps active locale "en" (never overwritten by stale "pl")
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "tax_report",
            subTab: "pit38",
            signals: [],
            locale: "en",
            aiAssistantEnabled: false,
            dismissedTipIds: [],
            openIntent: { kind: "guide", requestId: 4 },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        dom.findByTestId(container, "treso-drawer")?.getAttribute?.("data-catalog-locale"),
      ).toBe("en");
      expect(
        dom.findByTestId(container, "treso-tip-tax-pit38-guide")?.textContent,
      ).toContain("How the PIT-38 working draft is built");

      // Scenario 10: Toggling Privacy Mode immediately neutralizes sensitive signal tips in drawer!
      await React.act(async () => {
        root.render(
          React.createElement(LiveHarness, {
            screenId: "budgets",
            subTab: null,
            signals: ["budgets_over_limit"],
            locale: "pl",
            aiAssistantEnabled: false,
            dismissedTipIds: [],
            openIntent: { kind: "guide", requestId: 5 },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        dom.findByTestId(container, "treso-tip-budgets-over-limit-signal"),
      ).not.toBeNull();

      await React.act(async () => {
        setPrivacyRef(true);
      });
      expect(
        dom.findByTestId(container, "treso-tip-budgets-over-limit-signal"),
      ).toBeNull();
      expect(
        dom.findByTestId(container, "treso-tip-budgets-rollover-alerts"),
      ).not.toBeNull();

      await React.act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = originalFetch;
      dom.cleanup();
    }
  });

  it("ignores out-of-order delayed previous-locale catalog response during rapid locale switch (pl -> en race)", async () => {
    const dom = installMiniDom();
    const originalFetch = globalThis.fetch;

    let resolveSlowPl!: (value: {
      locale: string;
      version: string;
      tips: readonly Record<string, unknown>[];
    }) => void;
    let resolveFastEn!: (value: {
      locale: string;
      version: string;
      tips: readonly Record<string, unknown>[];
    }) => void;

    vi.resetModules();
    vi.doMock(
      path.join(REPO_ROOT, "apps/web/src/treso/loadCatalog.ts"),
      () => ({
        loadTresoScreenCatalog: (locale: string) => {
          if (locale === "pl") {
            return new Promise((resolve) => {
              resolveSlowPl = resolve;
            });
          }
          return new Promise((resolve) => {
            resolveFastEn = resolve;
          });
        },
        loadFullTresoCatalog: (locale: string) =>
          Promise.resolve({ locale, version: "4", tips: [] }),
      }),
    );

    try {
      const [
        ReactMod,
        ReactDomClient,
        i18nextMod,
        reactI18next,
        { QueryClient, QueryClientProvider },
        { TresoContextProvider },
        { PrivacyModeProvider },
        { TresoDrawer },
      ] = await Promise.all([
        import(path.join(WEB_MODULES_DIR, "react/index.js")),
        import(path.join(WEB_MODULES_DIR, "react-dom/client.js")),
        import(path.join(WEB_MODULES_DIR, "i18next/dist/esm/i18next.js")),
        import(path.join(WEB_MODULES_DIR, "react-i18next/dist/es/index.js")),
        import(
          path.join(
            WEB_MODULES_DIR,
            "@tanstack/react-query/build/modern/index.js",
          )
        ),
        loadWebModule<{ TresoContextProvider: any }>(
          "apps/web/src/treso/context/TresoContextProvider.tsx",
        ),
        loadWebModule<{ PrivacyModeProvider: any }>(
          "apps/web/src/treso/PrivacyModeContext.tsx",
        ),
        loadWebModule<{ TresoDrawer: any }>(
          "apps/web/src/treso/TresoDrawer.tsx",
        ),
      ]);

      const React = ReactMod.default ?? ReactMod;
      const { createRoot } = ReactDomClient;
      const i18n = i18nextMod.default.createInstance();
      await i18n.init({
        lng: "en",
        fallbackLng: "en",
        resources: { en: { translation: {} } },
        interpolation: { escapeValue: false },
      });

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      const root = createRoot(container);

      const renderDrawer = (locale: "pl" | "en") =>
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            reactI18next.I18nextProvider,
            { i18n },
            React.createElement(
              PrivacyModeProvider,
              null,
              React.createElement(
                TresoContextProvider,
                {
                  sessionEpoch: 1,
                  userId: "u1",
                  workspaceId: "w1",
                  view: "all",
                  screenId: "dashboard",
                  country: "PL",
                  enabledModules: MODULE_KEYS,
                },
                React.createElement(TresoDrawer, {
                  open: true,
                  onOpenChange: () => {},
                  screenId: "dashboard",
                  locale,
                  userId: "u1",
                  workspaceId: "w1",
                  view: "all",
                  baseCurrency: "PLN",
                  aiAssistantEnabled: false,
                  enabledModules: MODULE_KEYS,
                  workspaceKind: "personal",
                  country: "PL",
                  openIntent: { kind: "guide", requestId: 10 },
                  dismissedTipIds: [],
                  muted: false,
                  onDismissTip: () => {},
                  onResetDismissedTips: () => {},
                  onToggleMuted: () => {},
                  onNavigate: () => {},
                }),
              ),
            ),
          ),
        );

      // 1. Start slow "pl" catalog load
      await React.act(async () => {
        root.render(renderDrawer("pl"));
      });
      expect(typeof resolveSlowPl).toBe("function");

      // 2. Switch immediately to "en" before "pl" resolves
      await React.act(async () => {
        root.render(renderDrawer("en"));
      });
      expect(typeof resolveFastEn).toBe("function");

      // 3. Resolve fast "en" FIRST
      await React.act(async () => {
        resolveFastEn({
          locale: "en",
          version: "4",
          tips: [
            {
              id: "dash-vault-overview",
              screenIds: ["dashboard"],
              priority: 80,
              title: "ENGLISH_TIP_TITLE",
              body: "English tip body",
              keywords: ["vault"],
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(
        dom.findByTestId(container, "treso-drawer")?.getAttribute?.("data-catalog-locale"),
      ).toBe("en");
      expect(
        dom.findByTestId(container, "treso-tip-dash-vault-overview")?.textContent,
      ).toContain("ENGLISH_TIP_TITLE");

      // 4. Now resolve the stale slow "pl" promise LATE -> MUST be strictly ignored!
      await React.act(async () => {
        resolveSlowPl({
          locale: "pl",
          version: "4",
          tips: [
            {
              id: "dash-vault-overview",
              screenIds: ["dashboard"],
              priority: 80,
              title: "STALE_POLISH_TITLE",
              body: "Stale Polish body",
              keywords: ["sejf"],
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(
        dom.findByTestId(container, "treso-drawer")?.getAttribute?.("data-catalog-locale"),
      ).toBe("en");
      expect(
        dom.findByTestId(container, "treso-tip-dash-vault-overview")?.textContent,
      ).toContain("ENGLISH_TIP_TITLE");
      expect(
        dom.findByTestId(container, "treso-tip-dash-vault-overview")?.textContent,
      ).not.toContain("STALE_POLISH_TITLE");

      await React.act(async () => {
        root.unmount();
      });
    } finally {
      vi.doUnmock(path.join(REPO_ROOT, "apps/web/src/treso/loadCatalog.ts"));
      vi.resetModules();
      globalThis.fetch = originalFetch;
      dom.cleanup();
    }
  });
});
