import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertIsoDay,
  assertPgBigInt,
  assertValidRatio,
  type Day,
  DomainError,
  type Grid,
  type Instant,
  isUuid,
  type MacroObservationKind,
  type MacroProvider,
  NotFoundError,
  type Observation,
  type Ratio,
  roundRatio,
  ValidationError,
} from "@tresorium/core";
import { parseCsvGridSync, readGrid } from "@tresorium/imports";
import {
  asXmlArray,
  decodePredefinedXmlEntities,
  decodeXmlBytes,
  getXmlAttr,
  isXmlRecord,
  parsePreflightedXml,
  preflightXml,
} from "@tresorium/imports/xml";
import { type Dispatcher, request as undiciRequest } from "undici";

export const GUS_CPI_PUBLICATION_URL =
  "https://stat.gov.pl/obszary-tematyczne/ceny-handel/wskazniki-cen/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-pot-inflacja-/miesieczne-wskazniki-cen-towarow-i-uslug-konsumpcyjnych-od-1982-roku/" as const;

export const NBP_INTEREST_RATES_XML_URL =
  "https://static.nbp.pl/dane/stopy/stopy_procentowe.xml" as const;

export const GUS_CPI_SOURCE = "gus:cpi" as const;
export const NBP_REF_SOURCE = "nbp:ref" as const;
export const MANUAL_SCOPE_OVERRIDE_SOURCE = "manual:scope_override" as const;

const GUS_VARIABLE_NAME =
  "Wskaźnik cen towarów i usług konsumpcyjnych" as const;
const GUS_TERRITORY_POLAND = "Polska" as const;
const GUS_YOY_PRESENTATION =
  "Analogiczny miesiąc poprzedniego roku = 100" as const;

const GUS_REQUIRED_UPSTREAM_HEADERS = [
  "nazwa zmiennej",
  "jednostka terytorialna",
  "sposób prezentacji",
  "rok",
  "miesiąc",
  "wartość",
] as const;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const STRICT_DECIMAL_RE = /^(\d+)(?:[.,](\d+))?$/;
const STRICT_PERIOD_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DANGEROUS_URI_SCHEME_RE = /^(?:javascript|data|vbscript|file):/i;

export interface MacroHttpResponse {
  readonly status: number;
  readonly bytes: Uint8Array;
}

export type MacroFetch = (
  url: string,
  options?: {
    readonly accept?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<MacroHttpResponse>;

export interface MacroProvenance {
  readonly source: string;
  readonly origin: "live" | "repo_snapshot";
  readonly sourceUrl: string;
  readonly discoveredUrl?: string;
  readonly repoFile: string;
  readonly repoSha256: string;
  readonly snapshotVerifiedAt: Day;
  readonly fallbackUsed: boolean;
  readonly fallbackReason: string | null;
}

export interface MacroRunResult {
  readonly asOf: Day;
  readonly observations: readonly Observation[];
  readonly provenance: MacroProvenance;
}

export interface SourcesDatasetMetadata {
  readonly file: string;
  readonly seriesKind: string;
  readonly source: string;
  readonly sha256: string;
  readonly schemaVersion: string;
  readonly verifiedAt: Day;
  readonly officialPageUrl: string;
  readonly sourceUrl: string;
  readonly archiveUrl?: string;
  readonly allowedHosts: readonly string[];
  readonly confirmedHeaderContract: Readonly<Record<string, unknown>>;
}

export interface PlMacroSourcesManifest {
  readonly country: "PL";
  readonly schemaVersion: string;
  readonly verifiedAt: Day;
  readonly datasets: {
    readonly cpi: SourcesDatasetMetadata;
    readonly reference: SourcesDatasetMetadata;
  };
}

export interface VerifiedRepoMacroSnapshot {
  readonly dataDir: string;
  readonly sources: PlMacroSourcesManifest;
  readonly cpiObservations: readonly Observation[];
  readonly referenceObservations: readonly Observation[];
  readonly cpiSha256: string;
  readonly referenceSha256: string;
}

export interface ParseGusCpiOptions {
  readonly encoding?: string;
  readonly source?: string;
  readonly sourceUrl?: string;
  readonly publishedAtByPeriod?: ReadonlyMap<string, Day> | Readonly<Record<string, Day>>;
  readonly revision?: number;
}

export interface BlockedMacroRow {
  readonly period: string;
  readonly reason: "missing_published_at";
}

export interface ParseGusCpiDetailedResult {
  readonly observations: readonly Observation[];
  readonly blocked: readonly BlockedMacroRow[];
}

export interface MacroScopeTarget {
  readonly workspaceId: string;
  readonly scopeId: string;
}

export interface ScopedMacroOverride {
  readonly id?: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly kind: MacroObservationKind;
  readonly period: string;
  readonly publishedAt: Day;
  readonly effectiveFrom: Day;
  readonly value: Ratio;
  readonly valueBps: bigint;
  readonly reason: string;
  readonly actorUserId: string;
  readonly revision: number;
  readonly createdAt: Instant;
}

export interface CreateScopedMacroOverrideInput {
  readonly id?: string;
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly kind: MacroObservationKind;
  readonly period: string;
  readonly publishedAt: Day;
  readonly effectiveFrom: Day;
  readonly valueBps: bigint;
  readonly value?: Ratio;
  readonly reason: string;
  readonly actorUserId: string;
  readonly revision?: number;
  readonly createdAt?: Instant;
}

export interface PlGusCpiProviderOptions {
  readonly publicationUrl?: string;
  readonly fetchImpl?: MacroFetch;
  readonly dispatcher?: Dispatcher;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly preferRepoOnly?: boolean;
  readonly publishedAtByPeriod?: ReadonlyMap<string, Day> | Readonly<Record<string, Day>>;
  readonly dataDir?: string;
}

export interface PlNbpReferenceProviderOptions {
  readonly xmlUrl?: string;
  readonly fetchImpl?: MacroFetch;
  readonly dispatcher?: Dispatcher;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly preferRepoOnly?: boolean;
  readonly dataDir?: string;
}

function normalizeHeaderCell(value: string): string {
  return value.replace(/^\uFEFF/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function isGusAllowedHost(hostname: string): boolean {
  return hostname === "stat.gov.pl" || hostname.endsWith(".stat.gov.pl");
}

function isNbpStaticHost(hostname: string): boolean {
  return hostname === "static.nbp.pl";
}

function assertAllowedMacroHttpsUrl(
  rawUrl: string,
  hostPredicate: (hostname: string) => boolean,
  domainDescription: string,
): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new ValidationError("Macro source URL must be a non-empty string", {
      code: "INVALID_MACRO_SOURCE",
    });
  }
  const trimmed = rawUrl.trim();
  if (DANGEROUS_URI_SCHEME_RE.test(trimmed)) {
    throw new ValidationError(
      `Disallowed URI scheme in macro source URL: "${trimmed}"`,
      { code: "INVALID_MACRO_SOURCE" },
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new ValidationError(`Invalid macro source URL: "${trimmed}"`, {
      code: "INVALID_MACRO_SOURCE",
      cause,
    });
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError(
      `Macro source URL must use HTTPS protocol: "${parsed.origin}"`,
      { code: "INVALID_MACRO_SOURCE" },
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ValidationError(
      "Macro source URL must not embed credentials",
      { code: "INVALID_MACRO_SOURCE" },
    );
  }
  if (parsed.port !== "") {
    throw new ValidationError(
      `Macro source URL must use default HTTPS port 443: "${parsed.origin}"`,
      { code: "INVALID_MACRO_SOURCE" },
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith(".") || !hostPredicate(host)) {
    throw new ValidationError(
      `Macro source host "${host}" is outside allowed ${domainDescription}`,
      { code: "INVALID_MACRO_SOURCE", details: { host } },
    );
  }
  return parsed;
}

/**
 * Validates that a GUS URL is strict `https:` on `stat.gov.pl` or `*.stat.gov.pl`.
 */
export function assertAllowedGusUrl(rawUrl: string): URL {
  return assertAllowedMacroHttpsUrl(
    rawUrl,
    isGusAllowedHost,
    "stat.gov.pl domain",
  );
}

/**
 * Validates that an NBP static XML feed URL is strict `https:` on `static.nbp.pl`.
 */
export function assertAllowedNbpStaticUrl(rawUrl: string): URL {
  return assertAllowedMacroHttpsUrl(
    rawUrl,
    isNbpStaticHost,
    "static.nbp.pl host",
  );
}

function createMacroUndiciFetch(options: {
  readonly validateUrl: (url: string) => URL;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly dispatcher?: Dispatcher;
}): MacroFetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ValidationError("timeoutMs must be a positive safe integer", {
      code: "INVALID_TIMEOUT",
    });
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new ValidationError(
      "maxResponseBytes must be a positive safe integer",
      { code: "INVALID_MAX_RESPONSE_BYTES" },
    );
  }

  return async (url, reqOptions) => {
    const validatedUrl = options.validateUrl(url);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = reqOptions?.signal
      ? AbortSignal.any([reqOptions.signal, timeoutSignal])
      : timeoutSignal;

    const response = await undiciRequest(validatedUrl, {
      method: "GET",
      headers: {
        accept: reqOptions?.accept ?? "*/*",
        "user-agent": "Tresorium-Macro/1.0",
      },
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal,
      ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
    });

    if (response.statusCode >= 300 && response.statusCode < 400) {
      response.body.destroy();
      throw new DomainError(
        `Macro source redirect (HTTP ${response.statusCode}) is not permitted`,
        { statusCode: 502, code: "MACRO_FETCH_REDIRECT" },
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const rawChunk of response.body) {
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > maxResponseBytes) {
          response.body.destroy();
          throw new DomainError(
            `Macro source response exceeded ${maxResponseBytes} byte limit`,
            { statusCode: 502, code: "MACRO_RESPONSE_TOO_LARGE" },
          );
        }
        chunks.push(buf);
      }
    } catch (err) {
      response.body.destroy();
      throw err;
    }

    return {
      status: response.statusCode,
      bytes: new Uint8Array(Buffer.concat(chunks, totalBytes)),
    };
  };
}

function decodeBasicHtmlEntities(raw: string): string {
  return decodePredefinedXmlEntities(
    raw.replace(/&nbsp;/gi, " "),
  );
}

function parseAnchorAttrs(tagContent: string): {
  readonly href: string | null;
  readonly title: string;
  readonly onclick: string;
} {
  let href: string | null = null;
  let title = "";
  let onclick = "";

  let i = 0;
  const len = tagContent.length;
  while (i < len) {
    while (i < len && /\s/.test(tagContent[i]!)) i += 1;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagContent[i]!)) i += 1;
    const attrName = tagContent.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(tagContent[i]!)) i += 1;
    if (i >= len || tagContent[i] !== "=") continue;
    i += 1;
    while (i < len && /\s/.test(tagContent[i]!)) i += 1;
    if (i >= len) break;

    let value = "";
    const ch = tagContent[i]!;
    if (ch === '"' || ch === "'") {
      const close = tagContent.indexOf(ch, i + 1);
      if (close === -1) break;
      value = tagContent.slice(i + 1, close);
      i = close + 1;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(tagContent[i]!)) i += 1;
      value = tagContent.slice(valStart, i);
    }

    if (attrName === "href") {
      href = value.trim();
    } else if (attrName === "title") {
      title = value.trim();
    } else if (attrName === "onclick") {
      onclick = value.trim();
    }
  }

  return { href, title, onclick };
}

/**
 * Extracts the GUS monthly CPI CSV download URL from the GUS publication HTML
 * page and rejects any link outside `stat.gov.pl` / `*.stat.gov.pl` or HTTPS.
 */
export function extractGusCpiCsvUrl(
  html: string,
  baseUrl: string = GUS_CPI_PUBLICATION_URL,
): string {
  if (typeof html !== "string" || html.trim().length === 0) {
    throw new DomainError("GUS publication HTML is empty", {
      statusCode: 502,
      code: "MACRO_HEADER_CHANGED",
    });
  }

  const validatedBase = assertAllowedGusUrl(baseUrl);
  const lowerHtml = html.toLowerCase();
  const candidates: Array<{ readonly url: string; readonly score: number }> = [];

  let cursor = 0;
  while (cursor < html.length) {
    const start = lowerHtml.indexOf("<a", cursor);
    if (start === -1) break;
    const afterA = html[start + 2];
    if (afterA !== undefined && !/[\s>]/.test(afterA)) {
      cursor = start + 2;
      continue;
    }

    const openEnd = html.indexOf(">", start + 2);
    if (openEnd === -1) break;
    const closeTag = lowerHtml.indexOf("</a>", openEnd + 1);
    const innerText =
      closeTag === -1
        ? ""
        : html.slice(openEnd + 1, closeTag).replace(/<[^>]*>/g, " ").trim();

    const attrs = parseAnchorAttrs(html.slice(start + 2, openEnd));
    cursor = openEnd + 1;

    if (!attrs.href) continue;

    let decodedHref: string;
    try {
      decodedHref = attrs.href.includes("&")
        ? decodeBasicHtmlEntities(attrs.href)
        : attrs.href;
    } catch {
      decodedHref = attrs.href;
    }

    const pathOnly = decodedHref.split(/[?#]/)[0]?.toLowerCase() ?? "";
    const metaText = `${attrs.title} ${attrs.onclick} ${innerText}`.toLowerCase();
    const looksLikeCsvCandidate =
      pathOnly.endsWith(".csv") ||
      metaText.includes("formacie csv") ||
      metaText.includes("pobranie csv") ||
      metaText.includes("miesieczne_wskazniki_cen") ||
      metaText.includes("cpi.csv") ||
      innerText.trim().toLowerCase() === "csv";

    if (!looksLikeCsvCandidate) {
      continue;
    }

    if (DANGEROUS_URI_SCHEME_RE.test(decodedHref)) {
      throw new ValidationError(
        `Rejected unsafe GUS CSV link scheme: "${decodedHref}"`,
        { code: "INVALID_MACRO_SOURCE" },
      );
    }

    let resolved: URL;
    try {
      resolved = new URL(decodedHref, validatedBase);
    } catch (cause) {
      throw new ValidationError(
        `Invalid GUS CSV link href: "${decodedHref}"`,
        { code: "INVALID_MACRO_SOURCE", cause },
      );
    }

    assertAllowedGusUrl(resolved.toString());

    let score = 0;
    if (resolved.pathname.toLowerCase().endsWith(".csv")) score += 100;
    if (resolved.pathname.toLowerCase().includes("miesieczne_wskazniki_cen")) {
      score += 50;
    }
    if (metaText.includes("csv")) score += 10;
    candidates.push({ url: resolved.toString(), score });
  }

  if (candidates.length === 0) {
    throw new DomainError(
      "Could not find a GUS CPI CSV download link in publication HTML",
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]!.url;
}

/**
 * Converts a Polish comma/dot decimal index (base 100, e.g. `"103,2"` or `"99,5"`)
 * into exact YoY `valueBps` (`bigint`) and `Ratio` (`{ n: yoyBps, d: 10000n }`)
 * without IEEE-754 floating-point math.
 */
export function parseGusIndexToYoY(rawIndex: string): {
  readonly valueBps: bigint;
  readonly value: Ratio;
} {
  if (typeof rawIndex !== "string") {
    throw new ValidationError("GUS CPI index must be a string", {
      code: "INVALID_MACRO_VALUE",
    });
  }
  const trimmed = rawIndex.trim();
  const match = STRICT_DECIMAL_RE.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid GUS CPI index value: "${trimmed}"`, {
      code: "INVALID_MACRO_VALUE",
    });
  }
  const intPart = BigInt(match[1]!);
  const frac = match[2] ?? "";

  if (frac.length <= 2) {
    const indexBps = assertPgBigInt(
      intPart * 100n + BigInt(frac.padEnd(2, "0")),
      "gusIndexBps",
    );
    const yoyBps = assertPgBigInt(indexBps - 10000n, "gusYoyBps");
    return {
      valueBps: yoyBps,
      value: assertValidRatio({ n: yoyBps, d: 10000n }),
    };
  }

  const scaleFactor = 10n ** BigInt(frac.length);
  const indexScaled = intPart * scaleFactor + BigInt(frac);
  const baseScaled = 100n * scaleFactor;
  const num = indexScaled - baseScaled;
  const den = 100n * scaleFactor;
  const yoyBps = roundRatio(num * 10000n, den);
  return {
    valueBps: yoyBps,
    value: assertValidRatio({ n: num, d: den }),
  };
}

/**
 * Converts a Polish comma/dot percentage string (e.g. `"3,75"` -> `375n` bps,
 * `{ n: 375n, d: 10000n }`) without floating-point math.
 */
export function parsePolishPercentToRate(rawPct: string): {
  readonly valueBps: bigint;
  readonly value: Ratio;
} {
  if (typeof rawPct !== "string") {
    throw new ValidationError("Percentage rate must be a string", {
      code: "INVALID_MACRO_VALUE",
    });
  }
  const trimmed = rawPct.trim();
  const negative = trimmed.startsWith("-");
  const unsigned = negative ? trimmed.slice(1).trim() : trimmed;
  const match = STRICT_DECIMAL_RE.exec(unsigned);
  if (!match) {
    throw new ValidationError(`Invalid percentage value: "${trimmed}"`, {
      code: "INVALID_MACRO_VALUE",
    });
  }

  const intPart = BigInt(match[1]!);
  const frac = match[2] ?? "";
  const sign = negative ? -1n : 1n;

  if (frac.length <= 2) {
    const bps = assertPgBigInt(
      sign * (intPart * 100n + BigInt(frac.padEnd(2, "0"))),
      "pctRateBps",
    );
    return {
      valueBps: bps,
      value: assertValidRatio({ n: bps, d: 10000n }),
    };
  }

  const scaleFactor = 10n ** BigInt(frac.length);
  const num = sign * (intPart * scaleFactor + BigInt(frac));
  const den = 100n * scaleFactor;
  const bps = roundRatio(num * 10000n, den);
  return {
    valueBps: bps,
    value: assertValidRatio({ n: num, d: den }),
  };
}

const REQUIRED_REPO_DATA_FILES = [
  "sources.json",
  "cpi.csv",
  "reference.csv",
] as const;

function hasAllRepoMacroDataFiles(dir: string): boolean {
  return REQUIRED_REPO_DATA_FILES.every((file) =>
    existsSync(path.join(dir, file)),
  );
}

function resolvePlDataDir(overrideDir?: string): string {
  if (overrideDir) {
    if (!hasAllRepoMacroDataFiles(overrideDir)) {
      throw new Error(
        `Macro data directory missing required snapshot files (${REQUIRED_REPO_DATA_FILES.join(", ")}): ${overrideDir}`,
      );
    }
    return overrideDir;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, "data"),
    path.resolve(currentDir, "../../pl/data"),
  ];
  for (const candidate of candidates) {
    if (hasAllRepoMacroDataFiles(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate PL macro data directory from ${currentDir}`);
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function parseRepoCpiSnapshot(
  csvText: string,
  expectedHeaders: readonly string[],
  defaultSourceUrl: string,
): Observation[] {
  const grid = parseCsvGridSync(csvText, "utf-8", { delimiter: ";" });
  if (grid.length < 2) {
    throw new DomainError("Repo cpi.csv snapshot has no data rows", {
      statusCode: 500,
      code: "MACRO_SNAPSHOT_INVALID",
    });
  }

  const headerRow = grid[0]!.map(normalizeHeaderCell);
  for (const reqHeader of expectedHeaders) {
    if (!headerRow.includes(reqHeader.toLowerCase())) {
      throw new DomainError(
        `Repo cpi.csv missing required header "${reqHeader}"`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }
  }
  const colIdx = new Map<string, number>();
  headerRow.forEach((h, idx) => {
    if (h.length > 0 && !colIdx.has(h)) colIdx.set(h, idx);
  });

  const out: Observation[] = [];
  for (let r = 1; r < grid.length; r += 1) {
    const row = grid[r]!;
    if (row.every((c) => c.trim() === "")) continue;
    const period = (row[colIdx.get("period")!] ?? "").trim();
    const indexStr = (row[colIdx.get("index_base_100")!] ?? "").trim();
    const yoyBpsStr = (row[colIdx.get("yoy_bps")!] ?? "").trim();
    const publishedAtRaw = (row[colIdx.get("published_at")!] ?? "").trim();
    const effectiveFromRaw = (row[colIdx.get("effective_from")!] ?? "").trim();
    const revisionRaw = (row[colIdx.get("revision")!] ?? "").trim();
    const source = (row[colIdx.get("source")!] ?? "").trim() || GUS_CPI_SOURCE;
    const komunikatUrl =
      (row[colIdx.get("komunikat_url")!] ?? "").trim() || defaultSourceUrl;

    if (!STRICT_PERIOD_MONTH_RE.test(period)) {
      throw new DomainError(`Invalid period in repo cpi.csv: "${period}"`, {
        statusCode: 500,
        code: "MACRO_SNAPSHOT_INVALID",
      });
    }
    const publishedAt = assertIsoDay(publishedAtRaw);
    const effectiveFrom = assertIsoDay(effectiveFromRaw);
    const parsed = parseGusIndexToYoY(indexStr);
    const declaredBps = BigInt(yoyBpsStr);
    if (declaredBps !== parsed.valueBps) {
      throw new DomainError(
        `Repo cpi.csv mismatch for ${period}: yoy_bps=${declaredBps} vs index=${indexStr}`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }
    const revision = Number.parseInt(revisionRaw, 10);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new DomainError(
        `Invalid revision in repo cpi.csv for ${period}: "${revisionRaw}"`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }
    assertAllowedGusUrl(komunikatUrl);

    out.push({
      kind: "cpi_yoy",
      period,
      publishedAt,
      effectiveFrom,
      value: parsed.value,
      valueBps: parsed.valueBps,
      source,
      sourceUrl: komunikatUrl,
      revision,
    });
  }

  return out;
}

function parseRepoReferenceSnapshot(
  csvText: string,
  expectedHeaders: readonly string[],
  defaultSourceUrl: string,
): Observation[] {
  const grid = parseCsvGridSync(csvText, "utf-8", { delimiter: "," });
  if (grid.length < 2) {
    throw new DomainError("Repo reference.csv snapshot has no data rows", {
      statusCode: 500,
      code: "MACRO_SNAPSHOT_INVALID",
    });
  }

  const headerRow = grid[0]!.map(normalizeHeaderCell);
  for (const reqHeader of expectedHeaders) {
    if (!headerRow.includes(reqHeader.toLowerCase())) {
      throw new DomainError(
        `Repo reference.csv missing required header "${reqHeader}"`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }
  }
  const colIdx = new Map<string, number>();
  headerRow.forEach((h, idx) => {
    if (h.length > 0 && !colIdx.has(h)) colIdx.set(h, idx);
  });

  const out: Observation[] = [];
  for (let r = 1; r < grid.length; r += 1) {
    const row = grid[r]!;
    if (row.every((c) => c.trim() === "")) continue;
    const effectiveFrom = assertIsoDay(
      (row[colIdx.get("effective_from")!] ?? "").trim(),
    );
    const publishedAt = assertIsoDay(
      (row[colIdx.get("published_at")!] ?? "").trim(),
    );
    const ratePct = (row[colIdx.get("rate_pct")!] ?? "").trim();
    const rateBpsStr = (row[colIdx.get("rate_bps")!] ?? "").trim();
    const source = (row[colIdx.get("source")!] ?? "").trim() || NBP_REF_SOURCE;
    const revisionRaw = (row[colIdx.get("revision")!] ?? "").trim();

    const parsed = parsePolishPercentToRate(ratePct);
    const declaredBps = BigInt(rateBpsStr);
    if (declaredBps !== parsed.valueBps) {
      throw new DomainError(
        `Repo reference.csv mismatch for ${effectiveFrom}: rate_bps=${declaredBps} vs rate_pct=${ratePct}`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }
    const revision = Number.parseInt(revisionRaw, 10);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new DomainError(
        `Invalid revision in repo reference.csv for ${effectiveFrom}`,
        { statusCode: 500, code: "MACRO_SNAPSHOT_INVALID" },
      );
    }

    out.push({
      kind: "nbp_ref_rate",
      period: effectiveFrom,
      publishedAt,
      effectiveFrom,
      value: parsed.value,
      valueBps: parsed.valueBps,
      source,
      sourceUrl: defaultSourceUrl,
      revision,
    });
  }

  return out;
}

let cachedRepoSnapshot: VerifiedRepoMacroSnapshot | null = null;
let cachedRepoDataDir: string | null = null;

/**
 * Loads `sources.json`, `cpi.csv`, and `reference.csv` from `packages/country-packs/pl/data`
 * and dynamically verifies exact SHA-256 checksums before returning observations.
 */
export function loadVerifiedRepoMacroSnapshot(
  overrideDir?: string,
): VerifiedRepoMacroSnapshot {
  const dataDir = resolvePlDataDir(overrideDir);
  if (!overrideDir && cachedRepoSnapshot && cachedRepoDataDir === dataDir) {
    return cachedRepoSnapshot;
  }

  const sourcesRaw = readFileSync(path.join(dataDir, "sources.json"), "utf8");
  const sources = JSON.parse(sourcesRaw) as PlMacroSourcesManifest;

  const cpiMeta = sources.datasets.cpi;
  const refMeta = sources.datasets.reference;

  const cpiBytes = readFileSync(path.join(dataDir, cpiMeta.file));
  const refBytes = readFileSync(path.join(dataDir, refMeta.file));

  const cpiSha256 = sha256Hex(cpiBytes);
  const referenceSha256 = sha256Hex(refBytes);

  if (cpiSha256 !== cpiMeta.sha256) {
    throw new DomainError(
      `SHA-256 verification failed for ${cpiMeta.file}: expected ${cpiMeta.sha256}, got ${cpiSha256}`,
      { statusCode: 500, code: "MACRO_SNAPSHOT_CHECKSUM_MISMATCH" },
    );
  }
  if (referenceSha256 !== refMeta.sha256) {
    throw new DomainError(
      `SHA-256 verification failed for ${refMeta.file}: expected ${refMeta.sha256}, got ${referenceSha256}`,
      { statusCode: 500, code: "MACRO_SNAPSHOT_CHECKSUM_MISMATCH" },
    );
  }

  const cpiContract = cpiMeta.confirmedHeaderContract as {
    readonly repoHeaders?: readonly string[];
  };
  const refContract = refMeta.confirmedHeaderContract as {
    readonly repoHeaders?: readonly string[];
  };

  const cpiObservations = parseRepoCpiSnapshot(
    new TextDecoder("utf-8", { fatal: true }).decode(cpiBytes),
    cpiContract.repoHeaders ?? [],
    cpiMeta.sourceUrl,
  );
  const referenceObservations = parseRepoReferenceSnapshot(
    new TextDecoder("utf-8", { fatal: true }).decode(refBytes),
    refContract.repoHeaders ?? [],
    refMeta.sourceUrl,
  );

  const snapshot: VerifiedRepoMacroSnapshot = {
    dataDir,
    sources,
    cpiObservations,
    referenceObservations,
    cpiSha256,
    referenceSha256,
  };

  if (!overrideDir) {
    cachedRepoSnapshot = snapshot;
    cachedRepoDataDir = dataDir;
  }
  return snapshot;
}

function getDefaultPublishedAtMap(): ReadonlyMap<string, Day> {
  const snapshot = loadVerifiedRepoMacroSnapshot();
  const map = new Map<string, Day>();
  for (const obs of snapshot.cpiObservations) {
    const existing = map.get(obs.period);
    if (!existing || obs.publishedAt > existing) {
      map.set(obs.period, obs.publishedAt);
    }
  }
  return map;
}

function lookupPublishedAt(
  source:
    | ReadonlyMap<string, Day>
    | Readonly<Record<string, Day>>
    | undefined,
  period: string,
): Day | null {
  if (!source) return null;
  const raw =
    source instanceof Map
      ? source.get(period)
      : (source as Readonly<Record<string, Day>>)[period];
  if (typeof raw !== "string" || raw.trim() === "") {
    return null;
  }
  return assertIsoDay(raw.trim());
}

/**
 * Parses a GUS CPI `Grid` (typically produced by `@tresorium/imports` `readGrid`
 * or `parseCsvGridSync`) into `Observation[]` and reports any rows blocked due
 * to missing confirmed GUS publication dates.
 */
export function parseGusCpiGridDetailed(
  grid: Grid,
  options: Omit<ParseGusCpiOptions, "encoding"> = {},
): ParseGusCpiDetailedResult {
  if (!Array.isArray(grid as unknown) || grid.length === 0) {
    throw new DomainError("GUS CPI CSV is empty", {
      statusCode: 502,
      code: "MACRO_HEADER_CHANGED",
    });
  }

  let headerRowIdx = -1;
  for (let i = 0; i < grid.length; i += 1) {
    if (grid[i]!.some((cell) => cell.trim().length > 0)) {
      headerRowIdx = i;
      break;
    }
  }
  if (headerRowIdx === -1) {
    throw new DomainError("GUS CPI CSV has no header row", {
      statusCode: 502,
      code: "MACRO_HEADER_CHANGED",
    });
  }

  const headerCells = grid[headerRowIdx]!.map(normalizeHeaderCell);
  const colIdx = new Map<string, number>();
  headerCells.forEach((h, idx) => {
    if (h.length > 0 && !colIdx.has(h)) {
      colIdx.set(h, idx);
    }
  });

  const missingHeaders = GUS_REQUIRED_UPSTREAM_HEADERS.filter(
    (req) => !colIdx.has(req),
  );
  if (missingHeaders.length > 0) {
    throw new DomainError(
      `GUS CPI CSV header contract changed; missing column(s): ${missingHeaders.join(", ")}`,
      {
        statusCode: 502,
        code: "MACRO_HEADER_CHANGED",
        details: { missingHeaders, headers: grid[headerRowIdx] },
      },
    );
  }

  const varCol = colIdx.get("nazwa zmiennej")!;
  const territoryCol = colIdx.get("jednostka terytorialna")!;
  const presCol = colIdx.get("sposób prezentacji")!;
  const yearCol = colIdx.get("rok")!;
  const monthCol = colIdx.get("miesiąc")!;
  const valCol = colIdx.get("wartość")!;
  const pubCol =
    colIdx.get("data ogłoszenia") ??
    colIdx.get("published_at") ??
    colIdx.get("data publikacji");
  const revCol = colIdx.get("rewizja") ?? colIdx.get("revision");

  const publishedAtMap =
    options.publishedAtByPeriod ?? getDefaultPublishedAtMap();
  const source = options.source ?? GUS_CPI_SOURCE;
  const sourceUrl = options.sourceUrl;
  const defaultRevision = options.revision ?? 1;

  const observations: Observation[] = [];
  const blocked: BlockedMacroRow[] = [];

  for (let r = headerRowIdx + 1; r < grid.length; r += 1) {
    const row = grid[r]!;
    if (row.every((cell) => cell.trim() === "")) continue;

    const variable = normalizeLabel(row[varCol] ?? "");
    const territory = normalizeLabel(row[territoryCol] ?? "");
    const presentation = normalizeLabel(row[presCol] ?? "");

    if (
      variable !== normalizeLabel(GUS_VARIABLE_NAME) ||
      territory !== normalizeLabel(GUS_TERRITORY_POLAND) ||
      presentation !== normalizeLabel(GUS_YOY_PRESENTATION)
    ) {
      continue;
    }

    const rawValue = (row[valCol] ?? "").trim();
    if (rawValue === "") {
      // Future months in the active year have empty Wartosc cells in official GUS CSV.
      continue;
    }

    const yearStr = (row[yearCol] ?? "").trim();
    const monthStr = (row[monthCol] ?? "").trim();
    if (!/^\d{4}$/.test(yearStr) || !/^\d{1,2}$/.test(monthStr)) {
      throw new DomainError(
        `Invalid Rok/Miesiąc in GUS CPI CSV row ${r + 1}: "${yearStr}" / "${monthStr}"`,
        { statusCode: 502, code: "INVALID_MACRO_PAYLOAD" },
      );
    }
    const yearNum = Number.parseInt(yearStr, 10);
    const monthNum = Number.parseInt(monthStr, 10);
    if (
      !Number.isSafeInteger(yearNum) ||
      yearNum < 1982 ||
      yearNum > 2100 ||
      !Number.isSafeInteger(monthNum) ||
      monthNum < 1 ||
      monthNum > 12
    ) {
      throw new DomainError(
        `Out-of-range Rok/Miesiąc in GUS CPI CSV row ${r + 1}: "${yearStr}" / "${monthStr}"`,
        { statusCode: 502, code: "INVALID_MACRO_PAYLOAD" },
      );
    }

    const period = `${yearStr}-${String(monthNum).padStart(2, "0")}`;
    const effectiveFrom = assertIsoDay(`${period}-01`);

    let publishedAt: Day | null = null;
    if (pubCol !== undefined) {
      const cellPub = (row[pubCol] ?? "").trim();
      publishedAt = cellPub.length > 0 ? assertIsoDay(cellPub) : null;
    } else {
      publishedAt = lookupPublishedAt(publishedAtMap, period);
    }

    if (publishedAt === null) {
      blocked.push({ period, reason: "missing_published_at" });
      continue;
    }

    const { valueBps, value } = parseGusIndexToYoY(rawValue);
    let revision = defaultRevision;
    if (revCol !== undefined) {
      const cellRev = (row[revCol] ?? "").trim();
      if (cellRev.length > 0) {
        const parsedRev = Number.parseInt(cellRev, 10);
        if (!Number.isSafeInteger(parsedRev) || parsedRev < 1) {
          throw new DomainError(
            `Invalid GUS CPI revision "${cellRev}" for ${period}`,
            { statusCode: 502, code: "INVALID_MACRO_PAYLOAD" },
          );
        }
        revision = parsedRev;
      }
    }

    observations.push({
      kind: "cpi_yoy",
      period,
      publishedAt,
      effectiveFrom,
      value,
      valueBps,
      source,
      ...(sourceUrl ? { sourceUrl } : {}),
      revision,
    });
  }

  return { observations, blocked };
}

/**
 * Parses a raw GUS CPI CSV (`Uint8Array` in CP1250 by default, UTF-8 string, or
 * pre-parsed `Grid`) into confirmed YoY `Observation[]`, blocking rows without
 * a confirmed GUS publication date.
 */
export function parseGusCpiCsv(
  input: Uint8Array | string | Grid,
  options: ParseGusCpiOptions = {},
): Observation[] {
  let grid: Grid;
  if (typeof input === "string") {
    grid = parseCsvGridSync(input, "utf-8", { delimiter: ";" });
  } else if (input instanceof Uint8Array) {
    grid = parseCsvGridSync(
      input,
      options.encoding ?? "windows-1250",
      { delimiter: ";" },
    );
  } else if (Array.isArray(input)) {
    grid = input;
  } else {
    throw new ValidationError("Expected Uint8Array, string, or Grid for GUS CPI CSV", {
      code: "INVALID_MACRO_PAYLOAD",
    });
  }

  return [...parseGusCpiGridDetailed(grid, options).observations];
}

/**
 * Parses NBP `<stopy_procentowe>` XML using `@tresorium/imports/xml` (strict
 * DOCTYPE/ENTITY/XXE preflight + `fast-xml-parser` with `processEntities: false`)
 * and extracts `<pozycja id="ref" oprocentowanie="..." obowiazuje_od="..." />`.
 */
export function parseNbpReferenceXml(
  xml: string | Uint8Array,
  options: { readonly sourceUrl?: string } = {},
): Observation {
  const bytes =
    typeof xml === "string"
      ? new TextEncoder().encode(xml)
      : xml instanceof Uint8Array
        ? xml
        : (() => {
            throw new ValidationError("NBP XML must be a string or Uint8Array", {
              code: "INVALID_MACRO_PAYLOAD",
            });
          })();

  const xmlText = decodeXmlBytes(bytes);
  const preflight = preflightXml(xmlText);
  if (preflight.rootLocalName !== "stopy_procentowe") {
    throw new DomainError(
      `Unexpected NBP XML root element <${preflight.rootLocalName}>; expected <stopy_procentowe>`,
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }

  const { parsed } = parsePreflightedXml(xmlText, preflight);
  const root = parsed["stopy_procentowe"];
  if (!isXmlRecord(root)) {
    throw new DomainError("NBP XML missing <stopy_procentowe> object", {
      statusCode: 502,
      code: "MACRO_HEADER_CHANGED",
    });
  }

  const rawPublishedAt = getXmlAttr(root, "data_publikacji");
  if (!rawPublishedAt) {
    throw new DomainError(
      'NBP XML <stopy_procentowe> is missing "data_publikacji" attribute',
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }
  const publishedAt = assertIsoDay(rawPublishedAt);

  const tables = asXmlArray(root["tabela"]).filter(isXmlRecord);
  const baseTable = tables.find((t) => getXmlAttr(t, "id") === "stoproc");
  if (!baseTable) {
    throw new DomainError(
      'NBP XML missing <tabela id="stoproc"> element',
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }

  const positions = asXmlArray(baseTable["pozycja"]).filter(isXmlRecord);
  const refPos = positions.find((p) => getXmlAttr(p, "id") === "ref");
  if (!refPos) {
    throw new DomainError(
      'NBP XML <tabela id="stoproc"> missing <pozycja id="ref">',
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }

  const rawRate = getXmlAttr(refPos, "oprocentowanie");
  const rawEffective = getXmlAttr(refPos, "obowiazuje_od");
  if (!rawRate || !rawEffective) {
    throw new DomainError(
      'NBP XML <pozycja id="ref"> missing oprocentowanie or obowiazuje_od',
      { statusCode: 502, code: "MACRO_HEADER_CHANGED" },
    );
  }

  const effectiveFrom = assertIsoDay(rawEffective);
  const { valueBps, value } = parsePolishPercentToRate(rawRate);

  return {
    kind: "nbp_ref_rate",
    period: effectiveFrom,
    publishedAt,
    effectiveFrom,
    value,
    valueBps,
    source: NBP_REF_SOURCE,
    sourceUrl: options.sourceUrl ?? NBP_INTEREST_RATES_XML_URL,
    revision: 1,
  };
}

function assertValidConfirmedPublishedAt(obs: Observation): Day {
  if (typeof obs.publishedAt !== "string" || obs.publishedAt.trim() === "") {
    throw new ValidationError(
      `Macro observation for ${obs.kind}:${obs.period} is missing a confirmed publication date (publishedAt)`,
      { code: "MISSING_PUBLISHED_AT" },
    );
  }
  return assertIsoDay(obs.publishedAt.trim());
}

/**
 * Selects the latest confirmed `cpi_yoy` observation for `period` visible as of
 * `asOf` (`publishedAt <= asOf`). Missing periods or future publications throw
 * `NotFoundError` with `code: "MISSING_MACRO"`; observations missing
 * `publishedAt` throw `ValidationError` with `code: "MISSING_PUBLISHED_AT"`.
 */
export function selectYearOnYear(
  observations: readonly Observation[],
  period: string,
  asOf: Day,
): Observation {
  const asOfDay = assertIsoDay(asOf);
  const normalizedPeriod = period.trim();
  if (!STRICT_PERIOD_MONTH_RE.test(normalizedPeriod)) {
    throw new ValidationError(
      `Invalid CPI period "${period}"; expected YYYY-MM`,
      { code: "INVALID_MACRO_PERIOD" },
    );
  }

  const matchingPeriod = observations.filter(
    (o) => o.kind === "cpi_yoy" && o.period === normalizedPeriod,
  );
  if (matchingPeriod.length === 0) {
    throw new NotFoundError(
      `MISSING_MACRO: No CPI YoY observation available for ${normalizedPeriod}`,
      { code: "MISSING_MACRO" },
    );
  }

  const validConfirmed: Observation[] = [];
  let sawMissingPublishedAt = false;
  for (const obs of matchingPeriod) {
    if (typeof obs.publishedAt !== "string" || obs.publishedAt.trim() === "") {
      sawMissingPublishedAt = true;
      continue;
    }
    const pub = assertIsoDay(obs.publishedAt.trim());
    if (pub <= asOfDay) {
      validConfirmed.push({ ...obs, publishedAt: pub });
    }
  }

  if (validConfirmed.length === 0) {
    if (sawMissingPublishedAt) {
      throw new ValidationError(
        `CPI YoY observation for ${normalizedPeriod} is blocked because publishedAt is missing`,
        { code: "MISSING_PUBLISHED_AT" },
      );
    }
    throw new NotFoundError(
      `MISSING_MACRO: CPI YoY observation for ${normalizedPeriod} is not yet published as of ${asOfDay}`,
      { code: "MISSING_MACRO" },
    );
  }

  validConfirmed.sort(
    (a, b) =>
      a.publishedAt.localeCompare(b.publishedAt) ||
      a.revision - b.revision ||
      a.source.localeCompare(b.source),
  );
  return validConfirmed[validConfirmed.length - 1]!;
}

/**
 * Selects the applicable NBP reference rate as of `asOf`, requiring both
 * `publishedAt <= asOf` (anti-lookahead) and `effectiveFrom <= asOf`.
 */
export function selectReferenceRate(
  observations: readonly Observation[],
  asOf: Day,
): Observation {
  const asOfDay = assertIsoDay(asOf);
  const candidates: Observation[] = [];
  let sawMissingPublishedAt = false;

  for (const obs of observations) {
    if (obs.kind !== "nbp_ref_rate") continue;
    if (typeof obs.publishedAt !== "string" || obs.publishedAt.trim() === "") {
      sawMissingPublishedAt = true;
      continue;
    }
    const pub = assertIsoDay(obs.publishedAt.trim());
    const eff = assertIsoDay(obs.effectiveFrom);
    if (pub <= asOfDay && eff <= asOfDay) {
      candidates.push({ ...obs, publishedAt: pub, effectiveFrom: eff });
    }
  }

  if (candidates.length === 0) {
    if (sawMissingPublishedAt) {
      throw new ValidationError(
        "NBP reference rate observation is blocked because publishedAt is missing",
        { code: "MISSING_PUBLISHED_AT" },
      );
    }
    throw new NotFoundError(
      `MISSING_MACRO: No NBP reference rate effective on or before ${asOfDay}`,
      { code: "MISSING_MACRO" },
    );
  }

  candidates.sort(
    (a, b) =>
      a.effectiveFrom.localeCompare(b.effectiveFrom) ||
      a.publishedAt.localeCompare(b.publishedAt) ||
      a.revision - b.revision,
  );
  return candidates[candidates.length - 1]!;
}

function filterVisibleObservations(
  observations: readonly Observation[],
  asOf: Day,
): Observation[] {
  const asOfDay = assertIsoDay(asOf);
  return observations
    .filter((obs) => {
      const pub = assertValidConfirmedPublishedAt(obs);
      return pub <= asOfDay;
    })
    .sort(
      (a, b) =>
        a.effectiveFrom.localeCompare(b.effectiveFrom) ||
        a.period.localeCompare(b.period) ||
        a.publishedAt.localeCompare(b.publishedAt) ||
        a.revision - b.revision,
    );
}

function isSecuritySourceError(err: unknown): boolean {
  return (
    err instanceof DomainError &&
    (err.code === "INVALID_MACRO_SOURCE" ||
      err.code === "IMPORT_XML_DOCTYPE_FORBIDDEN" ||
      err.code === "IMPORT_XML_ENTITY_FORBIDDEN")
  );
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Official Polish GUS CPI YoY (`Analogiczny miesiąc poprzedniego roku = 100`)
 * `MacroProvider` (`Extension<Day, Promise<Observation[]>>`).
 *
 * - Discovers CSV download URL strictly on `stat.gov.pl` / `*.stat.gov.pl`.
 * - Parses remote CP1250 semicolon CSV through M2's isolated `readGrid` sandbox.
 * - Falls back identically to SHA-256 verified repo snapshot on fetch/header errors.
 */
export class PlGusCpiProvider implements MacroProvider {
  readonly id = "pl-gus-cpi" as const;
  readonly version = "1.0.0" as const;

  private readonly publicationUrl: string;
  private readonly fetchImpl: MacroFetch;
  private readonly preferRepoOnly: boolean;
  private readonly publishedAtByPeriod?:
    | ReadonlyMap<string, Day>
    | Readonly<Record<string, Day>>;
  private readonly dataDir?: string;

  constructor(options: PlGusCpiProviderOptions = {}) {
    this.publicationUrl = assertAllowedGusUrl(
      options.publicationUrl ?? GUS_CPI_PUBLICATION_URL,
    ).toString();
    this.preferRepoOnly = options.preferRepoOnly ?? false;
    this.publishedAtByPeriod = options.publishedAtByPeriod;
    this.dataDir = options.dataDir;
    this.fetchImpl =
      options.fetchImpl ??
      createMacroUndiciFetch({
        validateUrl: assertAllowedGusUrl,
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  async run(asOf: Day): Promise<Observation[]> {
    const result = await this.runWithProvenance(asOf);
    return [...result.observations];
  }

  async runWithProvenance(asOf: Day): Promise<MacroRunResult> {
    const asOfDay = assertIsoDay(asOf);
    const snapshot = loadVerifiedRepoMacroSnapshot(this.dataDir);
    const cpiMeta = snapshot.sources.datasets.cpi;

    const buildRepoResult = (
      fallbackUsed: boolean,
      fallbackReason: string | null,
    ): MacroRunResult => ({
      asOf: asOfDay,
      observations: filterVisibleObservations(snapshot.cpiObservations, asOfDay),
      provenance: {
        source: GUS_CPI_SOURCE,
        origin: "repo_snapshot",
        sourceUrl: cpiMeta.sourceUrl,
        repoFile: cpiMeta.file,
        repoSha256: snapshot.cpiSha256,
        snapshotVerifiedAt: cpiMeta.verifiedAt,
        fallbackUsed,
        fallbackReason,
      },
    });

    if (this.preferRepoOnly) {
      return buildRepoResult(false, null);
    }

    try {
      const pageRes = await this.fetchImpl(this.publicationUrl, {
        accept: "text/html,application/xhtml+xml",
      });
      if (pageRes.status < 200 || pageRes.status >= 300) {
        throw new DomainError(
          `GUS CPI publication page returned HTTP ${pageRes.status}`,
          { statusCode: 502, code: "MACRO_FETCH_FAILED" },
        );
      }

      const htmlText = new TextDecoder("utf-8", { fatal: false }).decode(
        pageRes.bytes,
      );
      const discoveredCsvUrl = extractGusCpiCsvUrl(
        htmlText,
        this.publicationUrl,
      );
      assertAllowedGusUrl(discoveredCsvUrl);

      const csvRes = await this.fetchImpl(discoveredCsvUrl, {
        accept: "text/csv,application/octet-stream",
      });
      if (csvRes.status < 200 || csvRes.status >= 300) {
        throw new DomainError(
          `GUS CPI CSV download returned HTTP ${csvRes.status}`,
          { statusCode: 502, code: "MACRO_FETCH_FAILED" },
        );
      }

      // Consume M2 isolated readGrid for untrusted remote CP1250 CSV bytes.
      const grid = await readGrid(csvRes.bytes, "windows-1250", {
        delimiter: ";",
      });
      const parsed = parseGusCpiGridDetailed(grid, {
        source: GUS_CPI_SOURCE,
        sourceUrl: discoveredCsvUrl,
        ...(this.publishedAtByPeriod !== undefined
          ? { publishedAtByPeriod: this.publishedAtByPeriod }
          : {}),
      });

      return {
        asOf: asOfDay,
        observations: filterVisibleObservations(parsed.observations, asOfDay),
        provenance: {
          source: GUS_CPI_SOURCE,
          origin: "live",
          sourceUrl: discoveredCsvUrl,
          discoveredUrl: discoveredCsvUrl,
          repoFile: cpiMeta.file,
          repoSha256: snapshot.cpiSha256,
          snapshotVerifiedAt: cpiMeta.verifiedAt,
          fallbackUsed: false,
          fallbackReason: null,
        },
      };
    } catch (err) {
      if (isSecuritySourceError(err) && (err as DomainError).code === "INVALID_MACRO_SOURCE") {
        throw err;
      }
      return buildRepoResult(true, describeError(err));
    }
  }
}

function mergeNbpHistoryWithLive(
  history: readonly Observation[],
  liveObs: Observation,
): Observation[] {
  const merged = [...history];
  const existingIdx = merged.findIndex(
    (item) => item.effectiveFrom === liveObs.effectiveFrom,
  );
  if (existingIdx === -1) {
    merged.push(liveObs);
    return merged;
  }

  const existing = merged[existingIdx]!;
  if (existing.valueBps === liveObs.valueBps) {
    // Same rate decision: keep confirmed historical RPP decision metadata.
    return merged;
  }

  merged.push({
    ...liveObs,
    revision: existing.revision + 1,
  });
  return merged;
}

/**
 * Official Polish NBP Reference Rate (`pozycja id="ref"`) `MacroProvider`
 * (`Extension<Day, Promise<Observation[]>>`), merging the live XML feed with
 * versioned RPP decision history and falling back safely on XML/network errors.
 */
export class PlNbpReferenceProvider implements MacroProvider {
  readonly id = "pl-nbp-ref" as const;
  readonly version = "1.0.0" as const;

  private readonly xmlUrl: string;
  private readonly fetchImpl: MacroFetch;
  private readonly preferRepoOnly: boolean;
  private readonly dataDir?: string;

  constructor(options: PlNbpReferenceProviderOptions = {}) {
    this.xmlUrl = assertAllowedNbpStaticUrl(
      options.xmlUrl ?? NBP_INTEREST_RATES_XML_URL,
    ).toString();
    this.preferRepoOnly = options.preferRepoOnly ?? false;
    this.dataDir = options.dataDir;
    this.fetchImpl =
      options.fetchImpl ??
      createMacroUndiciFetch({
        validateUrl: assertAllowedNbpStaticUrl,
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      });
  }

  async run(asOf: Day): Promise<Observation[]> {
    const result = await this.runWithProvenance(asOf);
    return [...result.observations];
  }

  async runWithProvenance(asOf: Day): Promise<MacroRunResult> {
    const asOfDay = assertIsoDay(asOf);
    const snapshot = loadVerifiedRepoMacroSnapshot(this.dataDir);
    const refMeta = snapshot.sources.datasets.reference;

    const buildRepoResult = (
      fallbackUsed: boolean,
      fallbackReason: string | null,
    ): MacroRunResult => ({
      asOf: asOfDay,
      observations: filterVisibleObservations(
        snapshot.referenceObservations,
        asOfDay,
      ),
      provenance: {
        source: NBP_REF_SOURCE,
        origin: "repo_snapshot",
        sourceUrl: refMeta.sourceUrl,
        repoFile: refMeta.file,
        repoSha256: snapshot.referenceSha256,
        snapshotVerifiedAt: refMeta.verifiedAt,
        fallbackUsed,
        fallbackReason,
      },
    });

    if (this.preferRepoOnly) {
      return buildRepoResult(false, null);
    }

    try {
      const xmlRes = await this.fetchImpl(this.xmlUrl, {
        accept: "application/xml,text/xml",
      });
      if (xmlRes.status < 200 || xmlRes.status >= 300) {
        throw new DomainError(
          `NBP interest rates XML returned HTTP ${xmlRes.status}`,
          { statusCode: 502, code: "MACRO_FETCH_FAILED" },
        );
      }

      const liveObs = parseNbpReferenceXml(xmlRes.bytes, {
        sourceUrl: this.xmlUrl,
      });
      const merged = mergeNbpHistoryWithLive(
        snapshot.referenceObservations,
        liveObs,
      );

      return {
        asOf: asOfDay,
        observations: filterVisibleObservations(merged, asOfDay),
        provenance: {
          source: NBP_REF_SOURCE,
          origin: "live",
          sourceUrl: this.xmlUrl,
          repoFile: refMeta.file,
          repoSha256: snapshot.referenceSha256,
          snapshotVerifiedAt: refMeta.verifiedAt,
          fallbackUsed: false,
          fallbackReason: null,
        },
      };
    } catch (err) {
      if (isSecuritySourceError(err) && (err as DomainError).code === "INVALID_MACRO_SOURCE") {
        throw err;
      }
      return buildRepoResult(true, describeError(err));
    }
  }
}

/**
 * Validates and constructs an immutable scope-isolated manual macro override
 * record (never modifying global catalog entries or other scopes).
 */
export function createScopedMacroOverride(
  input: CreateScopedMacroOverrideInput,
): ScopedMacroOverride {
  if (!isUuid(input.workspaceId)) {
    throw new ValidationError("Scoped macro override requires a valid workspaceId UUID", {
      code: "INVALID_WORKSPACE_ID",
    });
  }
  if (!isUuid(input.scopeId)) {
    throw new ValidationError("Scoped macro override requires a valid scopeId UUID", {
      code: "INVALID_SCOPE_ID",
    });
  }
  if (!isUuid(input.actorUserId)) {
    throw new ValidationError("Scoped macro override requires a valid actorUserId UUID", {
      code: "INVALID_ACTOR_ID",
    });
  }
  if (typeof input.kind !== "string" || input.kind.trim().length === 0) {
    throw new ValidationError("Macro observation kind is required", {
      code: "INVALID_MACRO_KIND",
    });
  }
  if (typeof input.period !== "string" || input.period.trim().length < 4) {
    throw new ValidationError("Macro observation period is required", {
      code: "INVALID_MACRO_PERIOD",
    });
  }
  if (typeof input.reason !== "string" || input.reason.trim().length < 3 || input.reason.trim().length > 512) {
    throw new ValidationError(
      "Scoped macro override requires an audit reason (3-512 characters)",
      { code: "INVALID_AUDIT_REASON" },
    );
  }
  if (typeof input.valueBps !== "bigint") {
    throw new TypeError("Scoped macro override valueBps must be bigint");
  }
  assertPgBigInt(input.valueBps, "scopedOverride.valueBps");
  const value = input.value
    ? assertValidRatio(input.value)
    : assertValidRatio({ n: input.valueBps, d: 10000n });
  const revision = input.revision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new ValidationError("Scoped override revision must be >= 1", {
      code: "INVALID_REVISION",
    });
  }

  return Object.freeze({
    ...(input.id ? { id: input.id } : {}),
    workspaceId: input.workspaceId,
    scopeId: input.scopeId,
    kind: input.kind.trim(),
    period: input.period.trim(),
    publishedAt: assertIsoDay(input.publishedAt),
    effectiveFrom: assertIsoDay(input.effectiveFrom),
    value,
    valueBps: input.valueBps,
    reason: input.reason.trim(),
    actorUserId: input.actorUserId,
    revision,
    createdAt: input.createdAt ?? new Date().toISOString(),
  });
}

/**
 * Applies manual overrides strictly matching `(scope.workspaceId, scope.scopeId)`
 * and `publishedAt <= asOf` onto a fresh copy of `baseObservations`.
 */
export function applyScopedMacroOverrides(
  baseObservations: readonly Observation[],
  scopedOverrides: readonly ScopedMacroOverride[],
  scope: MacroScopeTarget,
  asOf: Day,
): Observation[] {
  if (!isUuid(scope.workspaceId) || !isUuid(scope.scopeId)) {
    throw new ValidationError("Invalid scope target for macro overrides", {
      code: "INVALID_SCOPE",
    });
  }
  const asOfDay = assertIsoDay(asOf);

  const applicableByKey = new Map<string, ScopedMacroOverride>();
  for (const override of scopedOverrides) {
    if (
      override.workspaceId !== scope.workspaceId ||
      override.scopeId !== scope.scopeId
    ) {
      continue;
    }
    const pub = assertIsoDay(override.publishedAt);
    if (pub > asOfDay) {
      continue;
    }
    const key = `${override.kind}\u0000${override.period}`;
    const current = applicableByKey.get(key);
    if (
      !current ||
      pub > current.publishedAt ||
      (pub === current.publishedAt && override.revision > current.revision)
    ) {
      applicableByKey.set(key, override);
    }
  }

  const out: Observation[] = [];
  const replacedKeys = new Set<string>();

  for (const base of baseObservations) {
    const key = `${base.kind}\u0000${base.period}`;
    const override = applicableByKey.get(key);
    if (override) {
      if (!replacedKeys.has(key)) {
        replacedKeys.add(key);
        out.push({
          kind: override.kind,
          period: override.period,
          publishedAt: override.publishedAt,
          effectiveFrom: override.effectiveFrom,
          value: override.value,
          valueBps: override.valueBps,
          source: MANUAL_SCOPE_OVERRIDE_SOURCE,
          revision: override.revision,
        });
      }
    } else {
      out.push(base);
    }
  }

  for (const [key, override] of applicableByKey.entries()) {
    if (!replacedKeys.has(key)) {
      out.push({
        kind: override.kind,
        period: override.period,
        publishedAt: override.publishedAt,
        effectiveFrom: override.effectiveFrom,
        value: override.value,
        valueBps: override.valueBps,
        source: MANUAL_SCOPE_OVERRIDE_SOURCE,
        revision: override.revision,
      });
    }
  }

  return out;
}

export const plGusCpiProvider: PlGusCpiProvider = new PlGusCpiProvider();
export const plNbpReferenceProvider: PlNbpReferenceProvider =
  new PlNbpReferenceProvider();

export const PL_MACRO_DATA_PROVIDERS: readonly MacroProvider[] = Object.freeze([
  plGusCpiProvider,
  plNbpReferenceProvider,
]);
