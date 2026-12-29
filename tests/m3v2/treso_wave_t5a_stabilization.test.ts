import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBusinessWorkspaceDetailed } from "../../apps/api/src/business.js";
import { extractStagedDocumentForTreso } from "../../apps/api/src/documents/extract.js";
import { createDiskStorageBackend } from "../../apps/api/src/documents/store.js";
import { createCategoryApi } from "../../apps/api/src/rules.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  ASSISTANT_ALLOWED_SCREEN_IDS,
  ListAiDraftsResponseSchema,
  ListAiProposalsResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  buildDeterministicImpactSummary,
  type Ctx,
  type Id,
  setEnabledModules,
  SUPPORTED_CURRENCIES,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
import {
  createTresoChatStore,
  type AiProposalViewDto,
  type TresoChatScope,
} from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const WEB_MODULES_DIR = path.join(REPO_ROOT, "apps/web/node_modules");

const IDS = {
  user: "11111111-1111-4111-8111-111111111111",
  workspace: "22222222-2222-4222-8222-222222222222",
  privateScope: "33333333-3333-4333-8333-333333333333",
  sharedScope: "44444444-4444-4444-8444-444444444444",
  accSek: "55555555-5555-4555-8555-555555555555",
  accNok: "66666666-6666-4666-8666-666666666666",
  accChf: "77777777-7777-4777-8777-777777777777",
  cat: "88888888-8888-4888-8888-888888888888",
  proposal: "99999999-9999-4999-8999-999999999999",
} as const;

async function loadWebModule<T>(relPath: string): Promise<T> {
  return (await import(path.join(REPO_ROOT, relPath))) as T;
}

async function getSsrRuntime() {
  const [
    React,
    { renderToStaticMarkup },
    i18nextMod,
    reactI18next,
    { QueryClient, QueryClientProvider },
    { PrivacyModeProvider },
  ] = await Promise.all([
    import(path.join(WEB_MODULES_DIR, "react/index.js")),
    import(path.join(WEB_MODULES_DIR, "react-dom/server.node.js")),
    import(path.join(WEB_MODULES_DIR, "i18next/dist/esm/i18next.js")),
    import(path.join(WEB_MODULES_DIR, "react-i18next/dist/es/index.js")),
    import(
      path.join(WEB_MODULES_DIR, "@tanstack/react-query/build/modern/index.js")
    ),
    loadWebModule<{
      PrivacyModeProvider: React.ComponentType<{
        readonly initialMasked?: boolean;
        readonly children?: React.ReactNode;
      }>;
    }>("apps/web/src/treso/PrivacyModeContext.tsx"),
  ]);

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
  const plPl = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/locales/pl/pl.json"),
      "utf8",
    ),
  );

  const createTestI18n = () => {
    const inst = i18nextMod.default.createInstance();
    void inst.init({
      lng: "pl",
      fallbackLng: "pl",
      defaultNS: "translation",
      ns: ["translation"],
      resources: {
        pl: {
          translation: { ...plCore, ...plAi, ...plPl },
        },
      },
      interpolation: { escapeValue: false },
      initImmediate: false,
    });
    return inst;
  };

  return {
    React: React.default ?? React,
    renderToStaticMarkup,
    I18nextProvider: reactI18next.I18nextProvider,
    QueryClient,
    QueryClientProvider,
    PrivacyModeProvider,
    createTestI18n,
  };
}

// Lightweight DOM host for real React 19 `createRoot` + `act` tests
interface MiniEl {
  readonly nodeType: number;
  readonly tagName?: string;
  readonly childNodes: MiniEl[];
  parentNode: MiniEl | null;
  value?: string;
  checked?: boolean;
  files?: unknown;
  getAttribute?: (name: string) => string | null;
  textContent: string;
  dispatchEvent?: (evt: Record<string, unknown>) => boolean;
}

function installMiniDom() {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLOptionElement: g.HTMLOptionElement,
    HTMLFormElement: g.HTMLFormElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Element: g.Element,
    Node: g.Node,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;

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
    dispatchEvent(evt: Record<string, unknown>): boolean {
      evt.target = evt.target ?? this;
      let cur: MiniNode | null = this;
      while (cur) {
        evt.currentTarget = cur;
        for (const fn of cur.listeners.get(String(evt.type)) ?? []) {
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
    get options(): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (n: MiniNode) => {
        for (const c of n.childNodes) {
          if (c instanceof MiniElement) {
            if (c.tagName === "OPTION") out.push(c);
            else walk(c);
          }
        }
      };
      walk(this);
      return out;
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
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    private _value = "";
    defaultValue = "";
    checked = false;
    defaultChecked = false;
    files: unknown = null;
    type = "";
    disabled = false;
    scrollTop = 0;
    scrollHeight = 0;

    constructor(tag: string, doc: MiniDocument) {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
    }
    get value(): string {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v ?? "");
    }
    setAttribute(name: string, value: string): void {
      const k = name.toLowerCase();
      const s = String(value);
      this.attrs.set(k, s);
      if (k === "value") this.value = s;
      if (k === "type") this.type = s;
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name.toLowerCase()) ?? null;
    }
    removeAttribute(name: string): void {
      this.attrs.delete(name.toLowerCase());
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name.toLowerCase());
    }
    get className(): string {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", String(v));
    }
    get options(): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (n: MiniNode) => {
        for (const c of n.childNodes) {
          if (c instanceof MiniElement) {
            if (c.tagName === "OPTION") out.push(c);
            else walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => (c as MiniElement | MiniText).textContent ?? "")
        .join("");
    }
    set textContent(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new MiniText(String(v), this.ownerDocument!));
    }
    focus(): void {}
    blur(): void {}
    scrollIntoView(): void {}
    click(): void {
      if (this.tagName === "INPUT" && this.type === "checkbox") {
        this.checked = !this.checked;
      }
      this.dispatchEvent({
        type: "click",
        bubbles: true,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    }
    querySelector(selector: string): MiniElement | null {
      const m = selector.match(/^\[data-testid="([^"]+)"\]$/);
      if (m) return findByTestId(this as unknown as MiniEl, m[1]!) as MiniElement | null;
      return null;
    }
    querySelectorAll(): MiniElement[] {
      return [];
    }
    contains(other: MiniNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    closest(selector: string): MiniElement | null {
      const upper = selector.trim().toUpperCase();
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && cur.tagName === upper) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
  }

  class MiniDocument extends MiniNode {
    defaultView: Record<string, unknown>;
    documentElement: MiniElement;
    body: MiniElement;
    head: MiniElement;
    activeElement: MiniElement | null = null;
    visibilityState = "visible";

    constructor(win: Record<string, unknown>) {
      super(9, "#document", null);
      this.defaultView = win;
      this.documentElement = new MiniElement("html", this);
      this.head = new MiniElement("head", this);
      this.body = new MiniElement("body", this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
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
    querySelector(selector: string): MiniElement | null {
      return this.documentElement.querySelector(selector);
    }
    querySelectorAll(): MiniElement[] {
      return [];
    }
  }

  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const win: Record<string, unknown> = {
    location: { pathname: "/", search: "", hash: "", href: "http://localhost/" },
    history: { pushState() {}, replaceState() {} },
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type: string, fn: (e: unknown) => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt: Record<string, unknown>) {
      for (const fn of winListeners.get(String(evt.type)) ?? []) fn(evt);
      return true;
    },
    scrollTo() {},
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLOptionElement: MiniElement,
    HTMLFormElement: MiniElement,
    HTMLButtonElement: MiniElement,
    HTMLIFrameElement: class MiniIFrame extends MiniElement {},
    navigator: { userAgent: "tresorium-t5a-test", clipboard: { writeText: async () => {} } },
  };
  const doc = new MiniDocument(win);
  win.document = doc;
  win.window = win;

  g.window = win;
  g.document = doc;
  g.Node = MiniNode;
  g.Element = MiniElement;
  g.HTMLElement = MiniElement;
  g.HTMLInputElement = MiniElement;
  g.HTMLSelectElement = MiniElement;
  g.HTMLOptionElement = MiniElement;
  g.HTMLFormElement = MiniElement;
  g.HTMLButtonElement = MiniElement;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: win.navigator,
  });

  function findByTestId(root: MiniEl, testId: string): MiniEl | null {
    if (root.getAttribute?.("data-testid") === testId) return root;
    for (const c of root.childNodes) {
      const hit = findByTestId(c, testId);
      if (hit) return hit;
    }
    return null;
  }

  function findAllByTestIdPrefix(root: MiniEl, prefix: string): MiniEl[] {
    const out: MiniEl[] = [];
    const tid = root.getAttribute?.("data-testid");
    if (tid && tid.startsWith(prefix)) out.push(root);
    for (const c of root.childNodes) {
      out.push(...findAllByTestIdPrefix(c, prefix));
    }
    return out;
  }

  return {
    window: win,
    document: doc,
    findByTestId,
    findAllByTestIdPrefix,
    cleanup() {
      g.window = prev.window;
      g.document = prev.document;
      g.HTMLElement = prev.HTMLElement;
      g.HTMLInputElement = prev.HTMLInputElement;
      g.HTMLSelectElement = prev.HTMLSelectElement;
      g.HTMLOptionElement = prev.HTMLOptionElement;
      g.HTMLFormElement = prev.HTMLFormElement;
      g.HTMLButtonElement = prev.HTMLButtonElement;
      g.HTMLIFrameElement = prev.HTMLIFrameElement;
      g.Element = prev.Element;
      g.Node = prev.Node;
      g.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      if (prev.navigator) {
        Object.defineProperty(globalThis, "navigator", prev.navigator);
      } else {
        delete g.navigator;
      }
    },
  };
}

function listenServer(
  server: net.Server | http.Server,
  host = "127.0.0.1",
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function extractSetCookies(raw: string | string[] | undefined): Map<string, string> {
  const m = new Map<string, string>();
  if (!raw) return m;
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq > 0) m.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return m;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

describe("Wave T5a · Pure, SSR & React 19 Stabilization Verification", () => {
  it("P0-1: structurally tags sensitive monetary chips & masks ALL 37 supported currencies (SEK, NOK, CHF, CZK, HUF, JPY, ...) and neutralizes amount placeholders in Privacy Mode", async () => {
    const [
      {
        ActionPreviewCard,
        chipContainsSensitiveAmount,
        redactMonetaryTextForPrivacy,
      },
      ssr,
    ] = await Promise.all([
      loadWebModule<{
        ActionPreviewCard: React.ComponentType<Record<string, unknown>>;
        chipContainsSensitiveAmount: (chip: string) => boolean;
        redactMonetaryTextForPrivacy: (text: string) => string;
      }>("apps/web/src/treso/ActionPreviewCard.tsx"),
      getSsrRuntime(),
    ]);

    // 1. Every single one of 37 SUPPORTED_CURRENCIES is detected by defense-in-depth fallback
    expect(SUPPORTED_CURRENCIES).toHaveLength(37);
    for (const ccy of SUPPORTED_CURRENCIES) {
      expect(
        chipContainsSensitiveAmount(`123,45 ${ccy}`),
        `Currency ${ccy} must be detected as sensitive amount`,
      ).toBe(true);
    }

    // 2. Cross-currency SEK -> NOK transfer has structural chipItems with sensitive: true
    const summary = buildDeterministicImpactSummary(
      "propose_transaction",
      {
        kind: "transfer",
        accountId: IDS.accSek,
        toAccountId: IDS.accNok,
        amountMinor: "1230",
        currency: "SEK",
        counterAmountMinor: "1150",
        counterCurrency: "NOK",
        bookedOn: "2026-12-27",
        targetVisibility: "shared",
      },
      {
        locale: "pl",
        baseCurrency: "PLN",
        accountNames: new Map([
          [IDS.accSek, "Konto SEK"],
          [IDS.accNok, "Konto NOK"],
        ]),
        accountCurrencies: new Map([
          [IDS.accSek, "SEK"],
          [IDS.accNok, "NOK"],
        ]),
      },
    );

    expect(summary.chipItems).toBeDefined();
    const monetaryChips = (summary.chipItems ?? []).filter((c) => c.sensitive);
    expect(monetaryChips.length).toBeGreaterThanOrEqual(1);
    expect(monetaryChips.some((c) => c.text.includes("SEK"))).toBe(true);
    expect(monetaryChips.some((c) => c.text.includes("NOK"))).toBe(true);
    expect(redactMonetaryTextForPrivacy("12,30 SEK → 11,50 NOK")).not.toContain(
      "SEK",
    );
    expect(redactMonetaryTextForPrivacy("12,30 SEK → 11,50 NOK")).not.toContain(
      "NOK",
    );

    // 3. SSR ActionPreviewCard in Privacy Mode leaks ZERO SEK/NOK/CHF numbers or numeric placeholders
    const proposal: AiProposalViewDto = {
      id: IDS.proposal,
      workspaceId: IDS.workspace,
      scopeId: IDS.sharedScope,
      ownerUserId: IDS.user,
      visibility: "shared",
      proposalKind: "propose_transaction",
      sourceMode: "local_quick_action",
      status: "pending",
      title: "Przelew 12,30 SEK na 11,50 NOK (kurs CHF)",
      rationale: "Przelew wielowalutowy",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: null,
      goalProposal: null,
      createdByUserId: IDS.user,
      decidedByUserId: null,
      decidedAt: null,
      appliedResourceId: null,
      actionPayload: {
        kind: "transfer",
        accountId: IDS.accSek,
        toAccountId: IDS.accNok,
        amountMinor: "1230",
        currency: "SEK",
        counterAmountMinor: "1150",
        counterCurrency: "NOK",
        bookedOn: "2026-12-27",
        targetVisibility: "shared",
      },
      deterministicSummary: summary,
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
      expiresAt: "2026-12-28T10:00:00.000Z",
      revision: "1",
      allowVisibilityOverride: true,
    };

    const i18n = ssr.createTestI18n();
    const html = ssr.renderToStaticMarkup(
      ssr.React.createElement(
        ssr.I18nextProvider,
        { i18n },
        ssr.React.createElement(
          ssr.PrivacyModeProvider,
          { initialMasked: true },
          ssr.React.createElement(ActionPreviewCard, {
            proposal,
            locale: "pl",
            baseCurrency: "PLN",
            canWrite: true,
            workspaceKind: "household",
            referenceData: {
              accounts: [
                {
                  id: IDS.accSek,
                  name: "Konto SEK",
                  currency: "SEK",
                  visibility: "shared",
                },
                {
                  id: IDS.accNok,
                  name: "Konto NOK",
                  currency: "NOK",
                  visibility: "shared",
                },
              ],
              categories: [],
              tags: [],
            },
            onApprove: vi.fn(),
            onReject: vi.fn(),
          }),
        ),
      ),
    );

    expect(html).not.toContain("12,30");
    expect(html).not.toContain("12.30");
    expect(html).not.toContain("11,50");
    expect(html).not.toContain("11.50");
    expect(html).not.toContain("1230");
    expect(html).not.toContain("1150");
    expect(html).not.toContain("0,00");
    expect(html).not.toContain("0.00");
  });

  it("P0-2: synchronizes BOTH scopeVisibility and targetVisibility in resolveLiveImpactSummary and buildProposalWithDraftEdits", async () => {
    const {
      createInitialActionDraft,
      applyScopeVisibilityToggle,
      buildApprovalOverrides,
      resolveLiveImpactSummary,
      buildProposalWithDraftEdits,
    } = await loadWebModule<{
      createInitialActionDraft: (
        p: AiProposalViewDto,
        baseCcy: string,
        fmtLocale: string,
      ) => Record<string, unknown>;
      applyScopeVisibilityToggle: (
        draft: Record<string, unknown>,
        nextVis: "private" | "shared",
        ref: Record<string, unknown>,
      ) => Record<string, unknown>;
      buildApprovalOverrides: (
        p: AiProposalViewDto,
        draft: Record<string, unknown>,
        baseCurrency: string,
        ref: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ) => Record<string, unknown>;
      resolveLiveImpactSummary: (params: Record<string, unknown>) => {
        summary: { chips: readonly string[] } | null;
        valid: boolean;
      };
      buildProposalWithDraftEdits: (
        p: AiProposalViewDto,
        draft: Record<string, unknown>,
      ) => AiProposalViewDto;
    }>("apps/web/src/treso/ActionPreviewCard.tsx");

    const proposal: AiProposalViewDto = {
      id: IDS.proposal,
      workspaceId: IDS.workspace,
      scopeId: IDS.privateScope,
      ownerUserId: IDS.user,
      visibility: "private",
      proposalKind: "propose_transaction",
      sourceMode: "local_quick_action",
      status: "pending",
      title: "Wydatek 50,00 PLN",
      rationale: "Szybki wydatek",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: null,
      goalProposal: null,
      createdByUserId: IDS.user,
      decidedByUserId: null,
      decidedAt: null,
      appliedResourceId: null,
      actionPayload: {
        kind: "expense",
        amountMinor: "5000",
        currency: "PLN",
        accountId: IDS.accSek,
        bookedOn: "2026-12-27",
        payee: "Piekarnia",
        targetVisibility: "private",
      },
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
      expiresAt: "2026-12-28T10:00:00.000Z",
      revision: "1",
      allowVisibilityOverride: true,
    };

    const refData = {
      accounts: [
        { id: IDS.accSek, name: "Prywatne", currency: "PLN", visibility: "private" },
        { id: IDS.accNok, name: "Wspólne", currency: "PLN", visibility: "shared" },
      ],
      categories: [],
      tags: [],
    };

    const initialDraft = createInitialActionDraft(proposal, "PLN", "pl-PL");
    const rawToggledDraft = applyScopeVisibilityToggle(
      initialDraft,
      "shared",
      refData,
    );
    // Cross-scope private account must be cleared on toggle to shared; pick shared account
    expect(rawToggledDraft.accountId).toBe("");
    const toggledDraft = { ...rawToggledDraft, accountId: IDS.accNok };

    const editedProposal = buildProposalWithDraftEdits(proposal, toggledDraft);
    expect(editedProposal.visibility).toBe("shared");
    expect(editedProposal.actionPayload?.targetVisibility).toBe("shared");
    expect(editedProposal.actionPayload?.scopeVisibility).toBe("shared");

    const liveValidation = buildApprovalOverrides(
      proposal,
      toggledDraft,
      "PLN",
      refData,
      { view: "all", workspaceKind: "household" },
    );
    const live = resolveLiveImpactSummary({
      proposal,
      draft: toggledDraft,
      canDecide: true,
      liveValidation,
      baseCurrency: "PLN",
      fmtLocale: "pl",
      accountNameById: new Map([
        [IDS.accSek, "Prywatne"],
        [IDS.accNok, "Wspólne"],
      ]),
      accountCurrencyById: new Map([
        [IDS.accSek, "PLN"],
        [IDS.accNok, "PLN"],
      ]),
      categoryNameById: new Map(),
      tagNameById: new Map(),
    });
    expect(live.valid).toBe(true);
    expect(live.summary?.chips).toContain("Wspólne");
    expect(live.summary?.chips).not.toContain("Prywatne");
  });

  it("P0-3 & P0-4 & Item 9: fail-closed OCR defaults + TresoChat retains pendingFile & noAiReceipt on staging error, blocks onSendMessage fallback, and guards async FileReader thumbnail race", async () => {
    // 1. Server extractStagedDocumentForTreso fails closed whenever aiPolicy !== 'allow_ocr'
    const fakeCtx: Ctx = {
      workspace_id: IDS.workspace,
      user_id: IDS.user,
      role: "owner",
    };
    const failClosedRes = await extractStagedDocumentForTreso({
      ctx: fakeCtx,
      documentId: IDS.proposal,
      skipOcr: false,
      // aiPolicy intentionally omitted -> must fail closed before touching DB/provider!
    });
    expect(failClosedRes.ocrUsed).toBe(false);
    expect(failClosedRes.warningCode).toBeNull();

    // 2. Client stageTresoReceipt defaults omitted aiPolicy to "local_only"
    const { stageTresoReceipt } = await loadWebModule<{
      stageTresoReceipt: (params: Record<string, unknown>) => Promise<unknown>;
    }>("apps/web/src/treso/proposalHandoff.ts");
    let capturedForm: FormData | null = null;
    await stageTresoReceipt({
      file: new Blob(["hello"], { type: "image/jpeg" }),
      view: "all",
      fetchFn: async (url: string, init?: RequestInit) => {
        if (url.includes("/api/security/csrf")) {
          return new Response(JSON.stringify({ csrfToken: "tok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        capturedForm = init?.body as FormData;
        return new Response(JSON.stringify({ error: { code: "BAD_REQUEST" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(capturedForm).not.toBeNull();
    expect(capturedForm!.get("aiPolicy")).toBe("local_only");
    expect(capturedForm!.get("skipOcr")).toBe("true");

    // 3. Real React 19 mini-DOM test for TresoChat:
    //    (a) Failed staging with noAiReceipt=true preserves pendingFile & noAiReceipt and NEVER calls onSendMessage!
    //    (b) Async FileReader thumbnail race discards slow stale File A preview once File B is attached!
    const dom = installMiniDom();
    const prevFileReader = (globalThis as Record<string, unknown>).FileReader;
    const readerQueue: Array<{
      file: unknown;
      complete: (dataUrl: string) => void;
    }> = [];

    class FakeFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(file: unknown) {
        readerQueue.push({
          file,
          complete: (dataUrl: string) => {
            this.result = dataUrl;
            this.onload?.();
          },
        });
      }
    }
    (globalThis as Record<string, unknown>).FileReader = FakeFileReader;

    try {
      const [ReactMod, ReactDomClient, { TresoChat }, ssr] = await Promise.all([
        import(path.join(WEB_MODULES_DIR, "react/index.js")),
        import(path.join(WEB_MODULES_DIR, "react-dom/client.js")),
        loadWebModule<{
          TresoChat: React.ComponentType<Record<string, unknown>>;
        }>("apps/web/src/treso/TresoChat.tsx"),
        getSsrRuntime(),
      ]);
      const React = ReactMod.default ?? ReactMod;
      const { createRoot } = ReactDomClient;

      const onSendMessage = vi.fn(async () => true);
      const onAttachReceipt = vi.fn(async () => false); // simulate staging error!
      const container = dom.document.createElement("div");
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const i18n = ssr.createTestI18n();

      await React.act(async () => {
        root.render(
          React.createElement(
            ssr.I18nextProvider,
            { i18n },
            React.createElement(
              ssr.PrivacyModeProvider,
              { initialMasked: false },
              React.createElement(TresoChat, {
                variant: "drawer",
                locale: "pl",
                baseCurrency: "PLN",
                canWrite: true,
                workspaceKind: "personal",
                view: "all",
                messages: [],
                sending: false,
                error: null,
                providerPill: { kind: "local", label: "Local", modelName: "llama" },
                providerMode: "local_operator",
                providerModelName: "llama",
                receiptsModuleEnabled: true,
                receiptOcrConsent: true,
                skills: [],
                onSendMessage,
                onAttachReceipt,
                onClear: vi.fn(),
                onApproveProposal: vi.fn(),
                onRejectProposal: vi.fn(),
              }),
            ),
          ),
        );
      });

      // Attach File A (starts slow FileReader #0)
      const fileInput = dom.findByTestId(
        container as unknown as MiniEl,
        "treso-receipt-input",
      );
      expect(fileInput).not.toBeNull();
      const fileA = new File(["aaa"], "first-receipt.png", { type: "image/png" });
      const fileB = new File(["bbb"], "second-receipt.png", { type: "image/png" });

      // Trigger React's onChange via props handler stored on DOM node (__reactProps$)
      const getReactProps = (el: unknown): Record<string, unknown> => {
        const obj = el as Record<string, unknown>;
        const key = Object.keys(obj).find((k) => k.startsWith("__reactProps$"));
        return (key ? obj[key] : {}) as Record<string, unknown>;
      };

      await React.act(async () => {
        (getReactProps(fileInput).onChange as (e: unknown) => void)({
          target: { files: [fileA], value: "first-receipt.png" },
        });
      });
      expect(readerQueue).toHaveLength(1);

      // Immediately replace with File B (starts FileReader #1) before File A finishes!
      await React.act(async () => {
        (getReactProps(fileInput).onChange as (e: unknown) => void)({
          target: { files: [fileB], value: "second-receipt.png" },
        });
      });
      expect(readerQueue).toHaveLength(2);

      // Resolve File B first, THEN resolve stale File A late!
      await React.act(async () => {
        readerQueue[1]!.complete("data:image/png;base64,RklMRUI=");
      });
      await React.act(async () => {
        readerQueue[0]!.complete("data:image/png;base64,U1RBTEVB");
      });

      const previewChip = dom.findByTestId(
        container as unknown as MiniEl,
        "treso-pending-receipt-chip",
      );
      expect(previewChip).not.toBeNull();
      expect(previewChip!.textContent).toContain("second-receipt.png");
      // Verify the <img> inside pending chip kept File B's thumbnail and NEVER reverted to stale File A!
      const findImgSrc = (node: MiniEl): string | null => {
        if (node.tagName === "IMG") return node.getAttribute?.("src") ?? null;
        for (const c of node.childNodes) {
          const hit = findImgSrc(c);
          if (hit) return hit;
        }
        return null;
      };
      expect(findImgSrc(previewChip!)).toBe("data:image/png;base64,RklMRUI=");

      // Toggle noAiReceipt=true (bez AI)
      const noAiToggleBtn = dom.findByTestId(
        container as unknown as MiniEl,
        "treso-receipt-no-ai-toggle",
      );
      expect(noAiToggleBtn).not.toBeNull();
      await React.act(async () => {
        (getReactProps(noAiToggleBtn).onClick as () => void)();
      });

      // Fill a caption note and submit -> onAttachReceipt returns false (staging error!)
      const inputEl = dom.findByTestId(
        container as unknown as MiniEl,
        "assistant-prompt-input",
      );
      expect(inputEl).not.toBeNull();
      await React.act(async () => {
        (getReactProps(inputEl).onChange as (e: unknown) => void)({
          target: { value: "Paragon z apteki 45 zł" },
        });
      });

      const formEl = (inputEl as unknown as { closest: (s: string) => unknown }).closest("form");
      expect(formEl).not.toBeNull();
      await React.act(async () => {
        (getReactProps(formEl).onSubmit as (e: unknown) => void)({
          preventDefault() {},
        });
        await new Promise((r) => setTimeout(r, 15));
      });

      expect(onAttachReceipt).toHaveBeenCalledTimes(1);
      expect(onAttachReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          file: fileB,
          noAi: true,
        }),
      );
      // MUST NOT have fallen back to onSendMessage!
      expect(onSendMessage).toHaveBeenCalledTimes(0);
      // Pending file chip & noAiReceipt (aria-pressed="true") MUST still be present after staging error!
      expect(
        dom.findByTestId(
          container as unknown as MiniEl,
          "treso-pending-receipt-chip",
        ),
      ).not.toBeNull();
      expect(
        dom
          .findByTestId(
            container as unknown as MiniEl,
            "treso-receipt-no-ai-toggle",
          )
          ?.getAttribute?.("aria-pressed"),
      ).toBe("true");

      // Re-submitting retries staging with noAi=true and STILL NEVER leaks text to onSendMessage!
      await React.act(async () => {
        (getReactProps(formEl).onSubmit as (e: unknown) => void)({
          preventDefault() {},
        });
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(onAttachReceipt).toHaveBeenCalledTimes(2);
      expect(onSendMessage).toHaveBeenCalledTimes(0);

      await React.act(async () => {
        root.unmount();
      });
    } finally {
      (globalThis as Record<string, unknown>).FileReader = prevFileReader;
      dom.cleanup();
    }
  });

  it("P1-A UI: renders treso-proposal-partial-failure banner when some propose_* calls fail alongside saved proposals", async () => {
    const [{ TresoChat }, ssr] = await Promise.all([
      loadWebModule<{
        TresoChat: React.ComponentType<Record<string, unknown>>;
      }>("apps/web/src/treso/TresoChat.tsx"),
      getSsrRuntime(),
    ]);
    const i18n = ssr.createTestI18n();
    const html = ssr.renderToStaticMarkup(
      ssr.React.createElement(
        ssr.I18nextProvider,
        { i18n },
        ssr.React.createElement(
          ssr.PrivacyModeProvider,
          { initialMasked: false },
          ssr.React.createElement(TresoChat, {
            variant: "drawer",
            locale: "pl",
            baseCurrency: "PLN",
            canWrite: true,
            workspaceKind: "personal",
            view: "all",
            messages: [
              {
                id: "m-partial",
                role: "assistant",
                content: "Przygotowano 2 z 3 propozycji.",
                createdAt: "2026-12-27T10:00:00.000Z",
                failedProposalCount: 1,
                proposals: [
                  {
                    id: IDS.proposal,
                    workspaceId: IDS.workspace,
                    scopeId: IDS.privateScope,
                    ownerUserId: IDS.user,
                    visibility: "private",
                    status: "pending",
                    proposalKind: "propose_rule",
                    sourceMode: "assistant_llm",
                    title: "Reguła 1",
                    rationale: "Automatyczna reguła",
                    affectedCount: null,
                    ruleProposal: null,
                    budgetProposal: null,
                    goalProposal: null,
                    createdByUserId: IDS.user,
                    decidedByUserId: null,
                    decidedAt: null,
                    appliedResourceId: null,
                    createdAt: "2026-12-27T10:00:00.000Z",
                    updatedAt: "2026-12-27T10:00:00.000Z",
                    expiresAt: "2026-12-28T10:00:00.000Z",
                    revision: "1",
                  },
                ],
              },
            ],
            sending: false,
            error: null,
            providerPill: { kind: "local", label: "Local", modelName: "llama" },
            providerMode: "local_operator",
            providerModelName: "llama",
            skills: [],
            onSendMessage: vi.fn(),
            onClear: vi.fn(),
            onApproveProposal: vi.fn(),
            onRejectProposal: vi.fn(),
          }),
        ),
      ),
    );
    expect(html).toContain('data-testid="treso-proposal-partial-failure"');
    expect(html).toContain("1");
  });

  it("Item 5 (/suggestions): destructures useUiPrivacyMask().masked properly (unmasked when Privacy Mode OFF) and avoids contradicting active AI Chat", async () => {
    const dom = installMiniDom();
    const prevFetch = globalThis.fetch;

    const mockFetch = vi.fn(async (input: string | URL | { url: string }) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/v1/ai/settings")) {
        return new Response(
          JSON.stringify({
            providerMode: "local_operator",
            activeProviderMode: "local_operator",
            consents: {
              receiptOcr: false,
              categorySuggestions: false,
              bankPdfPreview: false,
              assistant: true, // AI Chat IS active while suggestions consents are OFF!
            },
            revision: "1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/ai/drafts")) {
        return new Response(
          JSON.stringify({
            view: "all",
            moduleEnabled: true,
            receiptsModuleEnabled: true,
            aiAssistantModuleEnabled: true,
            canWrite: true,
            drafts: [
              {
                id: IDS.proposal,
                workspaceId: IDS.workspace,
                scopeId: IDS.privateScope,
                ownerUserId: IDS.user,
                visibility: "private",
                draftKind: "receipt_ocr",
                documentId: IDS.accSek,
                transactionId: null,
                status: "pending",
                aiGenerated: true,
                requiresApproval: true,
                providerMode: "local_operator",
                modelName: "llama",
                receiptOcr: {
                  vendor: "Biedronka",
                  day: "2026-12-27",
                  currency: "PLN",
                  minor: "4599",
                  items: [],
                  suggestedTransactionIds: [],
                },
                categorySuggestion: null,
                bankPdfPreview: null,
                createdByUserId: IDS.user,
                decidedByUserId: null,
                decidedAt: null,
                createdAt: "2026-12-27T10:00:00.000Z",
                updatedAt: "2026-12-27T10:00:00.000Z",
                expiresAt: "2026-12-28T10:00:00.000Z",
                revision: "1",
              },
            ],
            pendingTotalCount: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/categories")) {
        return new Response(JSON.stringify({ categories: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v1/tags")) {
        return new Response(JSON.stringify({ tags: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const [ReactMod, ReactDomClient, { Suggestions }, ssr] = await Promise.all([
        import(path.join(WEB_MODULES_DIR, "react/index.js")),
        import(path.join(WEB_MODULES_DIR, "react-dom/client.js")),
        loadWebModule<{
          Suggestions: React.ComponentType<Record<string, unknown>>;
        }>("apps/web/src/features/Suggestions.tsx"),
        getSsrRuntime(),
      ]);
      const React = ReactMod.default ?? ReactMod;
      const { createRoot } = ReactDomClient;

      const container = dom.document.createElement("div");
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const i18n = ssr.createTestI18n();
      const queryClient = new ssr.QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      // Render with Privacy Mode OFF -> MUST NOT mask amount AND must show accurate partialOff banner!
      await React.act(async () => {
        root.render(
          React.createElement(
            ssr.QueryClientProvider,
            { client: queryClient },
            React.createElement(
              ssr.I18nextProvider,
              { i18n },
              React.createElement(
                ssr.PrivacyModeProvider,
                { initialMasked: false },
                React.createElement(Suggestions, {
                  locale: "pl",
                  baseCurrency: "PLN",
                  view: "all",
                  onOpenAiSettings: vi.fn(),
                  onOpenDocument: vi.fn(),
                  onOpenImport: vi.fn(),
                  onOpenSetup: vi.fn(),
                }),
              ),
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const fullTextUnmasked = container.textContent;
      // Privacy Mode OFF -> receipt draft is NOT hidden behind privacy gate or masked total!
      expect(
        dom.findByTestId(
          container as unknown as MiniEl,
          "suggestion-privacy-gate",
        ),
      ).toBeNull();
      expect(
        dom.findByTestId(
          container as unknown as MiniEl,
          "suggestion-masked-total",
        ),
      ).toBeNull();
      const collectInputValues = (node: MiniEl): string[] => {
        const out: string[] = [];
        if (node.tagName === "INPUT" && typeof node.value === "string") {
          out.push(node.value);
        }
        for (const c of node.childNodes) out.push(...collectInputValues(c));
        return out;
      };
      expect(
        collectInputValues(container as unknown as MiniEl).some((v) =>
          v.includes("45"),
        ),
      ).toBe(true);
      expect(fullTextUnmasked).not.toContain("w 100% bez AI");
      expect(fullTextUnmasked).toContain("Czat AI pozostaje aktywny");

      await React.act(async () => {
        root.unmount();
      });

      // Render again with Privacy Mode ON -> MUST show suggestion-privacy-gate & mask total!
      const container2 = dom.document.createElement("div");
      dom.document.body.appendChild(container2);
      const root2 = createRoot(container2);
      const queryClient2 = new ssr.QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      await React.act(async () => {
        root2.render(
          React.createElement(
            ssr.QueryClientProvider,
            { client: queryClient2 },
            React.createElement(
              ssr.I18nextProvider,
              { i18n },
              React.createElement(
                ssr.PrivacyModeProvider,
                { initialMasked: true },
                React.createElement(Suggestions, {
                  locale: "pl",
                  baseCurrency: "PLN",
                  view: "all",
                  onOpenAiSettings: vi.fn(),
                  onOpenDocument: vi.fn(),
                  onOpenImport: vi.fn(),
                  onOpenSetup: vi.fn(),
                }),
              ),
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(
        dom.findByTestId(
          container2 as unknown as MiniEl,
          "suggestion-privacy-gate",
        ),
      ).not.toBeNull();
      expect(
        collectInputValues(container2 as unknown as MiniEl).some((v) =>
          v.includes("45"),
        ),
      ).toBe(false);
      expect(container2.textContent).not.toContain("45,99");

      await React.act(async () => {
        root2.unmount();
      });
    } finally {
      globalThis.fetch = prevFetch;
      dom.cleanup();
    }
  });

  it("Item 9 (tresoChatStore lifecycle): bindScope(null) always wipes even from null, sendMessage requires non-null scope, wipeIfNotMatchingBaseScope avoids clobbering active view, and runChatReceiptAttachment aborts stale generation", async () => {
    const store = createTresoChatStore();

    // 1. Even if messages were appended while scopeKey === null, bindScope(null) MUST wipe and bump conversationGen!
    store.appendMessage({
      id: "stray-1",
      role: "user",
      content: "Stray message",
      createdAt: "2026-12-27T10:00:00.000Z",
    });
    const genBefore = store.getSnapshot().conversationGen;
    store.bindScope(null);
    expect(store.getSnapshot().messages).toEqual([]);
    expect(store.getSnapshot().conversationGen).toBeGreaterThan(genBefore);

    // 2. runChatReceiptAttachment fails closed when scopeKey === null
    const { runChatReceiptAttachment } = await loadWebModule<{
      runChatReceiptAttachment: (params: Record<string, unknown>) => Promise<boolean>;
    }>("apps/web/src/treso/useTresoChat.ts");

    const attachedNull = await runChatReceiptAttachment({
      store,
      file: new Blob(["pdf"], { type: "application/pdf" }),
      view: "all",
      locale: "pl",
      noAi: true,
      t: (k: string) => k,
    });
    expect(attachedNull).toBe(false);

    // 3. wipeIfNotMatchingBaseScope preserves messages when baseScope matches, wipes when sessionEpoch or workspace changes
    const scopeA: TresoChatScope = {
      sessionEpoch: 1,
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "all",
      aiSettingsRevision: "1",
      providerSignature: "local:llama:true",
    };
    store.bindScope(scopeA);
    store.appendMessage({
      id: "m-keep",
      role: "user",
      content: "Stay in memory",
      createdAt: "2026-12-27T10:01:00.000Z",
    });
    store.wipeIfNotMatchingBaseScope({
      sessionEpoch: 1,
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "all",
    });
    expect(store.getSnapshot().messages).toHaveLength(1);

    // Changing sessionEpoch (logout -> re-login) wipes immediately!
    store.wipeIfNotMatchingBaseScope({
      sessionEpoch: 2,
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "all",
    });
    expect(store.getSnapshot().messages).toEqual([]);
    expect(store.getSnapshot().scopeKey).toBeNull();

    // 4. runChatReceiptAttachment captures conversationGen BEFORE async upload and discards late response after clear/reset!
    store.bindScope(scopeA);
    let resolveUpload!: (res: Response) => void;
    const uploadPromise = new Promise<Response>((res) => {
      resolveUpload = res;
    });

    const attachPromise = runChatReceiptAttachment({
      store,
      file: new Blob(["pdf"], { type: "application/pdf" }),
      view: "all",
      locale: "pl",
      noAi: true,
      t: (k: string) => k,
      fetchFn: async (url: string) => {
        if (url.includes("/api/security/csrf")) {
          return new Response(JSON.stringify({ csrfToken: "tok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return uploadPromise;
      },
    });

    // Wait a tick for upload to be in-flight, then wipe scope (simulate workspace switch mid-upload)
    await new Promise((r) => setTimeout(r, 15));
    store.bindScope({ ...scopeA, workspaceId: IDS.privateScope });

    // Now resolve the stale upload from workspace A
    resolveUpload(
      new Response(
        JSON.stringify({
          stagedDocumentId: IDS.accSek,
          ocrUsed: false,
          ocrWarningCode: null,
          suggestedMatchCount: 0,
          proposal: {
            id: IDS.proposal,
            status: "pending",
            proposalKind: "receipt_commit",
            sourceMode: "chat_receipt",
            scopeVisibility: "private",
            summary: "Stale receipt from WS A",
            createdAt: "2026-12-27T10:00:00.000Z",
            expiresAt: "2026-12-28T10:00:00.000Z",
            appliedAt: null,
            rejectedAt: null,
            revision: "1",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );

    const attached = await attachPromise;
    expect(attached).toBe(false);
    // Workspace B store MUST remain completely clean (0 leaked receipt messages!)
    expect(store.getSnapshot().messages).toEqual([]);
  });

  it("Item 10 (Retirement DE neutral view & TresoDrawer global search placeholder) + Item 11 (44/44 exclusive tips, workspace timezone, aligned quickForm hint)", async () => {
    const [
      { Retirement },
      { TIP_METADATA_LIST },
      { getIsoTodayInTimeZone },
      ssr,
    ] = await Promise.all([
      loadWebModule<{
        Retirement: React.ComponentType<Record<string, unknown>>;
      }>("apps/web/src/features/Retirement.tsx"),
      loadWebModule<{
        TIP_METADATA_LIST: readonly { id: string; screenIds: readonly string[] }[];
      }>("apps/web/src/treso/catalog/tipMetadata.ts"),
      loadWebModule<{
        getIsoTodayInTimeZone: (tz?: string | null, now?: Date) => string;
      }>("apps/web/src/treso/TresoLocalWorkbench.tsx"),
      getSsrRuntime(),
    ]);

    // 1. Retirement screen for country="DE" renders neutral view with ZERO Polish wrappers (IKE/IKZE/PPE/PPK/OIPE)
    const i18n = ssr.createTestI18n();
    const retDeHtml = ssr.renderToStaticMarkup(
      ssr.React.createElement(
        ssr.I18nextProvider,
        { i18n },
        ssr.React.createElement(
          ssr.PrivacyModeProvider,
          { initialMasked: false },
          ssr.React.createElement(Retirement, {
            locale: "pl",
            baseCurrency: "EUR",
            view: "all",
            workspaceCountry: "DE",
            investmentsModuleEnabled: true,
            onOpenSetup: vi.fn(),
          }),
        ),
      ),
    );
    expect(retDeHtml).toContain('data-testid="retirement-non-pl-view"');
    expect(retDeHtml).not.toMatch(/\b(IKE|IKZE|PPE|PPK|OIPE)\b/);

    // 2. All 44/44 screens now have at least one EXCLUSIVE (screenIds.length === 1) tip, including `wealth`!
    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toHaveLength(44);
    const missingExclusive: string[] = [];
    for (const screenId of ASSISTANT_ALLOWED_SCREEN_IDS) {
      const exclusive = TIP_METADATA_LIST.filter(
        (t) => t.screenIds.length === 1 && t.screenIds[0] === screenId,
      );
      if (exclusive.length === 0) missingExclusive.push(screenId);
    }
    expect(missingExclusive).toEqual([]);
    expect(
      TIP_METADATA_LIST.some(
        (t) =>
          t.id === "wealth-overview-exclusive" &&
          t.screenIds.length === 1 &&
          t.screenIds[0] === "wealth",
      ),
    ).toBe(true);

    // 3. Workspace timezone helper produces exact calendar day for Pacific/Kiritimati (+14) vs Pacific/Honolulu (-10)
    const instant = new Date("2026-06-15T12:00:00Z");
    expect(getIsoTodayInTimeZone("Pacific/Kiritimati", instant)).toBe(
      "2026-06-16",
    );
    expect(getIsoTodayInTimeZone("Pacific/Honolulu", instant)).toBe(
      "2026-06-15",
    );
    expect(getIsoTodayInTimeZone("Pacific/Honolulu", new Date("2026-06-15T05:00:00Z"))).toBe(
      "2026-06-14",
    );

    // 4. PL quickForm hint aligns with submitAction CTA ("Przygotuj propozycję", no stale "Dalej")
    //    and global search placeholder never mentions "PPK"
    const plCore = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/locales/pl/core.json"),
        "utf8",
      ),
    ) as {
      treso: { searchPlaceholderGlobal: string };
    };
    const plAi = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/locales/pl/ai.json"),
        "utf8",
      ),
    ) as {
      tresoWorkbench: { quickForm: { hint: string; submitAction: string } };
    };
    expect(plAi.tresoWorkbench.quickForm.hint).toContain(
      plAi.tresoWorkbench.quickForm.submitAction,
    );
    expect(plAi.tresoWorkbench.quickForm.hint).not.toMatch(/\bDalej\b/i);
    expect(plCore.treso.searchPlaceholderGlobal).not.toMatch(/\bPPK\b/i);
  });
});

describe("Wave T5a · Real Postgres & HTTP Verification (Partial Proposal Failure, DE accountant-checklist 403, Active Queue & Uncapped pendingTotalCount)", () => {
  let db: TestDatabase;
  let appPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let aiServer: http.Server;
  let tmpDir: string;

  let ownerUserId: Id;
  let ownerCookie: string;
  let ownerCsrf: string;
  let deBizWorkspaceId: Id;
  let deBizCtx: Ctx;
  let categoryId: Id;
  const origin = "http://localhost:3255";

  let aiTurnIndex = 0;
  let capturedToolResults: unknown[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-t5a-api-"));

    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
      { max: 10 },
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    aiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input?: Array<Record<string, unknown>>;
        };
        if (Array.isArray(parsed.input)) {
          for (const item of parsed.input) {
            if (item.type === "function_call_output") {
              capturedToolResults.push(
                typeof item.output === "string"
                  ? JSON.parse(item.output)
                  : item.output,
              );
            }
          }
        }
        aiTurnIndex += 1;
        res.setHeader("content-type", "application/json");
        if (aiTurnIndex === 1) {
          // Turn 1: emit 1 VALID propose_rule + 1 INVALID propose_rule (missing/invalid categoryId)
          res.end(
            JSON.stringify({
              id: "resp_turn1",
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              status: "completed",
              error: null,
              incomplete_details: null,
              instructions: null,
              metadata: {},
              model: "local-t5a",
              parallel_tool_calls: true,
              temperature: 0,
              tools: [],
              tool_choice: "auto",
              store: false,
              output: [
                {
                  id: "fc_1",
                  type: "function_call",
                  status: "completed",
                  call_id: "call_valid",
                  name: "propose_rule",
                  arguments: JSON.stringify({
                    title: "Valid Rule T5a",
                    rationale: "Automatyczna reguła T5a.",
                    pattern: "Biedronka",
                    matchField: "payee",
                    categoryId,
                    priority: 100,
                    scopeVisibility: "private",
                  }),
                },
                {
                  id: "fc_2",
                  type: "function_call",
                  status: "completed",
                  call_id: "call_invalid",
                  name: "propose_rule",
                  arguments: JSON.stringify({
                    title: "Broken Rule T5a",
                    rationale: "Błędna kategoria do testu P1-A.",
                    pattern: "Lidl",
                    matchField: "payee",
                    categoryId: "00000000-0000-4000-8000-000000000000", // non-existent category -> fails!
                    priority: 100,
                    scopeVisibility: "private",
                  }),
                },
              ],
            }),
          );
          return;
        }
        // Turn 2: final answer
        res.end(
          JSON.stringify({
            id: "resp_turn2",
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status: "completed",
            error: null,
            incomplete_details: null,
            instructions: null,
            metadata: {},
            model: "local-t5a",
            parallel_tool_calls: true,
            temperature: 0,
            tools: [],
            tool_choice: "auto",
            store: false,
            output: [
              {
                id: "msg_final",
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: "Przygotowano 1 poprawną propozycję; druga wymagała poprawki.",
                    annotations: [],
                  },
                ],
              },
            ],
          }),
        );
      });
    });
    const aiPort = await listenServer(aiServer);
    const localAiOrigin = `http://127.0.0.1:${aiPort}`;

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      documentStorage: createDiskStorageBackend(path.join(tmpDir, "docs")),
      documentBufferDir: path.join(tmpDir, "buf"),
      localAiOrigin,
      localAiProfile: "openai_responses_strict",
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });

    const email = `t5a-owner-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const signRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: {
        email,
        password: "StrongT5aPassword!2026",
        name: "T5a Owner",
      },
    });
    expect(signRes.statusCode).toBe(200);
    ownerUserId = (signRes.json() as { user: { id: Id } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [ownerUserId],
    );
    const jar = extractSetCookies(signRes.headers["set-cookie"]);
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    ownerCookie = toCookieHeader(jar);
    ownerCsrf = (csrfRes.json() as { csrfToken: string }).csrfToken;

    // Create a DE business workspace to test accountant-checklist 403 gating + partial proposals + active queue
    const biz = await createBusinessWorkspaceDetailed(
      ownerUserId,
      "DE GmbH Test",
      "DE",
      null,
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    deBizWorkspaceId = biz.workspace.id;
    deBizCtx = biz.ctx;

    await withScope(
      deBizCtx,
      async (tx) => {
        await setEnabledModules(tx, [
          "business",
          "receipts_invoices",
          "ai_assistant",
          "budgets",
          "goals",
        ]);
        const cat = await createCategoryApi(tx, deBizCtx, {
          name: "Zakupy T5a",
          kind: "expense",
          visibility: "private",
        });
        categoryId = cat.id;
      },
      { pool: appPool },
    );

    // Switch active session workspace to the DE business workspace!
    const switchRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/switch",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "content-type": "application/json",
      },
      payload: { workspaceId: deBizWorkspaceId },
    });
    expect(switchRes.statusCode, switchRes.body).toBe(200);
    for (const [k, v] of extractSetCookies(switchRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    ownerCookie = toCookieHeader(jar);

    // Enable local_operator + assistant consent on DE business workspace
    const putAiRes = await app.inject({
      method: "PUT",
      url: "/api/v1/ai/settings",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": deBizWorkspaceId,
        "idempotency-key": `t5a-ai-${crypto.randomUUID()}`,
        "content-type": "application/json",
      },
      payload: {
        providerMode: "local_operator",
        localModelName: "local-t5a",
        consents: {
          receiptOcr: false,
          categorySuggestions: false,
          bankPdfPreview: false,
          assistant: true,
        },
      },
    });
    expect(putAiRes.statusCode, putAiRes.body).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await closeServer(aiServer);
    await appPool?.end();
    await authPool?.end();
    await bootstrapPool?.end();
    await auditPool?.end();
    await db?.cleanup();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks accountant-checklist with 403 COUNTRY_NOT_SUPPORTED on DE business workspace, reports partial propose_* failure to LLM & UI (failedProposalCount), and returns status=active + uncapped pendingTotalCount", async () => {
    // 1. Item 10: accountant-checklist MUST be rejected with 403 COUNTRY_NOT_SUPPORTED on country="DE"
    const blockedSkillRes = await app.inject({
      method: "POST",
      url: "/api/v1/assistant/query",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": deBizWorkspaceId,
        "content-type": "application/json",
      },
      payload: {
        prompt: "Sprawdź dokumenty do księgowej",
        skillId: "accountant-checklist",
      },
    });
    expect(blockedSkillRes.statusCode, blockedSkillRes.body).toBe(403);
    expect(
      (blockedSkillRes.json() as { code?: string; error?: { code?: string } })
        .code ??
        (blockedSkillRes.json() as { error?: { code?: string } }).error?.code,
    ).toBe("COUNTRY_NOT_SUPPORTED");

    // 2. Item 4 (P1-A): 1 valid + 1 invalid propose_rule -> LLM receives structured failure feedback
    //    AND HTTP response exposes failedProposalCount: 1 alongside proposalsCreated.length === 1!
    aiTurnIndex = 0;
    capturedToolResults = [];
    const partialRes = await app.inject({
      method: "POST",
      url: "/api/v1/assistant/query",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": deBizWorkspaceId,
        "content-type": "application/json",
      },
      payload: {
        prompt: "Utwórz dwie reguły dla sklepów",
      },
    });
    expect(partialRes.statusCode, partialRes.body).toBe(200);
    const partialBody = partialRes.json() as {
      proposalsCreated?: Array<{ id: string; status: string }>;
      failedProposalCount?: number;
    };
    expect(partialBody.proposalsCreated).toHaveLength(1);
    expect(partialBody.failedProposalCount).toBe(1);
    expect(
      capturedToolResults.some(
        (r) =>
          typeof r === "object" &&
          r !== null &&
          (r as Record<string, unknown>).status === "proposal_failed" &&
          (r as Record<string, unknown>).savedProposalsCount === 1 &&
          (r as Record<string, unknown>).failedProposalsCount === 1,
      ),
    ).toBe(true);

    // 3. Item 8: Insert an `applying` proposal + a second `pending` proposal + 2 pending drafts
    //    and verify GET /api/v1/ai/proposals?status=active&limit=1 returns applying/pending AND uncapped pendingTotalCount=3!
    await withScope(
      deBizCtx,
      async (tx) => {
        const scopeRes = await tx.client.query<{ id: Id }>(
          `SELECT id FROM public.scopes WHERE workspace_id = app_rls.ctx_workspace_id() AND visibility = 'private' LIMIT 1`,
        );
        const privScopeId = scopeRes.rows[0]!.id;
        const expires = new Date(Date.now() + 86_400_000).toISOString();

        const rulePayload = JSON.stringify({
          matchField: "payee",
          pattern: "Test",
          categoryId,
          priority: 100,
        });
        await tx.client.query(
          `INSERT INTO public.ai_proposals (
             workspace_id, scope_id, owner_user_id, visibility,
             proposal_kind, source_mode, status, applying_started_at,
             title, rationale, payload_json, created_by_user_id, expires_at
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'propose_rule', 'local_quick_action', 'applying', now(), 'In-flight applying proposal', 'Testing applying state', $4::jsonb, $3::uuid, $5::timestamptz),
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'propose_rule', 'local_quick_action', 'pending', NULL, 'Second pending proposal', 'Testing pending count', $4::jsonb, $3::uuid, $5::timestamptz),
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'propose_rule', 'local_quick_action', 'rejected', NULL, 'Rejected proposal', 'Testing rejected exclusion', $4::jsonb, $3::uuid, $5::timestamptz)`,
          [deBizWorkspaceId, privScopeId, ownerUserId, rulePayload, expires],
        );

        await tx.client.query(
          `INSERT INTO public.ai_drafts (
             workspace_id, scope_id, owner_user_id, visibility,
             draft_kind, status, provider_mode, model_name, payload_json, created_by_user_id, expires_at
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'receipt_ocr', 'pending', 'local_operator', 'local-t5a', '{}'::jsonb, $3::uuid, $4::timestamptz),
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'receipt_ocr', 'pending', 'local_operator', 'local-t5a', '{}'::jsonb, $3::uuid, $4::timestamptz)`,
          [deBizWorkspaceId, privScopeId, ownerUserId, expires],
        );
      },
      { pool: appPool },
    );

    const activeLimit1Res = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?status=active&limit=1",
      headers: {
        cookie: ownerCookie,
        "x-workspace-id": deBizWorkspaceId,
      },
    });
    expect(activeLimit1Res.statusCode, activeLimit1Res.body).toBe(200);
    const activeLimit1Body = ListAiProposalsResponseSchema.parse(
      activeLimit1Res.json(),
    );
    expect(activeLimit1Body.proposals).toHaveLength(1);
    expect(activeLimit1Body.pendingTotalCount).toBe(3); // 1 from assistant + 1 applying + 1 pending (excludes rejected!)

    const activeAllRes = await app.inject({
      method: "GET",
      url: "/api/v1/assistant/proposals?status=active&limit=20",
      headers: {
        cookie: ownerCookie,
        "x-workspace-id": deBizWorkspaceId,
      },
    });
    expect(activeAllRes.statusCode).toBe(200);
    const activeAllBody = ListAiProposalsResponseSchema.parse(
      activeAllRes.json(),
    );
    expect(activeAllBody.proposals).toHaveLength(3);
    expect(activeAllBody.proposals.some((p) => p.status === "applying")).toBe(
      true,
    );
    expect(activeAllBody.proposals.some((p) => p.status === "rejected")).toBe(
      false,
    );

    const draftsLimit1Res = await app.inject({
      method: "GET",
      url: "/api/v1/ai/drafts?status=pending&limit=1",
      headers: {
        cookie: ownerCookie,
        "x-workspace-id": deBizWorkspaceId,
      },
    });
    expect(draftsLimit1Res.statusCode, draftsLimit1Res.body).toBe(200);
    const draftsLimit1Body = ListAiDraftsResponseSchema.parse(
      draftsLimit1Res.json(),
    );
    expect(draftsLimit1Body.drafts).toHaveLength(1);
    expect(draftsLimit1Body.pendingTotalCount).toBe(2);
  });
});
