import {
  assertPgBigInt,
  type BankRow,
  type Currency,
  type Day,
  minor,
  type Money,
  MoneyOverflowError,
  normalizeCurrency,
  ValidationError,
} from "@tresorium/core";
import {
  assertImportSize,
  ImportLimitError,
  ImportValidationError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  MAX_XML_DEPTH,
  PARSE_TIMEOUT_MS,
  runIsolatedParser,
  WORKER_MAX_OLD_SPACE_MB,
} from "./limits.js";
import { parseMt940Detailed } from "./mt940.js";
import { parseOfx2XmlFromParsed, parseOfxDetailed } from "./ofx.js";
import {
  assertNoDoctypeOrEntity,
  asXmlArray,
  decodeXmlBytes,
  getXmlAttr,
  getXmlText,
  isXmlRecord,
  parsePreflightedXml,
  parseSafeXmlBytes,
  preflightXml,
  type XmlPreflightResult,
} from "./xml.js";

const CAMT053_NAMESPACE_RE =
  /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.\d{2}$/;
const CAMT_NON_NEGATIVE_AMT_RE = /^\d+(?:\.\d+)?$/;
const CAMT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:Z|[+-]\d{2}:\d{2})?$/;
const CAMT_ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/;

const FORBIDDEN_BINARY_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x50, 0x4b, 0x03, 0x04], // ZIP / XLSX
  [0x50, 0x4b, 0x05, 0x06], // Empty ZIP
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE2 / legacy .xls
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
  [0x1f, 0x8b], // GZIP
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], // SQLite
];

export type StatementFormat = "mt940" | "camt053" | "ofx";

export interface StatementBalance {
  readonly money: Money;
  readonly date: Day | null;
}

export interface StatementErrorEntry {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface StatementDetailedResult {
  readonly format: StatementFormat;
  readonly rows: BankRow[];
  readonly accountIban?: string;
  readonly currency?: Currency;
  readonly openingBalance?: StatementBalance;
  readonly closingBalance?: StatementBalance;
  readonly errors?: readonly StatementErrorEntry[];
}

export interface ReadStatementIsolatedOptions {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly maxOldSpaceMb?: number;
}

function startsWithMagic(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

function parseCamtDateNode(node: unknown, fieldName: string): Day | null {
  if (node === undefined || node === null) return null;
  if (!isXmlRecord(node)) {
    throw new ImportValidationError(
      `Malformed CAMT.053 date container ${fieldName}`,
      { code: "CAMT053_INVALID_DATE", details: { field: fieldName } },
    );
  }

  const dtRaw = getXmlText(node.Dt);
  if (dtRaw) {
    const match = CAMT_ISO_DATE_RE.exec(dtRaw);
    if (!match) {
      throw new ImportValidationError(
        `Invalid CAMT.053 ISO date "${dtRaw}" in ${fieldName}/Dt`,
        { code: "CAMT053_INVALID_DATE", details: { field: fieldName, raw: dtRaw } },
      );
    }
    try {
      return Temporal.PlainDate.from(
        {
          year: Number.parseInt(match[1]!, 10),
          month: Number.parseInt(match[2]!, 10),
          day: Number.parseInt(match[3]!, 10),
        },
        { overflow: "reject" },
      ).toString();
    } catch (err) {
      throw new ImportValidationError(
        `Invalid calendar date "${dtRaw}" in ${fieldName}/Dt`,
        {
          code: "CAMT053_INVALID_DATE",
          details: { field: fieldName, raw: dtRaw },
          cause: err,
        },
      );
    }
  }

  const dtTmRaw = getXmlText(node.DtTm);
  if (dtTmRaw) {
    const match = CAMT_ISO_DATETIME_RE.exec(dtTmRaw);
    if (!match) {
      throw new ImportValidationError(
        `Invalid CAMT.053 ISO datetime "${dtTmRaw}" in ${fieldName}/DtTm`,
        {
          code: "CAMT053_INVALID_DATE",
          details: { field: fieldName, raw: dtTmRaw },
        },
      );
    }
    try {
      const date = Temporal.PlainDate.from(
        {
          year: Number.parseInt(match[1]!, 10),
          month: Number.parseInt(match[2]!, 10),
          day: Number.parseInt(match[3]!, 10),
        },
        { overflow: "reject" },
      );
      Temporal.PlainTime.from(
        {
          hour: Number.parseInt(match[4]!, 10),
          minute: Number.parseInt(match[5]!, 10),
          second: Number.parseInt(match[6]!, 10),
        },
        { overflow: "reject" },
      );
      if (/(?:Z|[+-]\d{2}:\d{2})$/.test(dtTmRaw)) {
        Temporal.Instant.from(dtTmRaw);
      }
      return date.toString();
    } catch (err) {
      throw new ImportValidationError(
        `Invalid calendar datetime "${dtTmRaw}" in ${fieldName}/DtTm`,
        {
          code: "CAMT053_INVALID_DATE",
          details: { field: fieldName, raw: dtTmRaw },
          cause: err,
        },
      );
    }
  }

  return null;
}

function parseCamtIsoDateString(raw: string, fieldName: string): Day {
  const trimmed = raw.trim();
  const dateMatch = CAMT_ISO_DATE_RE.exec(trimmed);
  if (dateMatch) {
    try {
      return Temporal.PlainDate.from(
        {
          year: Number.parseInt(dateMatch[1]!, 10),
          month: Number.parseInt(dateMatch[2]!, 10),
          day: Number.parseInt(dateMatch[3]!, 10),
        },
        { overflow: "reject" },
      ).toString();
    } catch (err) {
      throw new ImportValidationError(
        `Invalid calendar date "${trimmed}" in ${fieldName}`,
        { code: "CAMT053_INVALID_DATE", details: { field: fieldName, raw: trimmed }, cause: err },
      );
    }
  }
  const dtMatch = CAMT_ISO_DATETIME_RE.exec(trimmed);
  if (dtMatch) {
    try {
      const date = Temporal.PlainDate.from(
        {
          year: Number.parseInt(dtMatch[1]!, 10),
          month: Number.parseInt(dtMatch[2]!, 10),
          day: Number.parseInt(dtMatch[3]!, 10),
        },
        { overflow: "reject" },
      );
      Temporal.PlainTime.from(
        {
          hour: Number.parseInt(dtMatch[4]!, 10),
          minute: Number.parseInt(dtMatch[5]!, 10),
          second: Number.parseInt(dtMatch[6]!, 10),
        },
        { overflow: "reject" },
      );
      if (/(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
        Temporal.Instant.from(trimmed);
      }
      return date.toString();
    } catch (err) {
      throw new ImportValidationError(
        `Invalid calendar datetime "${trimmed}" in ${fieldName}`,
        { code: "CAMT053_INVALID_DATE", details: { field: fieldName, raw: trimmed }, cause: err },
      );
    }
  }
  throw new ImportValidationError(
    `Invalid CAMT.053 date "${trimmed}" in ${fieldName}`,
    { code: "CAMT053_INVALID_DATE", details: { field: fieldName, raw: trimmed } },
  );
}

function assertCamtPgBigInt(value: bigint, context: string): bigint {
  try {
    return assertPgBigInt(value, context);
  } catch (err) {
    if (err instanceof MoneyOverflowError) {
      throw new ImportValidationError(
        `Monetary amount overflow in ${context}: ${err.message}`,
        {
          code: "CAMT053_INVALID_AMOUNT",
          details: { context, reason: "MONEY_OVERFLOW" },
          cause: err,
        },
      );
    }
    throw err;
  }
}

function parseCamtAmountNode(
  node: unknown,
  fieldName: string,
): { readonly minor: bigint; readonly currency: Currency } {
  const rawAmt = getXmlText(node);
  const rawCcy = getXmlAttr(node, "Ccy");
  if (!rawAmt || !rawCcy) {
    throw new ImportValidationError(
      `CAMT.053 ${fieldName} is missing amount text or Ccy attribute`,
      { code: "CAMT053_TRUNCATED_FIELD", details: { field: fieldName } },
    );
  }
  if (!CAMT_NON_NEGATIVE_AMT_RE.test(rawAmt)) {
    throw new ImportValidationError(
      `Invalid CAMT.053 non-negative amount "${rawAmt}" in ${fieldName}`,
      {
        code: "CAMT053_INVALID_AMOUNT",
        details: { field: fieldName, raw: rawAmt, currency: rawCcy },
      },
    );
  }

  let currency: Currency;
  try {
    currency = normalizeCurrency(rawCcy);
  } catch (err) {
    throw new ImportValidationError(
      `Unsupported currency "${rawCcy}" in CAMT.053 ${fieldName}`,
      {
        code: "CAMT053_UNSUPPORTED_CURRENCY",
        details: { field: fieldName, currency: rawCcy },
        cause: err,
      },
    );
  }

  try {
    return {
      minor: assertPgBigInt(minor(rawAmt, currency), `CAMT.053 ${fieldName}`),
      currency,
    };
  } catch (err) {
    if (err instanceof ValidationError || err instanceof MoneyOverflowError) {
      throw new ImportValidationError(
        `Invalid CAMT.053 monetary amount "${rawAmt}" (${currency}) in ${fieldName}: ${err.message}`,
        {
          code: "CAMT053_INVALID_AMOUNT",
          details: {
            field: fieldName,
            raw: rawAmt,
            currency,
            ...(err instanceof MoneyOverflowError
              ? { reason: "MONEY_OVERFLOW" }
              : {}),
          },
          cause: err,
        },
      );
    }
    throw err;
  }
}

function parseCdtDbtInd(node: unknown, fieldName: string): "CRDT" | "DBIT" {
  const val = getXmlText(node);
  if (val === "CRDT" || val === "DBIT") {
    return val;
  }
  throw new ImportValidationError(
    `Invalid or missing CAMT.053 <CdtDbtInd> "${val ?? ""}" in ${fieldName}`,
    {
      code: val ? "CAMT053_INVALID_FORMAT" : "CAMT053_TRUNCATED_FIELD",
      details: { field: fieldName, value: val },
    },
  );
}

function parseOptionalRvslInd(node: unknown, fieldName: string): boolean {
  if (node === undefined || node === null) return false;
  const val = getXmlText(node);
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  throw new ImportValidationError(
    `Invalid CAMT.053 <RvslInd> "${val ?? ""}" in ${fieldName}`,
    {
      code: "CAMT053_INVALID_FORMAT",
      details: { field: fieldName, value: val },
    },
  );
}

function parseEntryStatus(node: unknown): "BOOK" | "PDNG" | "INFO" | "FUTR" {
  if (node === undefined || node === null) {
    throw new ImportValidationError(
      "CAMT.053 <Ntry> is missing required <Sts> status",
      { code: "CAMT053_TRUNCATED_FIELD" },
    );
  }
  let code: string | null = null;
  if (typeof node === "string") {
    code = getXmlText(node);
  } else if (isXmlRecord(node)) {
    code = getXmlText(node.Cd) ?? getXmlText(node);
  }
  if (code === "BOOK" || code === "PDNG" || code === "INFO" || code === "FUTR") {
    return code;
  }
  throw new ImportValidationError(
    `Unsupported or missing CAMT.053 entry status "${code ?? ""}"`,
    {
      code: code ? "CAMT053_INVALID_FORMAT" : "CAMT053_TRUNCATED_FIELD",
      details: { status: code },
    },
  );
}

function extractPartyName(partyContainer: unknown): string | null {
  if (!isXmlRecord(partyContainer)) return null;
  // camt.053.001.02..07: <Cdtr><Nm>...</Nm></Cdtr>
  const directNm = getXmlText(partyContainer.Nm);
  if (directNm) return directNm;
  // camt.053.001.08+: <Cdtr><Pty><Nm>...</Nm></Pty></Cdtr>
  if (isXmlRecord(partyContainer.Pty)) {
    const nestedNm = getXmlText(partyContainer.Pty.Nm);
    if (nestedNm) return nestedNm;
  }
  return null;
}

function extractTxDtlsPayee(
  txDtl: Record<string, unknown>,
  cdtDbtInd: "CRDT" | "DBIT",
): string {
  const rltdPties = txDtl.RltdPties;
  if (!isXmlRecord(rltdPties)) return "";
  const order =
    cdtDbtInd === "DBIT"
      ? [rltdPties.Cdtr, rltdPties.UltmtCdtr, rltdPties.Dbtr, rltdPties.UltmtDbtr]
      : [rltdPties.Dbtr, rltdPties.UltmtDbtr, rltdPties.Cdtr, rltdPties.UltmtCdtr];
  for (const candidate of order) {
    const nm = extractPartyName(candidate);
    if (nm) return nm;
  }
  return "";
}

function extractTxDtlsTitle(
  txDtl: Record<string, unknown>,
  fallbackTitle: string,
): string {
  const rmtInf = txDtl.RmtInf;
  if (isXmlRecord(rmtInf)) {
    const ustrdParts: string[] = [];
    for (const item of asXmlArray(rmtInf.Ustrd)) {
      const text = getXmlText(item);
      if (text) ustrdParts.push(text);
    }
    if (ustrdParts.length > 0) {
      return ustrdParts.join(" ").replace(/\s+/g, " ").trim();
    }

    for (const strd of asXmlArray(rmtInf.Strd)) {
      if (!isXmlRecord(strd)) continue;
      if (isXmlRecord(strd.CdtrRefInf)) {
        const ref = getXmlText(strd.CdtrRefInf.Ref);
        if (ref) return ref;
      }
      const addtlRmt = getXmlText(strd.AddtlRmtInf);
      if (addtlRmt) return addtlRmt;
    }
  }

  const addtlTxInf = getXmlText(txDtl.AddtlTxInf);
  if (addtlTxInf) return addtlTxInf;
  return fallbackTitle;
}

function extractTxDtlsSourceId(
  txDtl: Record<string, unknown>,
  fallbackRef: string | null,
): string | null {
  const refs = txDtl.Refs;
  if (isXmlRecord(refs)) {
    const candidates = [
      getXmlText(refs.AcctSvcrRef),
      getXmlText(refs.TxId),
      getXmlText(refs.EndToEndId),
      getXmlText(refs.InstrId),
      getXmlText(refs.MsgId),
    ];
    for (const ref of candidates) {
      if (ref && ref.toUpperCase() !== "NOTPROVIDED") {
        return ref;
      }
    }
  }
  return fallbackRef;
}

function extractTxDtlsAmountNode(
  txDtl: Record<string, unknown>,
  preferredCurrency?: Currency,
): unknown {
  const candidates: unknown[] = [];
  if (txDtl.Amt !== undefined) {
    candidates.push(txDtl.Amt);
  }
  if (isXmlRecord(txDtl.AmtDtls)) {
    if (
      isXmlRecord(txDtl.AmtDtls.TxAmt) &&
      txDtl.AmtDtls.TxAmt.Amt !== undefined
    ) {
      candidates.push(txDtl.AmtDtls.TxAmt.Amt);
    }
    if (
      isXmlRecord(txDtl.AmtDtls.CntrValAmt) &&
      txDtl.AmtDtls.CntrValAmt.Amt !== undefined
    ) {
      candidates.push(txDtl.AmtDtls.CntrValAmt.Amt);
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }
  if (preferredCurrency !== undefined) {
    for (const candidate of candidates) {
      const ccy = getXmlAttr(candidate, "Ccy")?.toUpperCase();
      if (ccy === preferredCurrency) {
        return candidate;
      }
    }
  }
  return candidates[0];
}

function parseCamt053FromParsed(
  preflight: XmlPreflightResult,
  parsed: Record<string, unknown>,
  maxRows: number = MAX_IMPORT_ROWS,
): StatementDetailedResult {
  if (
    preflight.rootLocalName !== "Document" ||
    !CAMT053_NAMESPACE_RE.test(preflight.rootNamespace)
  ) {
    throw new ImportValidationError(
      `Unsupported XML namespace "${preflight.rootNamespace}" on <${preflight.rootLocalName}> (expected urn:iso:std:iso:20022:tech:xsd:camt.053.001.XX)`,
      {
        code: "IMPORT_UNSUPPORTED_NAMESPACE",
        details: {
          rootElement: preflight.rootLocalName,
          namespace: preflight.rootNamespace,
        },
      },
    );
  }

  for (const ns of preflight.elementNamespaces) {
    if (ns !== preflight.rootNamespace) {
      throw new ImportValidationError(
        `Foreign XML namespace "${ns}" is not allowed inside CAMT.053 document`,
        {
          code: "IMPORT_UNSUPPORTED_NAMESPACE",
          details: { namespace: ns, expected: preflight.rootNamespace },
        },
      );
    }
  }

  const doc = parsed.Document;
  if (!isXmlRecord(doc) || !isXmlRecord(doc.BkToCstmrStmt)) {
    throw new ImportValidationError(
      "CAMT.053 document is missing <BkToCstmrStmt>",
      { code: "CAMT053_INVALID_FORMAT" },
    );
  }

  const stmts = asXmlArray(doc.BkToCstmrStmt.Stmt);
  if (stmts.length === 0) {
    throw new ImportValidationError(
      "CAMT.053 <BkToCstmrStmt> contains no <Stmt> elements",
      { code: "CAMT053_INVALID_FORMAT" },
    );
  }

  const rows: BankRow[] = [];
  let firstAccountIban: string | undefined;
  let firstCurrency: Currency | undefined;
  let firstOpeningBalance: StatementBalance | undefined;
  let lastClosingBalance: StatementBalance | undefined;

  for (let s = 0; s < stmts.length; s += 1) {
    const stmt = stmts[s];
    if (!isXmlRecord(stmt)) {
      throw new ImportValidationError(`Malformed CAMT.053 <Stmt> at index ${s}`, {
        code: "CAMT053_INVALID_FORMAT",
      });
    }

    if (firstAccountIban === undefined && isXmlRecord(stmt.Acct)) {
      if (isXmlRecord(stmt.Acct.Id)) {
        const iban = getXmlText(stmt.Acct.Id.IBAN);
        if (iban) {
          firstAccountIban = iban.replace(/\s+/g, "");
        } else if (isXmlRecord(stmt.Acct.Id.Othr)) {
          const othrId = getXmlText(stmt.Acct.Id.Othr.Id);
          if (othrId) firstAccountIban = othrId;
        }
      }
    }

    // Parse balances: require OPBD (or PRCD) and CLBD
    let opbd: StatementBalance | undefined;
    let prcd: StatementBalance | undefined;
    let clbd: StatementBalance | undefined;

    for (const bal of asXmlArray(stmt.Bal)) {
      if (!isXmlRecord(bal)) {
        throw new ImportValidationError("Malformed CAMT.053 <Bal> element", {
          code: "CAMT053_INVALID_FORMAT",
        });
      }
      const cdOrPrtry =
        isXmlRecord(bal.Tp) && isXmlRecord(bal.Tp.CdOrPrtry)
          ? bal.Tp.CdOrPrtry
          : null;
      const tpCode = cdOrPrtry ? getXmlText(cdOrPrtry.Cd) : null;
      const tpPrtry = cdOrPrtry ? getXmlText(cdOrPrtry.Prtry) : null;
      if (!tpCode && !tpPrtry) {
        throw new ImportValidationError(
          "CAMT.053 <Bal> is missing <Tp><CdOrPrtry><Cd> or <Prtry>",
          { code: "CAMT053_TRUNCATED_FIELD" },
        );
      }
      const balLabel = tpCode ?? `Prtry:${tpPrtry}`;

      const amt = parseCamtAmountNode(bal.Amt, `Stmt[${s}]/Bal(${balLabel})/Amt`);
      const cdtDbt = parseCdtDbtInd(bal.CdtDbtInd, `Stmt[${s}]/Bal(${balLabel})`);
      const signedMinor =
        cdtDbt === "DBIT" && amt.minor !== 0n ? -amt.minor : amt.minor;
      const balDate = parseCamtDateNode(bal.Dt, `Stmt[${s}]/Bal(${balLabel})/Dt`);

      const parsedBal: StatementBalance = {
        money: {
          minor: assertCamtPgBigInt(signedMinor, `CAMT.053 Bal(${balLabel})`),
          currency: amt.currency,
        },
        date: balDate,
      };

      if (tpCode === "OPBD") {
        if (opbd !== undefined) {
          throw new ImportValidationError(
            "Duplicate OPBD opening balance in CAMT.053 <Stmt>",
            { code: "CAMT053_INVALID_FORMAT", details: { statementIndex: s } },
          );
        }
        opbd = parsedBal;
      } else if (tpCode === "PRCD") {
        if (prcd !== undefined) {
          throw new ImportValidationError(
            "Duplicate PRCD opening balance in CAMT.053 <Stmt>",
            { code: "CAMT053_INVALID_FORMAT", details: { statementIndex: s } },
          );
        }
        prcd = parsedBal;
      } else if (tpCode === "CLBD") {
        if (clbd !== undefined) {
          throw new ImportValidationError(
            "Duplicate CLBD closing balance in CAMT.053 <Stmt>",
            { code: "CAMT053_INVALID_FORMAT", details: { statementIndex: s } },
          );
        }
        clbd = parsedBal;
      }
    }

    const openingBal = opbd ?? prcd;
    const closingBal = clbd;

    if (!openingBal || !closingBal) {
      throw new ImportValidationError(
        "CAMT.053 <Stmt> is missing required opening (OPBD/PRCD) or closing (CLBD) booked balance",
        {
          code: "CAMT053_TRUNCATED_FIELD",
          details: {
            statementIndex: s,
            hasOpening: Boolean(openingBal),
            hasClosing: Boolean(closingBal),
          },
        },
      );
    }

    if (openingBal.money.currency !== closingBal.money.currency) {
      throw new ImportValidationError(
        `CAMT.053 balance currency mismatch: opening=${openingBal.money.currency}, closing=${closingBal.money.currency}`,
        {
          code: "CAMT053_CURRENCY_MISMATCH",
          details: {
            openingCurrency: openingBal.money.currency,
            closingCurrency: closingBal.money.currency,
          },
        },
      );
    }

    const stmtCurrency = openingBal.money.currency;
    if (firstCurrency === undefined) firstCurrency = stmtCurrency;
    if (firstOpeningBalance === undefined) firstOpeningBalance = openingBal;
    lastClosingBalance = closingBal;

    let stmtBookedSum = 0n;
    const entries = asXmlArray(stmt.Ntry);

    for (let e = 0; e < entries.length; e += 1) {
      const ntry = entries[e];
      if (!isXmlRecord(ntry)) {
        throw new ImportValidationError(
          `Malformed CAMT.053 <Ntry> at index ${e}`,
          { code: "CAMT053_INVALID_FORMAT", details: { entryIndex: e } },
        );
      }

      const status = parseEntryStatus(ntry.Sts);
      if (status !== "BOOK") {
        // Ignore PDNG / INFO / FUTR entries cleanly
        continue;
      }

      const entryAmt = parseCamtAmountNode(ntry.Amt, `Stmt[${s}]/Ntry[${e}]/Amt`);
      if (entryAmt.currency !== stmtCurrency) {
        throw new ImportValidationError(
          `CAMT.053 entry currency (${entryAmt.currency}) does not match statement currency (${stmtCurrency})`,
          {
            code: "CAMT053_CURRENCY_MISMATCH",
            details: {
              entryIndex: e,
              entryCurrency: entryAmt.currency,
              statementCurrency: stmtCurrency,
            },
          },
        );
      }

      const entryCdtDbt = parseCdtDbtInd(
        ntry.CdtDbtInd,
        `Stmt[${s}]/Ntry[${e}]`,
      );
      // Validate <RvslInd> if present. Per ISO 20022 camt.053 XSD, <CdtDbtInd> already
      // conveys the signed impact of this entry on the account balance.
      parseOptionalRvslInd(ntry.RvslInd, `Stmt[${s}]/Ntry[${e}]`);

      const entrySignedMinor = assertCamtPgBigInt(
        entryCdtDbt === "DBIT" && entryAmt.minor !== 0n
          ? -entryAmt.minor
          : entryAmt.minor,
        `CAMT.053 Ntry[${e}]`,
      );

      const bookgDay = parseCamtDateNode(
        ntry.BookgDt,
        `Stmt[${s}]/Ntry[${e}]/BookgDt`,
      );
      if (!bookgDay) {
        throw new ImportValidationError(
          `CAMT.053 booked <Ntry> at index ${e} is missing required <BookgDt>`,
          { code: "CAMT053_TRUNCATED_FIELD", details: { entryIndex: e } },
        );
      }

      const valDay = parseCamtDateNode(
        ntry.ValDt,
        `Stmt[${s}]/Ntry[${e}]/ValDt`,
      );

      const entryRef =
        getXmlText(ntry.AcctSvcrRef) || getXmlText(ntry.NtryRef) || null;
      const entryTitle = getXmlText(ntry.AddtlNtryInf) ?? "";

      const txDtlsList: Record<string, unknown>[] = [];
      for (const ntryDtl of asXmlArray(ntry.NtryDtls)) {
        if (!isXmlRecord(ntryDtl)) continue;
        for (const txDtl of asXmlArray(ntryDtl.TxDtls)) {
          if (!isXmlRecord(txDtl)) {
            throw new ImportValidationError(
              `Malformed CAMT.053 <TxDtls> in entry ${e}`,
              { code: "CAMT053_INVALID_FORMAT", details: { entryIndex: e } },
            );
          }
          txDtlsList.push(txDtl);
        }
      }

      if (txDtlsList.length === 0) {
        if (rows.length + 1 > maxRows) {
          throw new ImportLimitError(
            `Statement row count exceeds maximum allowed limit of ${maxRows}`,
            {
              statusCode: 413,
              code: "IMPORT_TOO_MANY_ROWS",
              details: { rows: rows.length + 1, maxRows },
            },
          );
        }
        rows.push({
          sourceId: entryRef,
          booked: bookgDay,
          occurred: valDay,
          amount: { minor: entrySignedMinor, currency: stmtCurrency },
          payee: "",
          title: entryTitle,
        });
      } else if (txDtlsList.length === 1) {
        if (rows.length + 1 > maxRows) {
          throw new ImportLimitError(
            `Statement row count exceeds maximum allowed limit of ${maxRows}`,
            {
              statusCode: 413,
              code: "IMPORT_TOO_MANY_ROWS",
              details: { rows: rows.length + 1, maxRows },
            },
          );
        }
        const txDtl = txDtlsList[0]!;
        const txAmtNode = extractTxDtlsAmountNode(txDtl, stmtCurrency);
        if (txAmtNode !== undefined) {
          const txAmt = parseCamtAmountNode(
            txAmtNode,
            `Stmt[${s}]/Ntry[${e}]/TxDtls[0]/Amt`,
          );
          if (txAmt.currency === stmtCurrency) {
            const txCdtDbt =
              txDtl.CdtDbtInd !== undefined
                ? parseCdtDbtInd(
                    txDtl.CdtDbtInd,
                    `Stmt[${s}]/Ntry[${e}]/TxDtls[0]`,
                  )
                : entryCdtDbt;
            const txSigned =
              txCdtDbt === "DBIT" && txAmt.minor !== 0n
                ? -txAmt.minor
                : txAmt.minor;
            if (txSigned !== entrySignedMinor) {
              throw new ImportValidationError(
                `CAMT.053 single <TxDtls> amount (${txSigned}) does not match parent <Ntry> amount (${entrySignedMinor})`,
                {
                  code: "CAMT053_ENTRY_DETAIL_MISMATCH",
                  details: {
                    entryIndex: e,
                    entryMinor: entrySignedMinor.toString(),
                    detailMinor: txSigned.toString(),
                  },
                },
              );
            }
          }
        }

        rows.push({
          sourceId: extractTxDtlsSourceId(txDtl, entryRef),
          booked: bookgDay,
          occurred: valDay,
          amount: { minor: entrySignedMinor, currency: stmtCurrency },
          payee: extractTxDtlsPayee(txDtl, entryCdtDbt),
          title: extractTxDtlsTitle(txDtl, entryTitle),
        });
      } else {
        // Multi-TxDtls batch entry: emit individual detail rows ONLY if their exact
        // signed sum equals the parent <Ntry> amount (zero double-counting).
        let batchSum = 0n;
        const batchRows: BankRow[] = [];

        for (let t = 0; t < txDtlsList.length; t += 1) {
          if (rows.length + batchRows.length + 1 > maxRows) {
            throw new ImportLimitError(
              `Statement row count exceeds maximum allowed limit of ${maxRows}`,
              {
                statusCode: 413,
                code: "IMPORT_TOO_MANY_ROWS",
                details: { rows: rows.length + batchRows.length + 1, maxRows },
              },
            );
          }
          const txDtl = txDtlsList[t]!;
          const txAmtNode = extractTxDtlsAmountNode(txDtl, stmtCurrency);
          if (txAmtNode === undefined) {
            throw new ImportValidationError(
              `CAMT.053 batch <Ntry> ${e} detail ${t} is missing transaction amount`,
              {
                code: "CAMT053_ENTRY_DETAIL_MISMATCH",
                details: { entryIndex: e, detailIndex: t },
              },
            );
          }

          const txAmt = parseCamtAmountNode(
            txAmtNode,
            `Stmt[${s}]/Ntry[${e}]/TxDtls[${t}]/Amt`,
          );
          if (txAmt.currency !== stmtCurrency) {
            throw new ImportValidationError(
              `CAMT.053 batch <TxDtls> currency (${txAmt.currency}) does not match statement currency (${stmtCurrency})`,
              {
                code: "CAMT053_CURRENCY_MISMATCH",
                details: {
                  entryIndex: e,
                  detailIndex: t,
                  detailCurrency: txAmt.currency,
                  statementCurrency: stmtCurrency,
                },
              },
            );
          }

          const txCdtDbt =
            txDtl.CdtDbtInd !== undefined
              ? parseCdtDbtInd(
                  txDtl.CdtDbtInd,
                  `Stmt[${s}]/Ntry[${e}]/TxDtls[${t}]`,
                )
              : entryCdtDbt;
          const txSigned = assertCamtPgBigInt(
            txCdtDbt === "DBIT" && txAmt.minor !== 0n
              ? -txAmt.minor
              : txAmt.minor,
            `CAMT.053 Ntry[${e}]/TxDtls[${t}]`,
          );
          batchSum = assertCamtPgBigInt(batchSum + txSigned, "CAMT.053 batch sum");

          let txOccurred: Day | null = valDay;
          if (isXmlRecord(txDtl.RltdDts)) {
            const txDateStr =
              getXmlText(txDtl.RltdDts.IntrBkSttlmDt) ??
              getXmlText(txDtl.RltdDts.TxDtTm);
            if (txDateStr) {
              txOccurred = parseCamtIsoDateString(
                txDateStr,
                `Stmt[${s}]/Ntry[${e}]/TxDtls[${t}]/RltdDts`,
              );
            }
          }

          batchRows.push({
            sourceId: extractTxDtlsSourceId(txDtl, entryRef),
            booked: bookgDay,
            occurred: txOccurred,
            amount: { minor: txSigned, currency: stmtCurrency },
            payee: extractTxDtlsPayee(txDtl, txCdtDbt),
            title: extractTxDtlsTitle(txDtl, entryTitle),
          });
        }

        if (batchSum !== entrySignedMinor) {
          throw new ImportValidationError(
            `CAMT.053 batch <Ntry> ${e} detail sum (${batchSum}) does not match parent <Ntry> amount (${entrySignedMinor})`,
            {
              code: "CAMT053_ENTRY_DETAIL_MISMATCH",
              details: {
                entryIndex: e,
                entryMinor: entrySignedMinor.toString(),
                detailsSumMinor: batchSum.toString(),
              },
            },
          );
        }

        rows.push(...batchRows);
      }

      stmtBookedSum = assertCamtPgBigInt(
        stmtBookedSum + entrySignedMinor,
        "CAMT.053 statement booked sum",
      );
    }

    const expectedClosing = assertCamtPgBigInt(
      openingBal.money.minor + stmtBookedSum,
      "CAMT.053 expected closing balance",
    );
    if (expectedClosing !== closingBal.money.minor) {
      throw new ImportValidationError(
        `CAMT.053 balance mismatch in statement ${s}: opening (${openingBal.money.minor}) + booked entries (${stmtBookedSum}) = ${expectedClosing}, but closing balance is ${closingBal.money.minor} (${stmtCurrency})`,
        {
          code: "CAMT053_BALANCE_MISMATCH",
          details: {
            statementIndex: s,
            openingMinor: openingBal.money.minor.toString(),
            entriesSumMinor: stmtBookedSum.toString(),
            expectedClosingMinor: expectedClosing.toString(),
            actualClosingMinor: closingBal.money.minor.toString(),
            currency: stmtCurrency,
          },
        },
      );
    }
  }

  return {
    format: "camt053",
    rows,
    ...(firstAccountIban !== undefined ? { accountIban: firstAccountIban } : {}),
    ...(firstCurrency !== undefined ? { currency: firstCurrency } : {}),
    ...(firstOpeningBalance !== undefined
      ? { openingBalance: firstOpeningBalance }
      : {}),
    ...(lastClosingBalance !== undefined
      ? { closingBalance: lastClosingBalance }
      : {}),
  };
}

/**
 * Parses an ISO 20022 CAMT.053 XML bank statement with full XML security
 * pre-flight, zero entity expansion, exact bigint money parsing, BOOK-only
 * filtering, zero double-counting of `<TxDtls>`, and strict balance verification.
 */
export function parseCamt053(
  bytes: Uint8Array,
  maxRows: number = MAX_IMPORT_ROWS,
): StatementDetailedResult {
  const { preflight, parsed } = parseSafeXmlBytes(bytes, MAX_XML_DEPTH);
  return parseCamt053FromParsed(preflight, parsed, maxRows);
}

/**
 * Auto-detects and parses a bank statement (MT940, CAMT.053 XML, OFX 2.x XML,
 * or OFX 1.x SGML) synchronously, returning full metadata and reconciled rows.
 * Rejects any malformed, adversarial, or unbalanced statement with zero rows.
 */
export function readStatementDetailed(
  bytes: Uint8Array,
): StatementDetailedResult {
  assertImportSize(bytes, MAX_IMPORT_BYTES);

  if (bytes.byteLength === 0) {
    throw new ImportValidationError("Bank statement file is empty", {
      code: "IMPORT_EMPTY_FILE",
    });
  }

  for (const magic of FORBIDDEN_BINARY_MAGICS) {
    if (startsWithMagic(bytes, magic)) {
      throw new ImportValidationError(
        "Unsupported binary file format. Supported bank statements: MT940, CAMT.053 (XML), OFX 1.x/2.x.",
        { code: "IMPORT_UNSUPPORTED_FORMAT" },
      );
    }
  }

  const isUtf16Bom =
    bytes.byteLength >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff));

  if (isUtf16Bom) {
    // Decode UTF-16 BOM text and route through XML pre-flight (catches UTF-16 DOCTYPE/XXE)
    const xmlText = decodeXmlBytes(bytes, MAX_IMPORT_BYTES);
    const trimmed = xmlText.trimStart();
    if (trimmed.startsWith("<")) {
      const preflight = preflightXml(xmlText, MAX_XML_DEPTH);
      const { parsed } = parsePreflightedXml(xmlText, preflight, MAX_XML_DEPTH);
      if (preflight.rootLocalName === "Document") {
        return parseCamt053FromParsed(preflight, parsed, MAX_IMPORT_ROWS);
      }
      if (preflight.rootLocalName === "OFX") {
        const ofx = parseOfx2XmlFromParsed(preflight, parsed, MAX_IMPORT_ROWS);
        return {
          format: "ofx",
          rows: ofx.rows,
          ...(ofx.accountId !== undefined ? { accountIban: ofx.accountId } : {}),
          currency: ofx.currency,
          ...(ofx.closingBalance !== undefined
            ? { closingBalance: ofx.closingBalance }
            : {}),
        };
      }
      throw new ImportValidationError(
        `Unsupported XML statement root <${preflight.rootLocalName}>`,
        {
          code: "IMPORT_UNSUPPORTED_NAMESPACE",
          details: {
            rootElement: preflight.rootLocalName,
            namespace: preflight.rootNamespace,
          },
        },
      );
    }
    throw new ImportValidationError(
      "Unsupported UTF-16 bank statement format",
      { code: "IMPORT_UNSUPPORTED_FORMAT" },
    );
  }

  let start = 0;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }

  // Non-UTF-16 text statements MUST NOT contain NUL bytes; simultaneously locate
  // the first non-whitespace byte so arbitrarily long leading whitespace cannot mask format detection.
  let firstNonWs = -1;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) {
      throw new ImportValidationError(
        "Binary NUL bytes are forbidden in bank statement files",
        { code: "IMPORT_BINARY_CONTENT_FORBIDDEN" },
      );
    }
    if (
      firstNonWs === -1 &&
      i >= start &&
      b !== 0x20 &&
      b !== 0x09 &&
      b !== 0x0a &&
      b !== 0x0d
    ) {
      firstNonWs = i;
    }
  }

  if (firstNonWs === -1) {
    throw new ImportValidationError("Bank statement file is empty", {
      code: "IMPORT_EMPTY_FILE",
    });
  }

  const peekLen = Math.min(bytes.byteLength - firstNonWs, 512);
  let trimmedPeek = "";
  for (let i = 0; i < peekLen; i += 1) {
    const b = bytes[firstNonWs + i]!;
    trimmedPeek += b < 0x80 ? String.fromCharCode(b) : " ";
  }

  // 1) XML statements (CAMT.053 or OFX 2.x or foreign/malicious XML)
  if (trimmedPeek.startsWith("<")) {
    const xmlText = decodeXmlBytes(bytes, MAX_IMPORT_BYTES);
    assertNoDoctypeOrEntity(xmlText);
    const preflight = preflightXml(xmlText, MAX_XML_DEPTH);
    const { parsed } = parsePreflightedXml(xmlText, preflight, MAX_XML_DEPTH);

    if (preflight.rootLocalName === "Document") {
      return parseCamt053FromParsed(preflight, parsed, MAX_IMPORT_ROWS);
    }
    if (preflight.rootLocalName === "OFX") {
      const ofx = parseOfx2XmlFromParsed(preflight, parsed, MAX_IMPORT_ROWS);
      return {
        format: "ofx",
        rows: ofx.rows,
        ...(ofx.accountId !== undefined ? { accountIban: ofx.accountId } : {}),
        currency: ofx.currency,
        ...(ofx.closingBalance !== undefined
          ? { closingBalance: ofx.closingBalance }
          : {}),
      };
    }

    throw new ImportValidationError(
      `Unsupported XML statement root <${preflight.rootLocalName}>`,
      {
        code: "IMPORT_UNSUPPORTED_NAMESPACE",
        details: {
          rootElement: preflight.rootLocalName,
          namespace: preflight.rootNamespace,
        },
      },
    );
  }

  // 2) OFX 1.x SGML bank profile
  if (/^OFXHEADER\s*:/i.test(trimmedPeek)) {
    const ofx = parseOfxDetailed(bytes, MAX_IMPORT_ROWS);
    return {
      format: "ofx",
      rows: ofx.rows,
      ...(ofx.accountId !== undefined ? { accountIban: ofx.accountId } : {}),
      currency: ofx.currency,
      ...(ofx.closingBalance !== undefined
        ? { closingBalance: ofx.closingBalance }
        : {}),
    };
  }

  // 3) MT940 (raw `:20:` or SWIFT FIN envelope `{1:...}{2:...}{4:` or leading `-` before `:20:`)
  if (
    /^:20:/.test(trimmedPeek) ||
    /^\{[1-4]:/.test(trimmedPeek) ||
    /^-\s*\r?\n\s*:20:/.test(trimmedPeek)
  ) {
    const mt = parseMt940Detailed(bytes, MAX_IMPORT_ROWS);
    return {
      format: "mt940",
      rows: mt.rows,
      ...(mt.accountIban !== undefined ? { accountIban: mt.accountIban } : {}),
      currency: mt.currency,
      openingBalance: {
        money: mt.openingBalance.money,
        date: mt.openingBalance.date,
      },
      closingBalance: {
        money: mt.closingBalance.money,
        date: mt.closingBalance.date,
      },
    };
  }

  throw new ImportValidationError(
    "Unsupported or unrecognized bank statement format. Supported standards: MT940, CAMT.053 (ISO 20022 XML), OFX 1.x/2.x.",
    { code: "IMPORT_UNSUPPORTED_FORMAT" },
  );
}

/**
 * Synchronous entrypoint parsing MT940, CAMT.053, OFX 2.x, or OFX 1.x bank
 * statements into canonical `BankRow[]`. Throws on any security, structural,
 * or balance-reconciliation failure with zero rows returned.
 */
export function readStatement(bytes: Uint8Array): BankRow[] {
  return readStatementDetailed(bytes).rows;
}

/**
 * Internal worker entrypoint executed inside `runIsolatedParser`.
 * @internal
 */
export function __parseStatementInWorker(bytes: Uint8Array): BankRow[] {
  return readStatement(bytes);
}

/**
 * Internal worker entrypoint executed inside `runIsolatedParser`.
 * @internal
 */
export function __parseStatementDetailedInWorker(
  bytes: Uint8Array,
): StatementDetailedResult {
  return readStatementDetailed(bytes);
}

/**
 * Executes `readStatement` inside an isolated, no-network, memory-capped
 * (256 MiB), timeout-bounded (10 s) Node `--permission` child process.
 */
export async function readStatementIsolated(
  bytes: Uint8Array,
  options?: ReadStatementIsolatedOptions,
): Promise<BankRow[]> {
  const maxBytes = options?.maxBytes ?? MAX_IMPORT_BYTES;
  assertImportSize(bytes, maxBytes);

  return runIsolatedParser<undefined, BankRow[]>({
    moduleUrl: import.meta.url,
    exportName: "__parseStatementInWorker",
    bytes,
    maxInputBytes: maxBytes,
    timeoutMs: options?.timeoutMs ?? PARSE_TIMEOUT_MS,
    maxOldSpaceMb: options?.maxOldSpaceMb ?? WORKER_MAX_OLD_SPACE_MB,
  });
}

/**
 * Executes `readStatementDetailed` inside an isolated Node `--permission`
 * worker process for the API upload pipeline.
 */
export async function readStatementDetailedIsolated(
  bytes: Uint8Array,
  options?: ReadStatementIsolatedOptions,
): Promise<StatementDetailedResult> {
  const maxBytes = options?.maxBytes ?? MAX_IMPORT_BYTES;
  assertImportSize(bytes, maxBytes);

  return runIsolatedParser<undefined, StatementDetailedResult>({
    moduleUrl: import.meta.url,
    exportName: "__parseStatementDetailedInWorker",
    bytes,
    maxInputBytes: maxBytes,
    timeoutMs: options?.timeoutMs ?? PARSE_TIMEOUT_MS,
    maxOldSpaceMb: options?.maxOldSpaceMb ?? WORKER_MAX_OLD_SPACE_MB,
  });
}
