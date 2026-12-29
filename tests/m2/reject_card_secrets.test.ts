import crypto from "node:crypto";
import { Writable } from "node:stream";
import {
  TextWriter,
  Uint8ArrayReader,
  ZipReader,
} from "../../packages/imports/node_modules/@zip.js/zip.js/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import {
  isMethodExpired,
  lastDayOfExpiryMonth,
  type MethodInput,
  saveMethod,
} from "../../apps/api/src/methods.js";
import { buildServer, sanitizeUrlForLogging } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  detectCardSecretInText,
  isForbiddenCardSecretKey,
  maskCardSecretsInImportedText,
  validateAsciiLast4,
} from "../../packages/core/src/cardSecrets.js";
import {
  type Ctx,
  type Id,
  ValidationError,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function unzipAllEntries(
  zipBytes: Uint8Array,
): Promise<Map<string, { readonly bytes: Uint8Array; readonly text: string }>> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes));
  try {
    const entries = await reader.getEntries();
    const out = new Map<
      string,
      { readonly bytes: Uint8Array; readonly text: string }
    >();
    for (const entry of entries) {
      if (entry.directory || !entry.getData) continue;
      const text = await entry.getData(new TextWriter());
      out.set(entry.filename, {
        bytes: new Uint8Array(Buffer.from(text, "utf8")),
        text,
      });
    }
    return out;
  } finally {
    await reader.close();
  }
}

describe("M2-07 · Card secret rejection, ASCII last4, expiry, and import masking (unit)", () => {
  it("rejects PAN sequences (spaced, hyphenated, compact, Unicode digits) and CVV/PIN patterns with 422 CARD_SECRET_FORBIDDEN without echoing secrets", () => {
    const forbiddenSamples: Array<[string, string]> = [
      ["spaced Visa PAN", "Karta 4111 1111 1111 1111 mBank"],
      ["hyphenated Mastercard PAN", "5500-0000-0000-0004 firmowa"],
      ["compact Amex PAN", "Amex 378282246310005"],
      ["dotted PAN", "4539.8821.7743.9912"],
      ["Unicode Arabic-Indic PAN", "Karta ٤١١١ ١١١١ ١١١١ ١١١١"],
      ["embedded CVV", "Moja Visa CVV 739"],
      ["embedded CVC2 with colon", "Card CVC2: 4821"],
      ["embedded security code", "Karta security code 918"],
      ["embedded Polish security code", "Karta kod zabezpieczający 842"],
      ["embedded PIN", "Karta debetowa PIN 8642"],
      ["reverse CVV order", "739 CVV"],
    ];

    for (const [desc, sample] of forbiddenSamples) {
      let caught: unknown = null;
      try {
        assertNoCardSecretsInText(sample, "label");
      } catch (err) {
        caught = err;
      }
      expect(caught, desc).toBeInstanceOf(ValidationError);
      const ve = caught as ValidationError;
      expect(ve.statusCode, desc).toBe(422);
      expect(ve.code, desc).toBe("CARD_SECRET_FORBIDDEN");
      expect(ve.message, desc).not.toContain("4111");
      expect(ve.message, desc).not.toContain("5500");
      expect(ve.message, desc).not.toContain("378282246310005");
      expect(ve.message, desc).not.toContain("739");
      expect(ve.message, desc).not.toContain("8642");
    }

    // Legitimate strings including Polish IBAN (26 digits), dates, merchant numbers, and words containing 'pin' stay accepted
    const safeSamples = [
      "mBank Visa •••• 0042",
      "Biedronka 1042 Warszawa",
      "Przelew PL61 1090 1014 0000 0712 1981 2874",
      "Rachunek 61 1090 1014 0000 0712 1981 2874",
      "FV/2026/03/0123 zakupy",
      "Shipping 1234 order",
      "Apple Pay telefon",
      "Zlecenie stałe czynsz 2026-03-01",
    ];
    for (const safe of safeSamples) {
      expect(() => assertNoCardSecretsInText(safe, "label")).not.toThrow();
    }
  });

  it("rejects forbidden card keys and unknown keys before any processing", () => {
    for (const key of [
      "pan",
      "cardNumber",
      "card_number",
      "cvv",
      "cvc",
      "cvv2",
      "securityCode",
      "security_code",
      "pin",
      "fullNumber",
      "track1",
      "track2",
    ]) {
      expect(() =>
        assertNoForbiddenCardKeys({ label: "Visa", [key]: "4111" }),
      ).toThrowError(ValidationError);
    }

    const allowed = new Set(["label", "accountId"]);
    expect(() =>
      assertNoForbiddenCardKeys({ label: "Visa", extraField: "x" }, allowed),
    ).toThrowError(ValidationError);
  });

  it("enforces strictly 4 ASCII digits for card last4 (preserving leading zeros) and optional last4 for non-card kinds", () => {
    expect(validateAsciiLast4("0042", "physical")).toBe("0042");
    expect(validateAsciiLast4("0000", "virtual")).toBe("0000");
    expect(validateAsciiLast4(null, "apple_pay")).toBeNull();
    expect(validateAsciiLast4(undefined, "google_pay")).toBeNull();
    expect(validateAsciiLast4(null, "paypal")).toBeNull();
    expect(validateAsciiLast4(undefined, "standing_order")).toBeNull();
    expect(validateAsciiLast4("0042", "apple_pay")).toBe("0042");

    // Cards require last4
    expect(() => validateAsciiLast4(null, "physical")).toThrow(ValidationError);
    expect(() => validateAsciiLast4(undefined, "virtual")).toThrow(
      ValidationError,
    );

    // Reject extra digits, short digits, non-ASCII digits, whitespace
    for (const bad of ["12345", "41111111", "42", "٠٠٤٢", "0042 ", "abcd"]) {
      expect(() => validateAsciiLast4(bad, "physical")).toThrow(
        ValidationError,
      );
      expect(() => validateAsciiLast4(bad, "paypal")).toThrow(ValidationError);
    }
  });

  it("masks PAN sequences to at most ****+last4 and strips CVV/PIN in imported bank text while preserving 26-digit IBANs", () => {
    expect(
      maskCardSecretsInImportedText("ZAKUP KARTA 4539 8821 7743 0042 BIEDRONKA"),
    ).toBe("ZAKUP KARTA ****0042 BIEDRONKA");

    expect(
      maskCardSecretsInImportedText("CARD 5425-2334-3010-9903 CVV 739 SKLEP"),
    ).toBe("CARD ****9903 [REDACTED] SKLEP");

    expect(
      maskCardSecretsInImportedText("Karta PIN 8642 Amex 378282246310005"),
    ).toBe("Karta [REDACTED] Amex ****0005");

    // 26-digit Polish IBAN must remain intact
    const ibanLine = "PRZELEW PL61 1090 1014 0000 0712 1981 2874 CZYNSZ";
    expect(maskCardSecretsInImportedText(ibanLine)).toBe(ibanLine);
  });

  it("evaluates expiry_month validity strictly through the last calendar day of the month (including leap years)", () => {
    expect(lastDayOfExpiryMonth("2026-02")).toBe("2026-02-28");
    expect(lastDayOfExpiryMonth("2028-02")).toBe("2028-02-29");
    expect(lastDayOfExpiryMonth("2026-04")).toBe("2026-04-30");
    expect(lastDayOfExpiryMonth("2026-12")).toBe("2026-12-31");

    expect(isMethodExpired("2026-02", "2026-02-28")).toBe(false);
    expect(isMethodExpired("2026-02", "2026-03-01")).toBe(true);
    expect(isMethodExpired("2028-02", "2028-02-29")).toBe(false);
    expect(isMethodExpired("2028-02", "2028-03-01")).toBe(true);
    expect(isMethodExpired(null, "2030-01-01")).toBe(false);
  });

  it("blocks trailing-date/expiry/amount PAN bypasses, Unicode separators, and slashes without false positives on dates, timestamps, or alphanumeric IBANs", () => {
    const bypassVectors: Array<[string, string, string]> = [
      [
        "PAN followed by MM.YY expiry",
        "Karta 4111 1111 1111 1111 08.27",
        "Karta ****1111 08.27",
      ],
      [
        "PAN followed by 4-digit year",
        "Visa 4111 1111 1111 1111 2027",
        "Visa ****1111 2027",
      ],
      [
        "PAN followed by ISO booking date",
        "ZAKUP KARTA 4539 8821 7743 0042 2026-03-12",
        "ZAKUP KARTA ****0042 2026-03-12",
      ],
      [
        "PAN followed by decimal amount",
        "4539 8821 7743 0042 55.00",
        "****0042 55.00",
      ],
      [
        "PAN followed by MM/YY expiry",
        "4539 8821 7743 0042 08/27",
        "****0042 08/27",
      ],
      [
        "PAN followed by MM-YY expiry",
        "4539 8821 7743 0042 08-27",
        "****0042 08-27",
      ],
      [
        "en-dash separated PAN",
        "Karta 4111–1111–1111–1111",
        "Karta ****1111",
      ],
      [
        "em-dash separated PAN",
        "Karta 4111—1111—1111—1111",
        "Karta ****1111",
      ],
      [
        "non-breaking hyphen PAN",
        "Karta 4111\u20111111\u20111111\u20111111",
        "Karta ****1111",
      ],
      [
        "thin space separated PAN",
        "Karta 4111\u20091111\u20091111\u20091111",
        "Karta ****1111",
      ],
      [
        "narrow no-break space PAN",
        "Karta 4111\u202F1111\u202F1111\u202F1111",
        "Karta ****1111",
      ],
      [
        "slash separated PAN",
        "Karta 4111/1111/1111/1111",
        "Karta ****1111",
      ],
      [
        "spaced hyphen PAN",
        "Karta 4111 - 1111 - 1111 - 1111",
        "Karta ****1111",
      ],
    ];

    for (const [desc, input, expectedMasked] of bypassVectors) {
      expect(() => assertNoCardSecretsInText(input, "label"), desc).toThrow(
        ValidationError,
      );
      expect(maskCardSecretsInImportedText(input), desc).toBe(expectedMasked);
    }

    const legitimateFinancialStrings = [
      "Czynsz 2026-03-01 - 2026-03-31",
      "Opłata za okres 01.03.2026 - 31.03.2026",
      "Faktura 2026-03-12 12345",
      "12.03.2026 14.30.00",
      "GB29 NWBK 6016 1331 9268 19",
      "DE89 3704 0044 0532 0130 00",
      "PL61 1090 1014 0000 0712 1981 2874",
    ];
    for (const safe of legitimateFinancialStrings) {
      expect(() => assertNoCardSecretsInText(safe, "label"), safe).not.toThrow();
      expect(maskCardSecretsInImportedText(safe), safe).toBe(safe);
    }
  });

  it("handles astral Unicode emojis and overlapping CVV/PIN + PAN intervals without crashing or leaking digits", () => {
    expect(maskCardSecretsInImportedText("💳 4539 8821 7743 0042")).toBe(
      "💳 ****0042",
    );
    expect(maskCardSecretsInImportedText("💳 4539 8821 7743 0042 SKLEP")).toBe(
      "💳 ****0042 SKLEP",
    );
    expect(
      maskCardSecretsInImportedText("💳 2026-03-01 4539 8821 7743 0042 SKLEP"),
    ).toBe("💳 2026-03-01 ****0042 SKLEP");
    expect(maskCardSecretsInImportedText("💳CVV 739")).toBe("💳[REDACTED]");

    for (const overlapping of [
      "CVV 4539 8821 7743 0042",
      "PIN 4539 8821 7743 0042",
    ]) {
      const masked = maskCardSecretsInImportedText(overlapping);
      expect(masked, overlapping).toBe("[REDACTED]");
      expect(masked, overlapping).not.toContain("4539");
      expect(masked, overlapping).not.toContain("8821");
      expect(masked, overlapping).not.toContain("7743");
      expect(masked, overlapping).not.toContain("0042");
    }
    expect(
      maskCardSecretsInImportedText("SKLEP CVV 4539 8821 7743 0042 KONIEC"),
    ).toBe("SKLEP [REDACTED] KONIEC");
  });

  it("sanitizes forbidden card query keys and percent-encoded path secrets before logging", () => {
    for (const k of [
      "cvn",
      "card_pin",
      "security-code",
      "cardNumber",
      "PAN",
      "track2",
    ]) {
      expect(isForbiddenCardSecretKey(k), k).toBe(true);
    }
    for (const ok of ["accountId", "view", "day", "includeArchived"]) {
      expect(isForbiddenCardSecretKey(ok), ok).toBe(false);
    }

    const sanitizedQuery = sanitizeUrlForLogging(
      "/api/v1/payment-methods?cvn=739&card_pin=8642&security-code=918&view=all",
    );
    expect(sanitizedQuery).not.toContain("739");
    expect(sanitizedQuery).not.toContain("8642");
    expect(sanitizedQuery).not.toContain("918");
    expect(sanitizedQuery).toContain("view=all");

    expect(
      sanitizeUrlForLogging(
        "/api/v1/payment-methods/4539%208821%207743%209912",
      ),
    ).toBe("/api/v1/payment-methods/****9912");

    expect(sanitizeUrlForLogging("/api/v1/payment-methods/CVV%20739")).toBe(
      "/api/v1/payment-methods/[REDACTED]",
    );

    // Malformed percent encoding must never throw inside logger serializer
    expect(() =>
      sanitizeUrlForLogging("/api/v1/payment-methods/%E0%A4%A"),
    ).not.toThrow();
  });

  it("blocks fake-NRB date/time/checksum bypasses, double-space mixed PANs, and leading 4-digit window shifts with zero PAN digit leakage", () => {
    const fakeNrbBypassVectors: Array<{
      readonly desc: string;
      readonly input: string;
      readonly expectedMasked: string;
      readonly forbiddenSegments: readonly string[];
    }> = [
      {
        desc: "date + space PAN + trailing 2x4 digits (must not blank as fake NRB)",
        input: "2026-03-01 4539 8821 7743 0042 2027 1234",
        expectedMasked: "2026-03-01 [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "date + hyphen PAN + trailing 2x4 digits (must not blank as fake mixed NRB)",
        input: "ZAKUP 2026-03-01 4539-8821-7743-0042 2027 1234",
        expectedMasked: "ZAKUP 2026-03-01 ****0042 2027 1234",
        forbiddenSegments: ["4539", "8821", "7743"],
      },
      {
        desc: "timestamp + space PAN + trailing 2x4 digits",
        input: "14:30:05 4539 8821 7743 0042 1234 5678",
        expectedMasked: "14:30:05 [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "MM/YY + space PAN + trailing 2x4 digits",
        input: "08/27 4539 8821 7743 0042 1234 5678",
        expectedMasked: "08/27 [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "invalid-checksum fake Polish NRB wrapping a PAN",
        input: "PL 00 4539 8821 7743 0042 0000 0000",
        expectedMasked: "PL 00 [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "leading year before hyphen-separated PAN (uniform preferred over mixed)",
        input: "ZAKUP 2026 4539-8821-7743-0042",
        expectedMasked: "ZAKUP 2026 ****0042",
        forbiddenSegments: ["4539", "8821", "7743"],
      },
      {
        desc: "leading year before space-separated PAN (sliding 4-group window merge)",
        input: "Karta 2026 4539 8821 7743 0042",
        expectedMasked: "Karta [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "2 leading 4-digit tokens before space-separated PAN (6-group sliding merge)",
        input: "ZAKUP 1234 5678 4539 8821 7743 0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "3 leading 4-digit tokens before space-separated PAN (7-group sliding merge)",
        input: "ZAKUP 1234 5678 9012 4539 8821 7743 0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "mixed dash + double-space 4-4-4-4 PAN",
        input: "4539-8821  7743-0042",
        expectedMasked: "****0042",
        forbiddenSegments: ["4539", "8821", "7743"],
      },
      {
        desc: "leading year before mixed dash + double-space PAN",
        input: "ZAKUP 2026 4539-8821  7743-0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "2 leading space groups + mixed space/dash PAN (Pass 1 space match must not blind Pass 2)",
        input: "ZAKUP 1234 5678 4539 8821-7743-0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "leading year + 3 space groups + dash last4 (Pass 1 space match must not blind Pass 2)",
        input: "ZAKUP 2026 4539 8821 7743-0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "leading year dash-joined to first 3 PAN groups + space last4 (non-IIN dash match must not blind Pass 2)",
        input: "ZAKUP 2026-4539-8821-7743 0042",
        expectedMasked: "ZAKUP [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "space-separated IIN + dash-joined remainder + trailing year (non-IIN dash match must not blind Pass 2)",
        input: "4539 8821-7743-0042-2027",
        expectedMasked: "[REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "3 dash groups + space last4 + 2 trailing 4-digit groups",
        input: "4539-8821-7743 0042 2027 1234",
        expectedMasked: "[REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "dash first pair + space remainder + 2-digit amount + currency",
        input: "4539-8821 7743 0042 55 PLN",
        expectedMasked: "[REDACTED] PLN",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "dash first pair + space remainder + trailing year",
        input: "4539-8821 7743 0042 2027",
        expectedMasked: "[REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
      {
        desc: "hyphen-delimited 2-digit suffix (mod-97 valid checksum 77) before PAN must never blank as fake NRB",
        input: "08-77 4539 8821 7743 0042 1234 5678",
        expectedMasked: "08-77 [REDACTED]",
        forbiddenSegments: ["4539", "8821", "7743", "0042"],
      },
    ];

    for (const v of fakeNrbBypassVectors) {
      expect(detectCardSecretInText(v.input), v.desc).not.toBeNull();
      expect(() => assertNoCardSecretsInText(v.input, "label"), v.desc).toThrow(
        ValidationError,
      );
      const masked = maskCardSecretsInImportedText(v.input);
      expect(masked, v.desc).toBe(v.expectedMasked);
      for (const seg of v.forbiddenSegments) {
        expect(masked, `${v.desc} leaked ${seg}`).not.toContain(seg);
      }
    }

    // Trailing standalone year after a clean 4-group PAN remains preserved cleanly
    expect(maskCardSecretsInImportedText("Visa 4111 1111 1111 1111 2027")).toBe(
      "Visa ****1111 2027",
    );

    // Genuine valid-checksum Polish NRB/IBAN (space & dash) & synthetic unspaced 26-digit test IBAN remain exempt
    for (const validNrb of [
      "Rachunek 61 1090 1014 0000 0712 1981 2874",
      "Rachunek 61-1090-1014-0000-0712-1981-2874",
      "Przelew PL 61 1090 1014 0000 0712 1981 2874",
      "Konto PL12109000000000000000000001",
    ]) {
      expect(detectCardSecretInText(validNrb), validNrb).toBeNull();
      expect(maskCardSecretsInImportedText(validNrb), validNrb).toBe(validNrb);
    }
  });
});

describe("M2-07 · Payment methods API, zero secret persistence/logging/export, scope enforcement, and history preservation", () => {
  let db: TestDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;

  const origin = "http://localhost:3207";
  const capturedLogChunks: string[] = [];
  const logCaptureStream = new Writable({
    write(chunk, _encoding, callback) {
      capturedLogChunks.push(chunk.toString("utf8"));
      callback();
    },
  });

  interface TestUser {
    readonly userId: Id;
    readonly email: string;
    readonly cookie: string;
    readonly csrfToken: string;
  }

  let ownerA: TestUser;
  let memberB: TestUser;
  let viewerC: TestUser;
  let workspaceId: Id;
  let ownerCtx: Ctx;
  let memberCtx: Ctx;

  let sharedAcc1Id: Id;
  let sharedAcc2Id: Id;
  let ownerPrivAcc1Id: Id;
  let ownerPrivAcc2Id: Id;
  let memberPrivAccId: Id;
  let sharedCategoryId: Id;

  async function signUpSession(name: string): Promise<TestUser> {
    const email = `m207-${crypto.randomBytes(5).toString("hex")}@tresorium.test`;
    const password = `M207Pass!-${crypto.randomBytes(6).toString("hex")}`;
    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: { name, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    const jar = extractSetCookies(signUpRes.headers["set-cookie"]);
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [userId],
    );

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const { csrfToken } = csrfRes.json() as { csrfToken: string };
    return {
      userId,
      email,
      cookie: toCookieHeader(jar),
      csrfToken,
    };
  }

  function authedWriteHeaders(
    user: TestUser,
    idempotencyKey = `m207-${crypto.randomUUID()}`,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": idempotencyKey,
      "content-type": "application/json",
    };
  }

  function authedEmptyWriteHeaders(
    user: TestUser,
    idempotencyKey = `m207-${crypto.randomUUID()}`,
  ): Record<string, string> {
    return {
      origin,
      cookie: user.cookie,
      "x-csrf-token": user.csrfToken,
      "x-workspace-id": workspaceId,
      "idempotency-key": idempotencyKey,
    };
  }

  function authedReadHeaders(user: TestUser): Record<string, string> {
    return {
      cookie: user.cookie,
      "x-workspace-id": workspaceId,
    };
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
    });

    app = await buildServer({
      logger: {
        level: "trace",
        stream: logCaptureStream,
      },
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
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
    await app.ready();

    ownerA = await signUpSession("Owner Cards");
    memberB = await signUpSession("Member Cards");
    viewerC = await signUpSession("Viewer Cards");

    const hh = await createHouseholdWorkspace(
      ownerA.userId,
      {
        name: "Household Cards Vault",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
        country: "PL",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ownerCtx = hh.ctx;

    const invB = await invite(ownerCtx, memberB.email, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(memberB.userId, invB, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    memberCtx = {
      workspace_id: workspaceId,
      user_id: memberB.userId,
      role: "member",
    };

    const invC = await invite(ownerCtx, viewerC.email, "viewer", {
      pool: appPool,
      auditDb: auditPool,
    });
    await acceptInvite(viewerC.userId, invC, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });

    // Create 2 shared accounts, 2 owner-private accounts, 1 member-private account, and 1 shared category
    const createAccount = async (
      user: TestUser,
      name: string,
      visibility: "shared" | "private",
    ): Promise<Id> => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/accounts",
        headers: authedWriteHeaders(user),
        payload: {
          name,
          kind: "checking",
          currency: "PLN",
          visibility,
          openingBalanceMinor: "100000",
          openingBalanceOn: "2026-01-01",
        },
      });
      expect(res.statusCode).toBe(201);
      return (res.json() as { account: { id: string } }).account.id;
    };

    sharedAcc1Id = await createAccount(ownerA, "Shared Main", "shared");
    sharedAcc2Id = await createAccount(ownerA, "Shared Secondary", "shared");
    ownerPrivAcc1Id = await createAccount(ownerA, "Owner Private 1", "private");
    ownerPrivAcc2Id = await createAccount(ownerA, "Owner Private 2", "private");
    memberPrivAccId = await createAccount(memberB, "Member Private", "private");

    const catRes = await app.inject({
      method: "POST",
      url: "/api/v1/categories",
      headers: authedWriteHeaders(ownerA),
      payload: {
        name: "Shopping",
        kind: "expense",
        visibility: "shared",
      },
    });
    expect(catRes.statusCode).toBe(201);
    sharedCategoryId = (catRes.json() as { category: { id: string } }).category
      .id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 30_000);

  it("reject_card_secrets: rejects PAN/CVV/excess digits/non-ASCII/unknown keys with 422, preserves leading-zero last4 '0042', and leaves ZERO canary secrets in DB, Pino logs, and ZIP export", async () => {
    // Module gate check: subscriptions_cards starts DISABLED -> POST returns 403 MODULE_DISABLED
    const disabledRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "Visa Main",
        accountId: sharedAcc1Id,
        kind: "physical",
        ownerId: ownerA.userId,
        last4: "0042",
        expiryMonth: "2027-08",
      },
    });
    expect(disabledRes.statusCode).toBe(403);
    expect(disabledRes.json().code).toBe("MODULE_DISABLED");

    // Enable subscriptions_cards module
    const enableRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: authedWriteHeaders(ownerA),
      payload: { enabledModules: ["subscriptions_cards"] },
    });
    expect(enableRes.statusCode).toBe(200);

    // Distinct high-entropy secret canaries to scan across DB, Pino logs, and ZIP export
    // (avoid bare 4-digit strings in whole-DB/log substring scans since UUIDs, timestamps,
    // and SHA-256 request hashes naturally collide on 4-digit runs).
    const CANARY_PAN_SPACED = "4539 8821 7743 9912";
    const CANARY_PAN_HYPHEN = "5425-2334-3010-9903";
    const CANARY_PAN_COMPACT = "378282246310005";
    const CANARY_PAN_ARABIC = "٤٥٣٩ ٨٨٢١ ٧٧٤٣ ٩٩١٢";
    const NUMERIC_CVV_SAMPLE = "9471";
    const CANARY_CVV_FIELD = "CVV-CANARY-94718263";
    const CANARY_CVV_TEXT = "CVV 739";
    const CANARY_PIN_TEXT = "PIN 8642";
    const CANARY_LAST4_LONG = "8842190371";
    const CANARY_TX_NOTE_PAN = "4916 7721 6634 8819";
    const CANARY_IMPORT_PAN = "4716 3329 5518 0042";
    const CANARY_IMPORT_CVV = "CVC 618";

    const rejectedPayloads: Array<[string, Record<string, unknown>]> = [
      [
        "PAN with spaces in label",
        {
          label: `Visa ${CANARY_PAN_SPACED}`,
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "9912",
        },
      ],
      [
        "PAN with hyphens in label",
        {
          label: `MC ${CANARY_PAN_HYPHEN}`,
          accountId: sharedAcc1Id,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "9903",
        },
      ],
      [
        "Compact PAN in label",
        {
          label: `Amex ${CANARY_PAN_COMPACT}`,
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0005",
        },
      ],
      [
        "Unicode digits PAN in label",
        {
          label: `Unicode ${CANARY_PAN_ARABIC}`,
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "9912",
        },
      ],
      [
        "Dedicated numeric cvv key",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
          cvv: NUMERIC_CVV_SAMPLE,
        },
      ],
      [
        "Dedicated cvv key (canary)",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
          cvv: CANARY_CVV_FIELD,
        },
      ],
      [
        "Dedicated cardNumber key",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "9912",
          cardNumber: CANARY_PAN_SPACED,
        },
      ],
      [
        "Embedded CVV in label",
        {
          label: `Visa ${CANARY_CVV_TEXT}`,
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
        },
      ],
      [
        "Embedded PIN in label",
        {
          label: `Debetowa ${CANARY_PIN_TEXT}`,
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
        },
      ],
      [
        "Extra digits in last4 (5 digits)",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "12345",
        },
      ],
      [
        "Extra digits in last4 (8 digits canary)",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: CANARY_LAST4_LONG,
        },
      ],
      [
        "Non-ASCII digits in last4",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "٠٠٤٢",
        },
      ],
      [
        "Unknown extra key",
        {
          label: "Clean Label",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
          last4: "0042",
          extraField: "x",
        },
      ],
      [
        "Missing last4 on physical card",
        {
          label: "No Last4 Card",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: ownerA.userId,
        },
      ],
    ];

    for (const [desc, payload] of rejectedPayloads) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: authedWriteHeaders(ownerA),
        payload,
      });
      expect(res.statusCode, desc).toBe(422);
      // Ensure response body never reflects raw secret canaries
      const rawBody = res.body;
      expect(rawBody, desc).not.toContain(CANARY_PAN_SPACED);
      expect(rawBody, desc).not.toContain(CANARY_PAN_HYPHEN);
      expect(rawBody, desc).not.toContain(CANARY_PAN_COMPACT);
      expect(rawBody, desc).not.toContain(NUMERIC_CVV_SAMPLE);
      expect(rawBody, desc).not.toContain(CANARY_CVV_FIELD);
      expect(rawBody, desc).not.toContain(CANARY_LAST4_LONG);
      if (desc === "Unknown extra key") {
        expect(rawBody, desc).not.toContain("extraField");
        expect(rawBody, desc).toContain("Unrecognized field(s) in request");
      }
    }

    // Shared validator MUST also reject PAN/CVV in transaction title/payee and split notes -> 422
    const txPanTitleRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        bookedOn: "2026-03-10",
        amountMinor: "-4500",
        payee: "Sklep",
        title: `Zakup karta ${CANARY_TX_NOTE_PAN}`,
      },
    });
    expect(txPanTitleRes.statusCode).toBe(422);
    expect(txPanTitleRes.json().code).toBe("CARD_SECRET_FORBIDDEN");

    const txCvvSplitNoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        bookedOn: "2026-03-10",
        amountMinor: "-4500",
        payee: "Sklep",
        title: "Zakupy",
        splits: [
          {
            categoryId: sharedCategoryId,
            amountMinor: "-4500",
            note: `Notatka ${CANARY_CVV_TEXT}`,
          },
        ],
      },
    });
    expect(txCvvSplitNoteRes.statusCode).toBe(422);
    expect(txCvvSplitNoteRes.json().code).toBe("CARD_SECRET_FORBIDDEN");

    // Shared import masker MUST mask PAN sequences and strip CVV in imported bank descriptions!
    const csvWithPan = [
      "mBank S.A. Bankowość Detaliczna;",
      "#Klient;JAN KOWALSKI;",
      "#Za okres;2026-03-01;2026-03-31;",
      "#Waluta;PLN;",
      "",
      "#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;",
      `2026-03-12;ZAKUP KARTA ${CANARY_IMPORT_PAN} ${CANARY_IMPORT_CVV} SKLEP;eKonto 1140...;Zakupy;-55,00 PLN;`,
    ].join("\n");
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        fileBase64: Buffer.from(csvWithPan, "utf8").toString("base64"),
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewJson = previewRes.json() as {
      status: string;
      batch: { id: string; inputHash: string; revision: string };
      rows: Array<{ title: string; payee: string }>;
    };
    expect(previewJson.status).toBe("ready");
    expect(previewJson.rows[0]!.title).toContain("****0042");
    expect(previewJson.rows[0]!.title).not.toContain("4716");
    expect(previewJson.rows[0]!.title).not.toContain("618");

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewJson.batch.id}/commit`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        inputHash: previewJson.batch.inputHash,
        revision: previewJson.batch.revision,
      },
    });
    expect(commitRes.statusCode).toBe(200);

    // Valid card with leading zeros `last4: "0042"` MUST succeed and preserve "0042"
    const createValidRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "mBank Visa Main",
        accountId: sharedAcc1Id,
        kind: "physical",
        ownerId: ownerA.userId,
        last4: "0042",
        expiryMonth: "2026-02",
      },
    });
    expect(createValidRes.statusCode).toBe(201);
    const createdMethod = (
      createValidRes.json() as {
        paymentMethod: { id: string; last4: string | null; expiryMonth: string | null };
      }
    ).paymentMethod;
    expect(createdMethod.last4).toBe("0042");

    // Verify stored row in DB directly preserves "0042"
    const dbStoredRes = await adminPool.query<{ last4: string | null }>(
      "SELECT last4 FROM public.payment_methods WHERE id = $1::uuid",
      [createdMethod.id],
    );
    const stored = dbStoredRes.rows[0]!;
    expect(stored.last4).toBe("0042");

    // Non-card kinds (apple_pay, google_pay, paypal, standing_order) succeed with last4 omitted / null
    for (const kind of [
      "apple_pay",
      "google_pay",
      "paypal",
      "standing_order",
    ] as const) {
      const nonCardRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: authedWriteHeaders(ownerA),
        payload: {
          label: `Method ${kind}`,
          accountId: sharedAcc1Id,
          kind,
          ownerId: memberB.userId,
        },
      });
      expect(nonCardRes.statusCode, kind).toBe(201);
      expect(nonCardRes.json().paymentMethod.last4).toBeNull();
    }

    // Export full ZIP archive and verify `last4: "0042"` is exported AND ZERO secrets appear anywhere!
    const exportRes = await app.inject({
      method: "GET",
      url: "/api/v1/export",
      headers: authedReadHeaders(ownerA),
    });
    expect(exportRes.statusCode).toBe(200);
    const zipEntries = await unzipAllEntries(
      new Uint8Array(exportRes.rawPayload),
    );
    expect([...zipEntries.keys()]).toContain("payment_methods.json");
    expect([...zipEntries.keys()]).toContain("payment_methods.csv");
    expect([...zipEntries.keys()]).toContain("subscriptions.json");
    expect([...zipEntries.keys()]).toContain("subscription_alerts.json");
    const exportedMethods = JSON.parse(
      zipEntries.get("payment_methods.json")!.text,
    ) as Array<{ id: string; last4: string | null }>;
    expect(
      exportedMethods.find((m) => m.id === createdMethod.id)?.last4,
    ).toBe("0042");

    // Scan DB tables, captured Fastify Pino logs, AND full ZIP export for EVERY canary secret
    const canaries = [
      CANARY_PAN_SPACED,
      CANARY_PAN_SPACED.replace(/\s+/g, ""),
      CANARY_PAN_HYPHEN,
      CANARY_PAN_HYPHEN.replace(/-/g, ""),
      CANARY_PAN_COMPACT,
      CANARY_PAN_ARABIC,
      CANARY_CVV_FIELD,
      CANARY_CVV_TEXT,
      CANARY_PIN_TEXT,
      CANARY_LAST4_LONG,
      CANARY_TX_NOTE_PAN,
      CANARY_TX_NOTE_PAN.replace(/\s+/g, ""),
      CANARY_IMPORT_PAN,
      CANARY_IMPORT_PAN.replace(/\s+/g, ""),
      CANARY_IMPORT_CVV,
    ];

    const secretHits: string[] = [];

    // 1. Scan raw DB tables
    const tablesToScan = [
      "public.payment_methods",
      "public.subscriptions",
      "public.subscription_alerts",
      "public.transactions",
      "public.splits",
      "public.import_batches",
      "public.import_rows",
      "public.idempotency_keys",
      "public.audit_events",
    ];
    for (const table of tablesToScan) {
      const dump = await adminPool.query<{ row_text: string }>(
        `SELECT row_to_json(t)::text AS row_text FROM ${table} AS t`,
      );
      const joined = dump.rows.map((r) => r.row_text).join("\n");
      for (const canary of canaries) {
        if (joined.includes(canary)) {
          secretHits.push(`DB:${table}:${canary}`);
        }
      }
    }

    // 2. Scan captured Fastify Pino logs
    const fullLogs = capturedLogChunks.join("");
    expect(fullLogs.length).toBeGreaterThan(0);
    for (const canary of canaries) {
      if (fullLogs.includes(canary)) {
        secretHits.push(`LOGS:${canary}`);
      }
    }

    // 3. Scan every file in the ZIP export
    for (const [filename, content] of zipEntries.entries()) {
      for (const canary of canaries) {
        if (content.text.includes(canary)) {
          secretHits.push(`EXPORT:${filename}:${canary}`);
        }
      }
    }

    expect(secretHits).toEqual([]);
  });

  it("enforces same-scope account/owner consistency, viewer RBAC, expiry end-of-month semantics, and preserves linked transaction history on relink and archive", async () => {
    // Viewer cannot create a payment method -> 403
    const viewerCreateRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(viewerC),
      payload: {
        label: "Viewer Illegal Card",
        accountId: sharedAcc1Id,
        kind: "virtual",
        ownerId: viewerC.userId,
        last4: "1111",
      },
    });
    expect(viewerCreateRes.statusCode).toBe(403);

    // Wrong ownerId on private scope account (Member B as holder on Owner A's private account) -> 422
    const wrongPrivateOwnerRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "Private Card Wrong Holder",
        accountId: ownerPrivAcc1Id,
        kind: "virtual",
        ownerId: memberB.userId,
        last4: "2222",
      },
    });
    expect(wrongPrivateOwnerRes.statusCode).toBe(422);

    // Non-member UUID as ownerId -> 422
    const nonMemberOwnerRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "Non-member Holder",
        accountId: sharedAcc1Id,
        kind: "virtual",
        ownerId: crypto.randomUUID(),
        last4: "3333",
      },
    });
    expect(nonMemberOwnerRes.statusCode).toBe(422);

    // Owner A cannot attach a card to Member B's private account (RLS hides it -> 404)
    const foreignPrivAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "Cross Private Attack",
        accountId: memberPrivAccId,
        kind: "virtual",
        ownerId: ownerA.userId,
        last4: "4444",
      },
    });
    expect([403, 404, 422]).toContain(foreignPrivAccRes.statusCode);

    // Create an owner-private virtual card via direct saveMethod(tx, input)
    const privMethodId = await withScope(
      ownerCtx,
      (tx) =>
        saveMethod(tx, {
          label: "Owner Private Virtual",
          accountId: ownerPrivAcc1Id,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "0099",
          expiryMonth: "2026-02",
        } satisfies MethodInput),
      { pool: appPool },
    );

    // View narrowing: `ours` hides private method, `mine` shows private method, Member B never sees Owner A's private method
    const oursRes = await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods?view=ours&day=2026-02-28",
      headers: authedReadHeaders(ownerA),
    });
    expect(oursRes.statusCode).toBe(200);
    const oursMethods = oursRes.json().paymentMethods as Array<{
      id: string;
      isExpired: boolean;
      validThrough: string | null;
    }>;
    expect(oursMethods.some((m) => m.id === privMethodId)).toBe(false);

    const mineValidRes = await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods?view=mine&day=2026-02-28",
      headers: authedReadHeaders(ownerA),
    });
    expect(mineValidRes.statusCode).toBe(200);
    const mineOnEndDay = (
      mineValidRes.json().paymentMethods as Array<{
        id: string;
        last4: string | null;
        isExpired: boolean;
        validThrough: string | null;
        revision: string;
      }>
    ).find((m) => m.id === privMethodId)!;
    expect(mineOnEndDay.last4).toBe("0099");
    expect(mineOnEndDay.validThrough).toBe("2026-02-28");
    expect(mineOnEndDay.isExpired).toBe(false);

    const mineExpiredRes = await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods?view=mine&day=2026-03-01",
      headers: authedReadHeaders(ownerA),
    });
    expect(mineExpiredRes.statusCode).toBe(200);
    const mineNextDay = (
      mineExpiredRes.json().paymentMethods as Array<{
        id: string;
        isExpired: boolean;
      }>
    ).find((m) => m.id === privMethodId)!;
    expect(mineNextDay.isExpired).toBe(true);

    // Member B & Viewer C cannot see Owner A's private payment method
    for (const other of [memberB, viewerC]) {
      const otherList = await app.inject({
        method: "GET",
        url: "/api/v1/payment-methods",
        headers: authedReadHeaders(other),
      });
      expect(otherList.statusCode).toBe(200);
      expect(
        (otherList.json().paymentMethods as Array<{ id: string }>).some(
          (m) => m.id === privMethodId,
        ),
      ).toBe(false);
    }

    // Post a historical transaction linked to this private card on ownerPrivAcc1Id
    const txRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: ownerPrivAcc1Id,
        bookedOn: "2026-02-15",
        amountMinor: "-8900",
        payee: "Spotify",
        title: "Monthly plan",
        paymentMethodId: privMethodId,
      },
    });
    expect(txRes.statusCode).toBe(201);
    const linkedTxId = (
      txRes.json() as {
        transaction: { id: string; accountId: string; paymentMethodId: string | null };
      }
    ).transaction.id;
    expect(txRes.json().transaction.paymentMethodId).toBe(privMethodId);

    // Cross-scope relink (private card -> shared account) MUST be rejected with 422 SCOPE_MISMATCH
    const crossScopeRelinkRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/payment-methods/${privMethodId}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: mineOnEndDay.revision,
        accountId: sharedAcc1Id,
      },
    });
    expect(crossScopeRelinkRes.statusCode).toBe(422);
    expect(crossScopeRelinkRes.json().code).toBe("SCOPE_MISMATCH");

    // Same-scope relink (ownerPrivAcc1Id -> ownerPrivAcc2Id) MUST succeed AND preserve historical transaction!
    const sameScopeRelinkRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/payment-methods/${privMethodId}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: mineOnEndDay.revision,
        accountId: ownerPrivAcc2Id,
      },
    });
    expect(sameScopeRelinkRes.statusCode).toBe(200);
    expect(sameScopeRelinkRes.json().paymentMethod.accountId).toBe(
      ownerPrivAcc2Id,
    );
    expect(sameScopeRelinkRes.json().paymentMethod.linkedTransactionCount).toBe(
      1,
    );

    // Verify historical transaction still exists with its original accountId & paymentMethodId intact
    const histTxRes = await adminPool.query<{
      id: string;
      account_id: string;
      payment_method_id: string | null;
    }>(
      "SELECT id, account_id, payment_method_id FROM public.transactions WHERE id = $1::uuid",
      [linkedTxId],
    );
    expect(histTxRes.rows[0]).toEqual({
      id: linkedTxId,
      account_id: ownerPrivAcc1Id,
      payment_method_id: privMethodId,
    });

    // Also verify shared-to-shared relink works cleanly for Member B
    const sharedMethodId = await withScope(
      memberCtx,
      (tx) =>
        saveMethod(tx, {
          label: "Household Debit",
          accountId: sharedAcc1Id,
          kind: "physical",
          ownerId: memberB.userId,
          last4: "0102",
        }),
      { pool: appPool },
    );
    await withScope(
      memberCtx,
      (tx) =>
        saveMethod(tx, {
          id: sharedMethodId,
          label: "Household Debit Relinked",
          accountId: sharedAcc2Id,
          kind: "physical",
          ownerId: memberB.userId,
          last4: "0102",
        }),
      { pool: appPool },
    );

    // Disable subscriptions_cards module -> read & archive MUST still work cleanly, while write/unarchive return 403 MODULE_DISABLED!
    const disableModRes = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: authedWriteHeaders(ownerA),
      payload: { enabledModules: [] },
    });
    expect(disableModRes.statusCode).toBe(200);

    const readWhileDisabled = await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods",
      headers: authedReadHeaders(ownerA),
    });
    expect(readWhileDisabled.statusCode).toBe(200);
    expect(readWhileDisabled.json().moduleEnabled).toBe(false);

    const archiveWhileDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/payment-methods/${privMethodId}/archive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(archiveWhileDisabled.statusCode).toBe(200);
    expect(archiveWhileDisabled.json().paymentMethod.archivedAt).not.toBeNull();

    const unarchiveWhileDisabled = await app.inject({
      method: "POST",
      url: `/api/v1/payment-methods/${privMethodId}/unarchive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(unarchiveWhileDisabled.statusCode).toBe(403);
    expect(unarchiveWhileDisabled.json().code).toBe("MODULE_DISABLED");

    // Re-enable module and verify direct saveMethod rejects unknown keys & PATCH/split transactions reject PAN/CVV
    await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: authedWriteHeaders(ownerA),
      payload: { enabledModules: ["subscriptions_cards"] },
    });

    await expect(
      withScope(
        ownerCtx,
        (tx) =>
          saveMethod(tx, {
            label: "Extra Key Direct",
            accountId: sharedAcc1Id,
            kind: "virtual",
            ownerId: ownerA.userId,
            last4: "0042",
            unknownKey: "nope",
          } as unknown as MethodInput),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 422, code: "UNKNOWN_FIELD" });

    // PATCH transaction title with PAN & POST transaction split with CVV both rejected -> 422
    const cleanTxRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        bookedOn: "2026-03-14",
        amountMinor: "-2500",
        payee: "Kawiarnia",
        title: "Kawa poranna",
      },
    });
    expect(cleanTxRes.statusCode).toBe(201);
    const cleanTx = cleanTxRes.json().transaction as {
      id: string;
      revision: string;
    };

    const patchPanRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${cleanTx.id}`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: cleanTx.revision,
        title: "Kawa 4111 1111 1111 1111",
      },
    });
    expect(patchPanRes.statusCode).toBe(422);
    expect(patchPanRes.json().code).toBe("CARD_SECRET_FORBIDDEN");

    const splitCvvRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${cleanTx.id}/split`,
      headers: authedWriteHeaders(ownerA),
      payload: {
        revision: cleanTx.revision,
        parts: [
          {
            categoryId: sharedCategoryId,
            amountMinor: "-2500",
            note: "Notatka CVV 999",
          },
        ],
      },
    });
    expect(splitCvvRes.statusCode).toBe(422);
    expect(splitCvvRes.json().code).toBe("CARD_SECRET_FORBIDDEN");

    // Reconcile commit masks PAN & CVV in bank descriptions instead of storing raw secrets
    const recRes = await app.inject({
      method: "POST",
      url: "/api/v1/reconcile",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        rows: [
          {
            sourceId: `rec-mask-${crypto.randomUUID()}`,
            bookedOn: "2026-03-15",
            amountMinor: "-1999",
            currency: "PLN",
            payee: "Sklep 4222 2222 2222 0042",
            title: "Platnosc karta 5105-1051-0510-5100 PIN 4321",
          },
        ],
      },
    });
    expect(recRes.statusCode).toBe(200);
    const postedId = (recRes.json() as { postedIds: string[] }).postedIds[0]!;
    const maskedTxRow = await adminPool.query<{ payee: string; title: string }>(
      "SELECT payee, title FROM public.transactions WHERE id = $1::uuid",
      [postedId],
    );
    expect(maskedTxRow.rows[0]!.payee).toBe("Sklep ****0042");
    expect(maskedTxRow.rows[0]!.title).toBe(
      "Platnosc karta ****5100 [REDACTED]",
    );
  });

  it("rejects PAN/CVV upfront on PATCH before DB lookup, sanitizes percent-encoded/forbidden URL logs, enforces canonical unarchive account check, and preserves date ranges / IBANs end-to-end", async () => {
    // 1. Upfront PATCH rejection before DB lookup (random nonexistent UUID MUST return 422 CARD_SECRET_FORBIDDEN, NOT 404!)
    const nonexistentMethodId = crypto.randomUUID();
    const patchSecretIdemKey = `m207-patch-secret-${crypto.randomUUID()}`;
    const patchNonexistentSecretRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/payment-methods/${nonexistentMethodId}`,
      headers: authedWriteHeaders(ownerA, patchSecretIdemKey),
      payload: {
        revision: "1",
        label: "Visa 4539 8821 7743 9912 08.27",
      },
    });
    expect(patchNonexistentSecretRes.statusCode).toBe(422);
    expect(patchNonexistentSecretRes.json().code).toBe("CARD_SECRET_FORBIDDEN");
    expect(patchNonexistentSecretRes.body).not.toContain("4539");
    expect(patchNonexistentSecretRes.body).not.toContain("8821");

    // Verify no idempotency row was written for the upfront-rejected request
    const idemCheckRes = await adminPool.query(
      "SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = $1::text",
      [patchSecretIdemKey],
    );
    expect(idemCheckRes.rows).toHaveLength(0);

    // 2. Trailing-expiry / slash PAN bypasses rejected on HTTP POST
    for (const bypassLabel of [
      "Karta 4111 1111 1111 1111 08.27",
      "Visa 4111/1111/1111/1111",
    ]) {
      const bypassRes = await app.inject({
        method: "POST",
        url: "/api/v1/payment-methods",
        headers: authedWriteHeaders(ownerA),
        payload: {
          label: bypassLabel,
          accountId: sharedAcc1Id,
          kind: "virtual",
          ownerId: ownerA.userId,
          last4: "1111",
        },
      });
      expect(bypassRes.statusCode, bypassLabel).toBe(422);
      expect(bypassRes.json().code, bypassLabel).toBe("CARD_SECRET_FORBIDDEN");
    }

    // 3. Date ranges and alphanumeric IBANs stay accepted on HTTP POST /api/v1/transactions
    const safeDateRangeTx = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        bookedOn: "2026-03-16",
        amountMinor: "-250000",
        payee: "GB29 NWBK 6016 1331 9268 19",
        title: "Czynsz 2026-03-01 - 2026-03-31",
      },
    });
    expect(safeDateRangeTx.statusCode).toBe(201);
    expect(safeDateRangeTx.json().transaction.payee).toBe(
      "GB29 NWBK 6016 1331 9268 19",
    );
    expect(safeDateRangeTx.json().transaction.title).toBe(
      "Czynsz 2026-03-01 - 2026-03-31",
    );

    // 4. Reconcile handles astral emojis + trailing date + overlapping CVV+PAN cleanly
    const recEdgeRes = await app.inject({
      method: "POST",
      url: "/api/v1/reconcile",
      headers: authedWriteHeaders(ownerA),
      payload: {
        accountId: sharedAcc1Id,
        rows: [
          {
            sourceId: `rec-edge-${crypto.randomUUID()}`,
            bookedOn: "2026-03-16",
            amountMinor: "-5500",
            currency: "PLN",
            payee: "💳 4539 8821 7743 0042 2026-03-12",
            title: "CVV 4539 8821 7743 0042",
          },
        ],
      },
    });
    expect(recEdgeRes.statusCode).toBe(200);
    const edgePostedId = (recEdgeRes.json() as { postedIds: string[] })
      .postedIds[0]!;
    const edgeTxRow = await adminPool.query<{ payee: string; title: string }>(
      "SELECT payee, title FROM public.transactions WHERE id = $1::uuid",
      [edgePostedId],
    );
    expect(edgeTxRow.rows[0]!.payee).toBe("💳 ****0042 2026-03-12");
    expect(edgeTxRow.rows[0]!.title).toBe("[REDACTED]");

    // 5. Live Pino req.url log redaction for percent-encoded path PAN/CVV and forbidden query keys
    const logOffsetBefore = capturedLogChunks.length;
    await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods/4539%208821%207743%209912?cvn=739&card_pin=8642&security-code=918",
      headers: authedReadHeaders(ownerA),
    });
    await app.inject({
      method: "GET",
      url: "/api/v1/payment-methods/CVV%20739",
      headers: authedReadHeaders(ownerA),
    });
    const recentLogEntries = capturedLogChunks
      .slice(logOffsetBefore)
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { req?: { url?: string } });
    const loggedUrls = recentLogEntries
      .map((entry) => entry.req?.url)
      .filter((url): url is string => typeof url === "string");
    expect(loggedUrls.length).toBeGreaterThanOrEqual(2);
    expect(loggedUrls).toContain("/api/v1/payment-methods/[REDACTED]");
    expect(
      loggedUrls.some((url) =>
        url.startsWith("/api/v1/payment-methods/****9912?"),
      ),
    ).toBe(true);
    const joinedLoggedUrls = loggedUrls.join("\n");
    for (const canary of ["4539", "8821", "7743", "739", "8642", "918"]) {
      expect(joinedLoggedUrls, `URL log leaked ${canary}`).not.toContain(canary);
    }

    // 6. Unarchive on an archived account returns 409 ACCOUNT_ARCHIVED under canonical FOR SHARE lock order
    const tempAccRes = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: authedWriteHeaders(ownerA),
      payload: {
        name: "Temp Card Account",
        kind: "checking",
        currency: "PLN",
        visibility: "shared",
        openingBalanceMinor: "0",
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(tempAccRes.statusCode).toBe(201);
    const tempAcc = tempAccRes.json().account as { id: string; revision: string };

    const tempPmRes = await app.inject({
      method: "POST",
      url: "/api/v1/payment-methods",
      headers: authedWriteHeaders(ownerA),
      payload: {
        label: "Temp Card",
        accountId: tempAcc.id,
        kind: "virtual",
        ownerId: ownerA.userId,
        last4: "0123",
      },
    });
    expect(tempPmRes.statusCode).toBe(201);
    const tempPmId = (tempPmRes.json() as { paymentMethod: { id: string } })
      .paymentMethod.id;

    const archPmRes = await app.inject({
      method: "POST",
      url: `/api/v1/payment-methods/${tempPmId}/archive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(archPmRes.statusCode).toBe(200);

    const archAccRes = await app.inject({
      method: "POST",
      url: `/api/v1/accounts/${tempAcc.id}/archive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(archAccRes.statusCode).toBe(200);

    const unarchOnArchivedAccRes = await app.inject({
      method: "POST",
      url: `/api/v1/payment-methods/${tempPmId}/unarchive`,
      headers: authedEmptyWriteHeaders(ownerA),
    });
    expect(unarchOnArchivedAccRes.statusCode).toBe(409);
    expect(unarchOnArchivedAccRes.json().code).toBe("ACCOUNT_ARCHIVED");
  });

  it("[Block 1 C1] detects and masks synthetic Luhn-valid 19-digit BIN-6 grouped PANs with epoch-ms-like tails and prevents UUID exemption from masking preceding BIN-6 prefixes", () => {
    // Both 4111111797359620000 (Visa 19-digit) and 6221261797359620003 (UnionPay 19-digit) are checksum-valid Luhn PANs
    const luhnValid = (digits: string): boolean => {
      let sum = 0;
      let dbl = false;
      for (let i = digits.length - 1; i >= 0; i -= 1) {
        let d = Number.parseInt(digits[i]!, 10);
        if (dbl) {
          d *= 2;
          if (d > 9) d -= 9;
        }
        sum += d;
        dbl = !dbl;
      }
      return sum % 10 === 0;
    };
    expect(luhnValid("4111111797359620000")).toBe(true);
    expect(luhnValid("6221261797359620003")).toBe(true);

    const synthetic19DigitBin6Pans = [
      "411111 1797359620000",
      "411111-1797359620000",
      "622126 1797359620003",
      "622126-1797359620003",
      "Card 411111 1797359620000 purchase",
      "Card 622126-1797359620003 purchase",
      "411111-12345678-1234-4123-8123-123456789012",
    ];
    for (const sample of synthetic19DigitBin6Pans) {
      expect(
        detectCardSecretInText(sample),
        `detectCardSecretInText missed synthetic PAN: ${sample}`,
      ).toEqual({ kind: "pan_sequence" });
      const masked = maskCardSecretsInImportedText(sample);
      expect(masked, `maskCardSecretsInImportedText left raw BIN-6 PAN: ${sample}`).not.toContain(
        "411111",
      );
      expect(masked, `maskCardSecretsInImportedText left raw BIN-6 PAN: ${sample}`).not.toContain(
        "622126",
      );
      expect(masked).not.toContain("179735962");
    }

    // Standard RFC 4122 UUIDs still remain unmasked and exempt
    const safeUuid = "424c4423-4727-4479-8446-50a78ba7537c";
    expect(detectCardSecretInText(safeUuid)).toBeNull();
    expect(maskCardSecretsInImportedText(`Ref ${safeUuid}`)).toBe(`Ref ${safeUuid}`);
  });
});
