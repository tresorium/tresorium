import type { QueryClient } from "@tanstack/react-query";
import {
  formatMinorDecimal,
  isRegisteredProposalKind,
  type ReadonlyAiToolName,
  type RegisteredProposalKind,
  TRESO_ACTION_UI_METADATA,
  type View,
  type Visibility,
} from "@tresorium/core";
import { queryClient } from "../queryClient.js";
import {
  type AiProposalViewDto,
  type ReceiptMatchCandidateViewDto,
  sharedTresoChatStore,
} from "./tresoChatStore.js";

export interface RuleProposalPrefill {
  readonly proposalId: string;
  readonly name: string;
  readonly priority: number;
  readonly visibility: Visibility;
  readonly categoryId: string;
  readonly filterPayee: string;
  readonly filterTitle: string;
  readonly filterRegex: string;
  readonly filterRegexField: "payee" | "title" | "both";
}

export interface BudgetProposalPrefill {
  readonly proposalId: string;
  readonly name: string;
  readonly visibility: Visibility;
  readonly limitDecimal: string;
  readonly startsOn: string;
  readonly categoryId: string;
}

export interface GoalProposalPrefill {
  readonly proposalId: string;
  readonly name: string;
  readonly visibility: Visibility;
  readonly targetDecimal: string;
  readonly currency: string;
  readonly targetOn: string;
  readonly notes: string;
}

export interface ProposalActionResult {
  readonly ok: boolean;
  readonly proposal?: AiProposalViewDto;
  readonly appliedResourceId?: string | null;
  readonly appliedResourceKind?: string | null;
  readonly appliedSummary?: Readonly<Record<string, unknown>> | null;
  readonly errorCode?: string | null;
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number | null;
}

export type TresoCommandApiResult =
  | {
      readonly ok: true;
      readonly data:
        | { readonly kind: "proposal"; readonly proposal: AiProposalViewDto }
        | {
            readonly kind: "report";
            readonly toolName: ReadonlyAiToolName;
            readonly view: View;
            readonly result: Readonly<Record<string, unknown>>;
          }
        | {
            readonly kind: "ambiguous";
            readonly suggestedQuickActions: readonly string[];
            readonly messageCode: string;
          };
    }
  | {
      readonly ok: false;
      readonly errorCode: string | null;
      readonly statusCode?: number;
      readonly retryAfterSeconds?: number | null;
    };

export type TresoReportApiResult =
  | {
      readonly ok: true;
      readonly toolName: ReadonlyAiToolName;
      readonly view: View;
      readonly result: Readonly<Record<string, unknown>>;
    }
  | {
      readonly ok: false;
      readonly errorCode: string | null;
      readonly statusCode?: number;
    };

export interface TresoReceiptStageApiData {
  readonly proposal: AiProposalViewDto;
  readonly stagedDocumentId: string;
  readonly document?: {
    readonly id: string;
    readonly mimeType: string;
    readonly originalFilename: string | null;
    readonly visibility: Visibility;
  };
  readonly candidates?: readonly ReceiptMatchCandidateViewDto[];
  readonly ocrUsed: boolean;
  readonly ocrWarningCode: string | null;
  readonly suggestedMatchCount: number;
}

export type TresoReceiptStageApiResult =
  | { readonly ok: true; readonly data: TresoReceiptStageApiData }
  | {
      readonly ok: false;
      readonly errorCode: string | null;
      readonly statusCode?: number;
      readonly retryAfterSeconds?: number | null;
    };

export type StagedDocumentPreviewResult =
  | { readonly kind: "image"; readonly dataUrl: string }
  | { readonly kind: "pdf"; readonly dataUrl: null }
  | { readonly kind: "unavailable"; readonly dataUrl: null };

function escapeRe2Literal(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstDayOfCurrentMonth(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchCsrfToken(
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchFn("/api/security/csrf", {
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

async function parseErrorDetails(res: Response): Promise<{
  readonly errorCode: string | null;
  readonly retryAfterSeconds: number | null;
}> {
  let retryAfterSeconds: number | null = null;
  const retryHeader = res.headers.get("retry-after");
  if (retryHeader) {
    const parsedHeader = Number.parseInt(retryHeader.trim(), 10);
    if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
      retryAfterSeconds = parsedHeader;
    }
  }
  try {
    const json = (await res.json()) as {
      code?: unknown;
      error?: unknown;
      retryAfterSeconds?: unknown;
      details?: { retryAfterSeconds?: unknown };
    };
    const bodyRetry =
      typeof json.retryAfterSeconds === "number"
        ? json.retryAfterSeconds
        : typeof json.details?.retryAfterSeconds === "number"
          ? json.details.retryAfterSeconds
          : null;
    if (bodyRetry !== null && Number.isFinite(bodyRetry) && bodyRetry > 0) {
      retryAfterSeconds = Math.ceil(bodyRetry);
    }
    const errorCode =
      typeof json.code === "string" && json.code.length > 0
        ? json.code
        : typeof json.error === "string" && json.error.length > 0
          ? json.error
          : null;
    return { errorCode, retryAfterSeconds };
  } catch {
    return { errorCode: null, retryAfterSeconds };
  }
}

export function resolveProposalEditorRoute(
  proposalKind: AiProposalViewDto["proposalKind"],
): string {
  if (isRegisteredProposalKind(proposalKind)) {
    return TRESO_ACTION_UI_METADATA[proposalKind].reviewPath;
  }
  return "/transactions";
}

export function buildRulePrefillFromProposal(
  proposal: AiProposalViewDto,
): RuleProposalPrefill | null {
  if (proposal.proposalKind !== "propose_rule" || !proposal.ruleProposal) {
    return null;
  }
  const rule = proposal.ruleProposal;
  const trimmedPattern = rule.pattern.trim();
  return {
    proposalId: proposal.id,
    name: proposal.title.trim().slice(0, 120),
    priority: rule.priority,
    visibility: rule.scopeVisibility,
    categoryId: rule.categoryId,
    filterPayee: rule.matchField === "payee" ? trimmedPattern : "",
    filterTitle: rule.matchField === "title" ? trimmedPattern : "",
    filterRegex:
      rule.matchField === "both" ? escapeRe2Literal(trimmedPattern) : "",
    filterRegexField: "both",
  };
}

export function buildBudgetPrefillFromProposal(
  proposal: AiProposalViewDto,
  baseCurrency: string,
): BudgetProposalPrefill | null {
  if (proposal.proposalKind !== "propose_budget" || !proposal.budgetProposal) {
    return null;
  }
  const budget = proposal.budgetProposal;
  const ccy = budget.currency || baseCurrency;
  let limitDecimal = "0.00";
  try {
    limitDecimal = formatMinorDecimal(BigInt(budget.limitMinor), ccy);
  } catch {
    limitDecimal = "0.00";
  }
  return {
    proposalId: proposal.id,
    name: proposal.title.trim().slice(0, 120),
    visibility: budget.scopeVisibility,
    limitDecimal,
    startsOn: budget.month
      ? `${budget.month}-01`
      : firstDayOfCurrentMonth(),
    categoryId: budget.categoryId,
  };
}

export function buildGoalPrefillFromProposal(
  proposal: AiProposalViewDto,
  baseCurrency: string,
): GoalProposalPrefill | null {
  if (proposal.proposalKind !== "propose_goal" || !proposal.goalProposal) {
    return null;
  }
  const goal = proposal.goalProposal;
  const ccy = goal.currency || baseCurrency;
  let targetDecimal = "0.00";
  try {
    targetDecimal = formatMinorDecimal(BigInt(goal.targetMinor), ccy);
  } catch {
    targetDecimal = "0.00";
  }
  return {
    proposalId: proposal.id,
    name: (goal.name.trim() || proposal.title.trim()).slice(0, 120),
    visibility: goal.scopeVisibility,
    targetDecimal,
    currency: ccy,
    targetOn: goal.targetOn ?? "",
    notes: goal.notes ?? "",
  };
}

export async function invalidateProposalDomainCaches(
  proposalKind: AiProposalViewDto["proposalKind"],
  client: QueryClient = queryClient,
): Promise<void> {
  const tokenSet = new Set<string>(["dashboard", "proposals", "assistantProposals"]);
  if (isRegisteredProposalKind(proposalKind)) {
    for (const token of TRESO_ACTION_UI_METADATA[proposalKind].invalidationTokens) {
      tokenSet.add(token);
    }
  }
  if (proposalKind === "propose_rule") {
    tokenSet.add("categories");
  } else if (proposalKind === "propose_goal") {
    tokenSet.add("wealth");
  }
  const domainTokens = [...tokenSet];

  await client.invalidateQueries({
    predicate: (query) =>
      query.queryKey.some(
        (segment) =>
          typeof segment === "string" &&
          domainTokens.some((tok) => segment.includes(tok)),
      ),
  });
}

export async function approveProposalAndInvalidate(
  proposal: AiProposalViewDto,
  options: {
    readonly view?: View;
    readonly overrides?: Readonly<Record<string, unknown>>;
    readonly fetchFn?: typeof fetch;
    readonly client?: QueryClient;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ProposalActionResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const client = options.client ?? queryClient;

  try {
    const csrfToken = await fetchCsrfToken(fetchFn, options.signal);
    const isThreePhaseRefresh =
      proposal.proposalKind === "propose_refresh_free_quotes";

    const url = isThreePhaseRefresh
      ? `/api/v1/treso/proposals/${encodeURIComponent(proposal.id)}/apply-refresh`
      : `/api/v1/assistant/proposals/${encodeURIComponent(proposal.id)}/approve`;

    const hasOverrides =
      !isThreePhaseRefresh &&
      options.overrides !== undefined &&
      Object.keys(options.overrides).length > 0;

    const payloadBody = isThreePhaseRefresh
      ? {}
      : {
          ...(options.view ? { view: options.view } : {}),
          ...(hasOverrides ? { overrides: options.overrides } : {}),
        };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-csrf-token": csrfToken,
    };
    if (!isThreePhaseRefresh) {
      headers["idempotency-key"] = createIdempotencyKey("treso-proposal-approve");
    }

    const res = await fetchFn(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      ...(options.signal ? { signal: options.signal } : {}),
      headers,
      body: JSON.stringify(payloadBody),
    });

    if (!res.ok) {
      const { errorCode, retryAfterSeconds } = await parseErrorDetails(res);
      return {
        ok: false,
        statusCode: res.status,
        errorCode,
        retryAfterSeconds,
      };
    }

    const json = (await res.json()) as {
      proposal: AiProposalViewDto;
      appliedResourceId?: string | null;
      appliedResourceKind?: string | null;
      appliedSummary?: Readonly<Record<string, unknown>> | null;
    };
    sharedTresoChatStore.updateProposal(json.proposal);
    await invalidateProposalDomainCaches(proposal.proposalKind, client);
    return {
      ok: true,
      proposal: json.proposal,
      appliedResourceId:
        json.appliedResourceId ?? json.proposal.appliedResourceId,
      appliedResourceKind:
        json.appliedResourceKind ?? json.proposal.appliedResourceKind ?? null,
      appliedSummary:
        json.appliedSummary ?? json.proposal.appliedSummary ?? null,
    };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

export async function rejectProposalAction(
  proposal: AiProposalViewDto,
  options: {
    readonly fetchFn?: typeof fetch;
    readonly client?: QueryClient;
    readonly signal?: AbortSignal;
  } = {},
): Promise<ProposalActionResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const client = options.client ?? queryClient;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, options.signal);
    const res = await fetchFn(
      `/api/v1/assistant/proposals/${encodeURIComponent(proposal.id)}/reject`,
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("treso-proposal-reject"),
        },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      const { errorCode, retryAfterSeconds } = await parseErrorDetails(res);
      return {
        ok: false,
        statusCode: res.status,
        errorCode,
        retryAfterSeconds,
      };
    }
    const json = (await res.json()) as { proposal: AiProposalViewDto };
    sharedTresoChatStore.updateProposal(json.proposal);
    await client.invalidateQueries({
      predicate: (query) =>
        query.queryKey.some(
          (seg) =>
            typeof seg === "string" &&
            (seg.includes("assistantProposals") || seg.includes("proposals")),
        ),
    });
    return { ok: true, proposal: json.proposal };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

/**
 * After a user clicks [Edit] on an AI proposal and saves the edited Rule/Budget/Goal
 * through the standard domain editor, mark the raw pending `ai_proposals` row rejected/superseded
 * via `/reject` so `ai_proposals` stays strictly immutable on the backend.
 */
export async function supersedeProposalAfterManualSave(
  proposalId: string,
  options: {
    readonly proposalKind?: AiProposalViewDto["proposalKind"];
    readonly fetchFn?: typeof fetch;
    readonly client?: QueryClient;
  } = {},
): Promise<boolean> {
  const fetchFn = options.fetchFn ?? fetch;
  const client = options.client ?? queryClient;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn);
    const res = await fetchFn(
      `/api/v1/assistant/proposals/${encodeURIComponent(proposalId)}/reject`,
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
          "idempotency-key": createIdempotencyKey("treso-proposal-supersede"),
        },
        body: JSON.stringify({}),
      },
    );
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as {
        proposal?: AiProposalViewDto;
      } | null;
      if (json?.proposal) {
        sharedTresoChatStore.updateProposal(json.proposal);
      }
      if (options.proposalKind) {
        await invalidateProposalDomainCaches(options.proposalKind, client);
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// =============================================================================
// Mode A Local Workbench & CSP-Safe Receipt Staging Helpers (Zero LLM Required)
// =============================================================================

export async function executeTresoCommand(params: {
  readonly text: string;
  readonly view: View;
  readonly scopeVisibility?: Visibility;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<TresoCommandApiResult> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, params.signal);
    const res = await fetchFn("/api/v1/treso/command", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      ...(params.signal ? { signal: params.signal } : {}),
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({
        text: params.text.trim(),
        view: params.view,
        ...(params.scopeVisibility
          ? { scopeVisibility: params.scopeVisibility }
          : {}),
      }),
    });
    if (!res.ok) {
      const { errorCode, retryAfterSeconds } = await parseErrorDetails(res);
      return {
        ok: false,
        statusCode: res.status,
        errorCode,
        retryAfterSeconds,
      };
    }
    const data = (await res.json()) as Extract<
      TresoCommandApiResult,
      { ok: true }
    >["data"];
    return { ok: true, data };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

export async function createTresoLocalProposal(params: {
  readonly proposalKind: RegisteredProposalKind;
  readonly args: Readonly<Record<string, unknown>>;
  readonly view: View;
  readonly sourceMode?: "local_quick_action" | "local_command";
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<ProposalActionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, params.signal);
    const res = await fetchFn("/api/v1/treso/proposals", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      ...(params.signal ? { signal: params.signal } : {}),
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
        "idempotency-key": createIdempotencyKey("treso-local-proposal"),
      },
      body: JSON.stringify({
        proposalKind: params.proposalKind,
        args: params.args,
        view: params.view,
        sourceMode: params.sourceMode ?? "local_quick_action",
      }),
    });
    if (!res.ok) {
      const { errorCode, retryAfterSeconds } = await parseErrorDetails(res);
      return {
        ok: false,
        statusCode: res.status,
        errorCode,
        retryAfterSeconds,
      };
    }
    const json = (await res.json()) as { proposal: AiProposalViewDto };
    return { ok: true, proposal: json.proposal };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

export async function executeTresoReport(params: {
  readonly toolName: ReadonlyAiToolName;
  readonly view: View;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<TresoReportApiResult> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, params.signal);
    const res = await fetchFn(
      `/api/v1/treso/report/${encodeURIComponent(params.toolName)}`,
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        ...(params.signal ? { signal: params.signal } : {}),
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          view: params.view,
          ...(params.args ? { args: params.args } : {}),
        }),
      },
    );
    if (!res.ok) {
      const { errorCode } = await parseErrorDetails(res);
      return { ok: false, statusCode: res.status, errorCode };
    }
    const json = (await res.json()) as {
      toolName: ReadonlyAiToolName;
      view: View;
      result: Readonly<Record<string, unknown>>;
    };
    return {
      ok: true,
      toolName: json.toolName,
      view: json.view,
      result: json.result,
    };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

export async function stageTresoReceipt(params: {
  readonly file: File;
  readonly view: View;
  readonly visibility?: Visibility;
  readonly noAi?: boolean;
  readonly aiPolicy?: "local_only" | "allow_ocr";
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<TresoReceiptStageApiResult> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, params.signal);
    const formData = new FormData();
    formData.append("view", params.view);
    if (params.visibility) {
      formData.append("visibility", params.visibility);
    }
    const effectiveAiPolicy: "local_only" | "allow_ocr" =
      params.noAi === true
        ? "local_only"
        : params.aiPolicy ?? "local_only";
    formData.append("aiPolicy", effectiveAiPolicy);
    if (params.noAi || effectiveAiPolicy === "local_only") {
      formData.append("noAi", "true");
      formData.append("skipOcr", "true");
    }
    formData.append("file", params.file, params.file.name || "receipt");

    const res = await fetchFn("/api/v1/treso/receipt-stage", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      ...(params.signal ? { signal: params.signal } : {}),
      headers: {
        "x-csrf-token": csrfToken,
      },
      body: formData,
    });
    if (!res.ok) {
      const { errorCode, retryAfterSeconds } = await parseErrorDetails(res);
      return {
        ok: false,
        statusCode: res.status,
        errorCode,
        retryAfterSeconds,
      };
    }
    const data = (await res.json()) as TresoReceiptStageApiData;
    return { ok: true, data };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR" };
  }
}

interface BrowserFileReaderLike {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(blob: Blob): void;
}

/**
 * Strictly CSP-safe image preview converter: reads a File or Blob into a `data:` URL
 * via `FileReader.readAsDataURL` (strictly `img-src 'self' data:` compliant).
 */
export function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const FileReaderCtor = (
      globalThis as unknown as {
        readonly FileReader?: new () => BrowserFileReaderLike;
      }
    ).FileReader;
    if (typeof FileReaderCtor !== "function") {
      reject(new Error("FILE_READER_UNAVAILABLE"));
      return;
    }
    const reader = new FileReaderCtor();
    reader.onload = () => {
      if (
        typeof reader.result === "string" &&
        reader.result.startsWith("data:")
      ) {
        resolve(reader.result);
      } else {
        reject(new Error("INVALID_DATA_URL"));
      }
    };
    reader.onerror = () => reject(new Error("DATA_URL_READ_FAILED"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Fetches an authenticated same-origin document download ticket + binary stream
 * for a persisted staged receipt and converts image responses into a CSP-safe
 * `data:` URL (or returns `{ kind: "pdf" }` for PDF files).
 */
export async function fetchStagedDocumentDataUrl(
  documentId: string,
  options: {
    readonly fetchFn?: typeof fetch;
    readonly signal?: AbortSignal;
  } = {},
): Promise<StagedDocumentPreviewResult> {
  const fetchFn = options.fetchFn ?? fetch;
  try {
    const csrfToken = await fetchCsrfToken(fetchFn, options.signal);
    const ticketRes = await fetchFn(
      `/api/v1/documents/${encodeURIComponent(documentId)}/ticket`,
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
        headers: {
          "x-csrf-token": csrfToken,
        },
      },
    );
    if (!ticketRes.ok) {
      return { kind: "unavailable", dataUrl: null };
    }
    const ticketJson = (await ticketRes.json()) as { ticket?: string };
    if (!ticketJson.ticket) {
      return { kind: "unavailable", dataUrl: null };
    }

    const dlRes = await fetchFn(
      `/api/v1/documents/${encodeURIComponent(documentId)}/download`,
      {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
        headers: {
          "x-download-ticket": ticketJson.ticket,
        },
      },
    );
    if (!dlRes.ok) {
      return { kind: "unavailable", dataUrl: null };
    }

    const contentType = (dlRes.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("application/pdf")) {
      return { kind: "pdf", dataUrl: null };
    }
    if (!contentType.startsWith("image/")) {
      return { kind: "unavailable", dataUrl: null };
    }

    const blob = await dlRes.blob();
    const dataUrl = await readBlobAsDataUrl(blob);
    if (!dataUrl.startsWith("data:image/")) {
      return { kind: "unavailable", dataUrl: null };
    }
    return { kind: "image", dataUrl };
  } catch {
    return { kind: "unavailable", dataUrl: null };
  }
}
