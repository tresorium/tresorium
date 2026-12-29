import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthOptions } from "../../apps/api/src/auth.js";
import { getDataHealth } from "../../apps/api/src/dataHealth.js";
import { exportAll } from "../../apps/api/src/export.js";
import {
  acceptInbox,
  acceptInboxDetailed,
} from "../../apps/api/src/inboxBookings.js";
import { planRestore, restoreArchive } from "../../apps/api/src/restore.js";
import { planRollback, reverseBatch } from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { share } from "../../apps/api/src/settlements.js";
import { syncDetailed } from "../../apps/api/src/sync.js";
import { createKeyring, type KekKeyring, seal } from "../../apps/api/src/vault.js";
import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../../packages/contracts/src/index.js";
import {
  balance,
  type BankRow,
  type BankSyncProvider,
  canonicalizeAnonymousRowRef,
  computeTransactionFingerprint,
  ConflictError,
  type Ctx,
  type InboxCandidate,
  isAllowedFixPath,
  matchInbox,
  type Page,
  type PriceProvider,
  type Quote,
  reconcileDetailed,
  split,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

function extractSetCookies(
  headers: Record<string, string | string[] | number | undefined>,
): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const lower = raw.toLowerCase();
      if (
        value === "" ||
        lower.includes("max-age=0") ||
        lower.includes("expires=thu, 01 jan 1970")
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

const IDENTITY_PLN_FX: Quote = {
  instrument: "PLN/PLN",
  currency: "PLN",
  value: { n: 1n, d: 1n },
  at: "2026-12-15T12:00:00.000Z",
  source: "identity",
  basis: "fixing",
};

const CUSTOM_CSV_MAPPING = {
  delimiter: ";" as const,
  headerRowIndex: 0,
  firstDataRowIndex: 1,
  columns: {
    booked: 0,
    occurred: 1,
    payee: 2,
    title: 3,
    amount: 4,
    currency: 5,
    sourceId: 6,
  },
  amountMode: "signed" as const,
  decimalSeparator: "." as const,
  dateFormat: "YYYY-MM-DD" as const,
  defaultCurrency: "PLN",
};

function makeCsvBase64(
  rows: ReadonlyArray<
    readonly [string, string, string, string, string, string, string]
  >,
): string {
  const csv = [
    "Booked;Occurred;Payee;Title;Amount;Currency;SourceId",
    ...rows.map((r) => r.join(";")),
  ].join("\n");
  return Buffer.from(csv, "utf8").toString("base64");
}

function makeCandidate(
  overrides: Omit<Partial<InboxCandidate>, "row"> & {
    readonly id: string;
    readonly row: Partial<BankRow> & {
      readonly booked: string;
      readonly amount: { readonly minor: bigint; readonly currency: string };
      readonly payee: string;
    };
  },
): InboxCandidate {
  return {
    id: overrides.id,
    accountId: overrides.accountId ?? "11111111-1111-4111-8111-111111111111",
    scopeId: overrides.scopeId ?? "22222222-2222-4222-8222-222222222222",
    reference: overrides.reference ?? null,
    uncertain: overrides.uncertain ?? false,
    row: {
      sourceId: overrides.row.sourceId ?? null,
      booked: overrides.row.booked,
      occurred: overrides.row.occurred ?? overrides.row.booked,
      amount: overrides.row.amount,
      payee: overrides.row.payee,
      title: overrides.row.title ?? "",
    },
  };
}

describe("M3v2-21 · Pure matchInbox bipartite graph & conflict rules", () => {
  const ACC_1 = "11111111-1111-4111-8111-111111111111";
  const ACC_2 = "11111111-1111-4111-8111-222222222222";
  const SCOPE_PRIV = "22222222-2222-4222-8222-111111111111";
  const SCOPE_SHARED = "22222222-2222-4222-8222-222222222222";

  it("auto-matches unambiguous normalized merchant or confirmed reference within ±3 days and proposes review_required at 4 days", () => {
    const e1 = makeCandidate({
      id: "evt-1",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Żabka",
      },
    });
    const b1Plus3 = makeCandidate({
      id: "bank-plus-3",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-18",
        occurred: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "ZABKA Z2341 WARSZAWA",
        title: "PLATNOSC KARTA",
      },
    });
    expect(matchInbox([e1], [b1Plus3]).get("evt-1")).toBe("bank-plus-3");

    const b1Minus3 = makeCandidate({
      id: "bank-minus-3",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-12",
        occurred: "2026-12-12",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "ZABKA Z2341",
      },
    });
    expect(matchInbox([e1], [b1Minus3]).get("evt-1")).toBe("bank-minus-3");

    // 4 days apart -> proposal ("review_required"), NEVER auto-match!
    const b1Plus4 = makeCandidate({
      id: "bank-plus-4",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-19",
        occurred: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "ZABKA Z2341",
      },
    });
    expect(matchInbox([e1], [b1Plus4]).get("evt-1")).toBe("review_required");

    const b1Minus4 = makeCandidate({
      id: "bank-minus-4",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-11",
        occurred: "2026-12-11",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "ZABKA Z2341",
      },
    });
    expect(matchInbox([e1], [b1Minus4]).get("evt-1")).toBe("review_required");

    // Confirmed reference matches even with different merchant wording
    const eRef = makeCandidate({
      id: "evt-ref",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      reference: "AUTH-99881",
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Corner Store",
      },
    });
    const bRef = makeCandidate({
      id: "bank-ref",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      reference: "auth 99881",
      row: {
        booked: "2026-12-16",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "POS TERMINAL 4412",
      },
    });
    expect(matchInbox([eRef], [bRef]).get("evt-ref")).toBe("bank-ref");
  });

  it("marks duplicate same-day -4299n multiplicity as review_required unless disambiguated by distinct references", () => {
    const e1 = makeCandidate({
      id: "evt-1",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Biedronka",
      },
    });
    const e2 = makeCandidate({
      id: "evt-2",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Biedronka",
      },
    });
    const b1 = makeCandidate({
      id: "bank-1",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "BIEDRONKA 4123",
      },
    });
    const b2 = makeCandidate({
      id: "bank-2",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "BIEDRONKA 4123",
      },
    });

    // 1 -> 2, 2 -> 1, 2 -> 2 all require review_required!
    expect(matchInbox([e1], [b1, b2]).get("evt-1")).toBe("review_required");
    const m21 = matchInbox([e1, e2], [b1]);
    expect(m21.get("evt-1")).toBe("review_required");
    expect(m21.get("evt-2")).toBe("review_required");
    const m22 = matchInbox([e1, e2], [b1, b2]);
    expect(m22.get("evt-1")).toBe("review_required");
    expect(m22.get("evt-2")).toBe("review_required");

    // Distinct confirmed references on both sides disambiguate cleanly
    const e1Ref = { ...e1, reference: "TX-AAA" };
    const e2Ref = { ...e2, reference: "TX-BBB" };
    const b1Ref = { ...b1, reference: "TX-AAA" };
    const b2Ref = { ...b2, reference: "TX-BBB" };
    const disambiguated = matchInbox([e1Ref, e2Ref], [b1Ref, b2Ref]);
    expect(disambiguated.get("evt-1")).toBe("bank-1");
    expect(disambiguated.get("evt-2")).toBe("bank-2");

    // Distinct smaller purchase at same merchant does NOT block exact match
    const bOtherAmount = makeCandidate({
      id: "bank-small",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -1500n, currency: "PLN" },
        payee: "BIEDRONKA 4123",
      },
    });
    expect(matchInbox([e1], [b1, bOtherAmount]).get("evt-1")).toBe("bank-1");
  });

  it("forces review_required for hotel, gas station, car rental, tip change, FX mismatch, partial charge, reversal/cancellation, uncertain flag, and scope conflict", () => {
    const cases: Array<{
      readonly label: string;
      readonly event: InboxCandidate;
      readonly bank: InboxCandidate;
    }> = [
      {
        label: "hotel",
        event: makeCandidate({
          id: "e-hotel",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -45000n, currency: "PLN" },
            payee: "Hotel Hilton Warsaw",
          },
        }),
        bank: makeCandidate({
          id: "b-hotel",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -45000n, currency: "PLN" },
            payee: "HOTEL HILTON WARSAW",
          },
        }),
      },
      {
        label: "gas_station",
        event: makeCandidate({
          id: "e-fuel",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -25000n, currency: "PLN" },
            payee: "Orlen Stacja Paliw 12",
          },
        }),
        bank: makeCandidate({
          id: "b-fuel",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -25000n, currency: "PLN" },
            payee: "PKN ORLEN STACJA PALIW 12",
          },
        }),
      },
      {
        label: "car_rental",
        event: makeCandidate({
          id: "e-rental",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -80000n, currency: "PLN" },
            payee: "Sixt Car Rental",
          },
        }),
        bank: makeCandidate({
          id: "b-rental",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -80000n, currency: "PLN" },
            payee: "SIXT CAR RENTAL WARSAW",
          },
        }),
      },
      {
        label: "tip_change",
        event: makeCandidate({
          id: "e-tip",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -12000n, currency: "PLN" },
            payee: "Trattoria Roma",
          },
        }),
        bank: makeCandidate({
          id: "b-tip",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -13500n, currency: "PLN" },
            payee: "TRATTORIA ROMA",
          },
        }),
      },
      {
        label: "fx_mismatch",
        event: makeCandidate({
          id: "e-fx",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -1000n, currency: "EUR" },
            payee: "Amazon EU",
          },
        }),
        bank: makeCandidate({
          id: "b-fx",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -4321n, currency: "PLN" },
            payee: "AMAZON EU SARL",
          },
        }),
      },
      {
        label: "partial_charge",
        event: makeCandidate({
          id: "e-partial",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -10000n, currency: "PLN" },
            payee: "Allegro",
          },
        }),
        bank: makeCandidate({
          id: "b-partial",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: -6000n, currency: "PLN" },
            payee: "ALLEGRO PL",
          },
        }),
      },
      {
        label: "reversal_opposite_sign",
        event: makeCandidate({
          id: "e-rev",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "Biedronka",
          },
        }),
        bank: makeCandidate({
          id: "b-rev",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-16",
            amount: { minor: 4299n, currency: "PLN" },
            payee: "BIEDRONKA 4123",
            title: "Anulowanie autoryzacji",
          },
        }),
      },
      {
        label: "uncertain_flag",
        event: makeCandidate({
          id: "e-uncertain",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          uncertain: true,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "Biedronka",
          },
        }),
        bank: makeCandidate({
          id: "b-uncertain",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "BIEDRONKA 4123",
          },
        }),
      },
      {
        label: "scope_conflict_same_account",
        event: makeCandidate({
          id: "e-scope-same",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "Biedronka",
          },
        }),
        bank: makeCandidate({
          id: "b-scope-same",
          accountId: ACC_1,
          scopeId: SCOPE_SHARED,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "BIEDRONKA 4123",
          },
        }),
      },
      {
        label: "scope_conflict_cross_account",
        event: makeCandidate({
          id: "e-scope-cross",
          accountId: ACC_1,
          scopeId: SCOPE_PRIV,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "Biedronka",
          },
        }),
        bank: makeCandidate({
          id: "b-scope-cross",
          accountId: ACC_2,
          scopeId: SCOPE_SHARED,
          row: {
            booked: "2026-12-15",
            amount: { minor: -4299n, currency: "PLN" },
            payee: "BIEDRONKA 4123",
          },
        }),
      },
    ];

    for (const c of cases) {
      const res = matchInbox([c.event], [c.bank]);
      expect(res.get(c.event.id), `case ${c.label}`).toBe("review_required");
    }
  });

  it("blocks sibling auto-match when a competing uncertain booking exists and handles BP, Hotel Hilton, and generic-token false positives", () => {
    // Critical #4: competing uncertain (review_required) booking E1 MUST block auto-matching B1 to E2
    const e1Uncertain = makeCandidate({
      id: "evt-uncertain-1",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      uncertain: true,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Biedronka",
      },
    });
    const e2Clean = makeCandidate({
      id: "evt-clean-2",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      uncertain: false,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Biedronka",
      },
    });
    const b1 = makeCandidate({
      id: "bank-1",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-16",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "BIEDRONKA 4123",
      },
    });
    const compRes = matchInbox([e1Uncertain, e2Clean], [b1]);
    expect(compRes.get("evt-uncertain-1")).toBe("review_required");
    expect(compRes.get("evt-clean-2")).toBe("review_required");

    // Important #2: "BP" vs "BP STACJA PALIW 123" matches merchant and flags review_required (gas station)
    const eBp = makeCandidate({
      id: "evt-bp",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -21000n, currency: "PLN" },
        payee: "BP",
      },
    });
    const bBp = makeCandidate({
      id: "bank-bp",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-16",
        amount: { minor: -21000n, currency: "PLN" },
        payee: "BP STACJA PALIW 123",
      },
    });
    expect(matchInbox([eBp], [bBp]).get("evt-bp")).toBe("review_required");

    // Important #2: "Hotel Hilton" vs "HILTON WARSAW" matches merchant and flags review_required (hotel)
    const eHilton = makeCandidate({
      id: "evt-hilton",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -45000n, currency: "PLN" },
        payee: "Hotel Hilton",
      },
    });
    const bHilton = makeCandidate({
      id: "bank-hilton",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-16",
        amount: { minor: -45000n, currency: "PLN" },
        payee: "HILTON WARSAW",
      },
    });
    expect(matchInbox([eHilton], [bHilton]).get("evt-hilton")).toBe(
      "review_required",
    );

    // Important #2: generic words ("Sklep", "POS") MUST NOT falsely match distinct merchants
    const eSklepBiedronka = makeCandidate({
      id: "evt-sklep",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Sklep Biedronka",
      },
    });
    const bGenericSklep = makeCandidate({
      id: "bank-sklep",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Sklep",
      },
    });
    expect(matchInbox([eSklepBiedronka], [bGenericSklep]).get("evt-sklep")).toBeUndefined();

    const ePosBiedronka = makeCandidate({
      id: "evt-pos",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Biedronka POS",
      },
    });
    const bGenericPos = makeCandidate({
      id: "bank-pos",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "POS",
      },
    });
    expect(matchInbox([ePosBiedronka], [bGenericPos]).get("evt-pos")).toBeUndefined();

    // Audit regression #3: distinct primary brands sharing a district token MUST NOT match
    const eLidlMokotow = makeCandidate({
      id: "evt-lidl-mokotow",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Lidl Mokotow",
      },
    });
    const bCarrefourMokotow = makeCandidate({
      id: "bank-carrefour-mokotow",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Carrefour Mokotow",
      },
    });
    expect(
      matchInbox([eLidlMokotow], [bCarrefourMokotow]).size,
    ).toBe(0);

    // Audit regression #3: unbounded partial-word substring ("Tesco" inside "Montesco") MUST NOT match
    const eTesco = makeCandidate({
      id: "evt-tesco",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Tesco",
      },
    });
    const bMontesco = makeCandidate({
      id: "bank-montesco",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -4299n, currency: "PLN" },
        payee: "Montesco",
      },
    });
    expect(matchInbox([eTesco], [bMontesco]).size).toBe(0);

    // Audit regression #3: 2-char brand in multi-token name ("BP Mokotow" vs "BP") MUST match as review_required
    const eBpMokotow = makeCandidate({
      id: "evt-bp-mokotow",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -21000n, currency: "PLN" },
        payee: "BP Mokotow",
      },
    });
    const bBpShort = makeCandidate({
      id: "bank-bp-short",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        amount: { minor: -21000n, currency: "PLN" },
        payee: "BP",
      },
    });
    expect(matchInbox([eBpMokotow], [bBpShort]).get("evt-bp-mokotow")).toBe(
      "review_required",
    );
    expect(matchInbox([bBpShort], [eBpMokotow]).get("bank-bp-short")).toBe(
      "review_required",
    );
  });

  it("I1: rejects distinct brands sharing a first word while keeping store-code and city-suffix matches", () => {
    const distinctBrandPairs: ReadonlyArray<readonly [string, string]> = [
      ["Media Markt", "Media Expert"],
      ["Bank Millennium", "Bank Pekao"],
      ["Euro RTV", "Euro Net"],
    ];

    for (const [idx, [leftPayee, rightPayee]] of distinctBrandPairs.entries()) {
      const booking = makeCandidate({
        id: `book-i1-distinct-${idx}`,
        accountId: ACC_1,
        scopeId: SCOPE_PRIV,
        row: {
          booked: "2026-12-15",
          amount: { minor: -19999n, currency: "PLN" },
          payee: leftPayee,
        },
      });
      const bank = makeCandidate({
        id: `bank-i1-distinct-${idx}`,
        accountId: ACC_1,
        scopeId: SCOPE_PRIV,
        row: {
          booked: "2026-12-15",
          amount: { minor: -19999n, currency: "PLN" },
          payee: rightPayee,
        },
      });
      expect(matchInbox([booking], [bank]).size).toBe(0);
      expect(matchInbox([bank], [booking]).size).toBe(0);
    }

    const validPairs: ReadonlyArray<readonly [string, string]> = [
      ["Biedronka Warszawa", "BIEDRONKA 4123"],
      ["Media Markt", "MediaMarkt"],
      ["Media Markt", "MEDIA MARKT WARSZAWA"],
    ];

    for (const [idx, [leftPayee, rightPayee]] of validPairs.entries()) {
      const booking = makeCandidate({
        id: `book-i1-valid-${idx}`,
        accountId: ACC_1,
        scopeId: SCOPE_PRIV,
        row: {
          booked: "2026-12-15",
          amount: { minor: -19999n, currency: "PLN" },
          payee: leftPayee,
        },
      });
      const bank = makeCandidate({
        id: `bank-i1-valid-${idx}`,
        accountId: ACC_1,
        scopeId: SCOPE_PRIV,
        row: {
          booked: "2026-12-15",
          amount: { minor: -19999n, currency: "PLN" },
          payee: rightPayee,
        },
      });
      expect(matchInbox([booking], [bank]).get(`book-i1-valid-${idx}`)).toBe(
        `bank-i1-valid-${idx}`,
      );
    }
  });

  it("C4 (round 2): flags changed amounts (tip / partial) across days 4–6 as review_required instead of falling through", () => {
    const baseEvent = makeCandidate({
      id: "evt-day4-6",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -5000n, currency: "PLN" },
        payee: "Bistro Mokotow",
      },
    });
    const bankDay4Tip = makeCandidate({
      id: "bank-day4-tip",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-19",
        occurred: "2026-12-19",
        amount: { minor: -5500n, currency: "PLN" },
        payee: "BISTRO MOKOTOW",
      },
    });
    const bankDay6Partial = makeCandidate({
      id: "bank-day6-partial",
      accountId: ACC_1,
      scopeId: SCOPE_PRIV,
      row: {
        booked: "2026-12-21",
        occurred: "2026-12-21",
        amount: { minor: -3000n, currency: "PLN" },
        payee: "BISTRO MOKOTOW",
      },
    });
    expect(matchInbox([baseEvent], [bankDay4Tip]).get("evt-day4-6")).toBe(
      "review_required",
    );
    expect(matchInbox([baseEvent], [bankDay6Partial]).get("evt-day4-6")).toBe(
      "review_required",
    );
  });
});

describe("M3v2-21 · Bidirectional Inbox reconciliation, purchase multiplicity, PSD2 checkpoint guard, rollback & data health", () => {
  const ORIGIN = "http://localhost:3510";
  const RP_ID = "localhost";

  let db: TestDatabase;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());

    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
    );

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  function buildAuthOptions(overrides: Partial<AuthOptions> = {}): AuthOptions {
    return {
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rpID: RP_ID,
      rpName: "Tresorium",
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
      keyring,
      freshAgeSeconds: 300,
      ...overrides,
    };
  }

  async function signUpUser(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ): Promise<{
    userId: string;
    jar: CookieJar;
    csrfToken: string;
    workspaceId: string;
    ctx: Ctx;
  }> {
    const email = `${label}-${crypto.randomBytes(4).toString("hex")}@tresorium.test`;
    const password = `Tr3s0rium!M3v221-${crypto.randomBytes(6).toString("hex")}`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": `TresoriumM3v221Test/${label}`,
      },
      payload: { name: `User ${label}`, email, password },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));
    const userId = (signUpRes.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: jar.header() },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const prefsRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: jar.header() },
    });
    expect(prefsRes.statusCode).toBe(200);
    const workspaceId = (prefsRes.json() as { workspaceId: string }).workspaceId;

    return {
      userId,
      jar,
      csrfToken,
      workspaceId,
      ctx: { workspace_id: workspaceId, user_id: userId, role: "owner" },
    };
  }

  async function enableModules(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    modules: readonly string[],
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/modules",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { enabledModules: [...modules] },
    });
    expect(res.statusCode).toBe(200);
  }

  async function createAccount(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    params: {
      name: string;
      visibility: "private" | "shared";
      openingBalanceMinor: string;
      currency?: string;
    },
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        name: params.name,
        kind: "checking",
        currency: params.currency ?? "PLN",
        visibility: params.visibility,
        openingBalanceMinor: params.openingBalanceMinor,
        openingBalanceOn: "2026-01-01",
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { account: { id: string } }).account.id;
  }

  async function createInboxToken(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string; workspaceId: string },
    source: string,
  ): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/security/tokens",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "x-workspace-id": user.workspaceId,
        "content-type": "application/json",
      },
      payload: {
        name: `Inbox token ${source}`,
        scopes: ["write:inbox"],
        inboxSource: source,
        expiresInDays: 30,
      },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { token: string }).token;
  }

  async function putAlias(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    alias: string,
    accountId: string,
  ): Promise<void> {
    const res = await app.inject({
      method: "PUT",
      url: `/api/v1/inbox/aliases/${alias}`,
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: { accountId },
    });
    expect(res.statusCode).toBe(200);
  }

  async function sendWebhook(
    app: Awaited<ReturnType<typeof buildServer>>,
    inboxToken: string,
    payload: {
      amountMinor: string;
      currency: string;
      occurredAt: string;
      merchant: string;
      accountAlias: string;
      source: string;
      externalEventId: string;
    },
  ): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/inbox",
      headers: {
        authorization: `Bearer ${inboxToken}`,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload,
    });
    expect(res.statusCode).toBe(202);
  }

  async function previewAndCommitCsv(
    app: Awaited<ReturnType<typeof buildServer>>,
    user: { jar: CookieJar; csrfToken: string },
    accountId: string,
    rows: ReadonlyArray<
      readonly [string, string, string, string, string, string, string]
    >,
  ): Promise<{
    batchId: string;
    postedIds: string[];
    duplicateIds: string[];
    decisions: Array<{
      rowIndex: number;
      decision: string;
      transactionId: string | null;
      reason: string | null;
    }>;
  }> {
    const previewRes = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "content-type": "application/json",
      },
      payload: {
        accountId,
        format: "csv",
        fileBase64: makeCsvBase64(rows),
        mapping: CUSTOM_CSV_MAPPING,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json() as {
      status: string;
      batch: { id: string; inputHash: string; revision: string };
    };
    expect(previewBody.status).toBe("ready");

    const commitRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${previewBody.batch.id}/commit`,
      headers: {
        origin: ORIGIN,
        cookie: user.jar.header(),
        "x-csrf-token": user.csrfToken,
        "idempotency-key": crypto.randomUUID(),
        "content-type": "application/json",
      },
      payload: {
        inputHash: previewBody.batch.inputHash,
        revision: previewBody.batch.revision,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    const commitBody = commitRes.json() as {
      batch: { id: string };
      postedIds: string[];
      duplicateIds: string[];
      decisions: Array<{
        rowIndex: number;
        decision: string;
        transactionId: string | null;
        reason: string | null;
      }>;
    };
    return {
      batchId: commitBody.batch.id,
      postedIds: commitBody.postedIds,
      duplicateIds: commitBody.duplicateIds,
      decisions: commitBody.decisions,
    };
  }

  async function seedBankConnection(params: {
    ctx: Ctx;
    accountId: string;
    remoteAccountUid: string;
    currency?: string;
  }): Promise<{ connectionId: string; linkId: string }> {
    return withScope(
      params.ctx,
      async (tx) => {
        const accRes = await tx.client.query<{
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
          currency: string;
        }>(
          `SELECT workspace_id, scope_id, owner_user_id, visibility, currency
           FROM public.accounts
           WHERE id = $1::uuid`,
          [params.accountId],
        );
        const acc = accRes.rows[0]!;
        const connId = crypto.randomUUID();
        const scope = {
          workspace_id: acc.workspace_id,
          scope_id: acc.scope_id,
          owner_user_id: acc.owner_user_id,
          visibility: acc.visibility,
        };
        const sealed = await seal(
          tx,
          scope,
          connId,
          new Uint8Array(
            Buffer.from(
              JSON.stringify({
                v: 1,
                provider: "enable_banking",
                sessionId: `sess-${connId}`,
                aspspName: "Mock Bank",
                aspspCountry: "PL",
                psuType: "personal",
                authorizedAt: "2026-04-01T10:00:00.000Z",
              }),
              "utf8",
            ),
          ),
          { keyring },
        );
        await tx.client.query(
          `INSERT INTO public.bank_connections (
             id, workspace_id, scope_id, owner_user_id, visibility,
             connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
             status, valid_until,
             session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
             $6::uuid, 'enable_banking', 'Mock Bank', 'PL', 'personal',
             'active', now() + interval '60 days',
             $7::uuid, $8::integer, $9::bytea, $10::bytea, $11::bytea
           )`,
          [
            connId,
            acc.workspace_id,
            acc.scope_id,
            acc.owner_user_id,
            acc.visibility,
            params.ctx.user_id,
            sealed.keyId,
            sealed.version,
            Buffer.from(sealed.nonce),
            Buffer.from(sealed.tag),
            Buffer.from(sealed.ciphertext),
          ],
        );
        const linkRes = await tx.client.query<{ id: string }>(
          `INSERT INTO public.bank_account_links (
             workspace_id, scope_id, owner_user_id, visibility,
             bank_connection_id, remote_account_uid, account_id,
             iban_masked, account_name, currency, active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::text, $7::uuid,
             'PL**1234', 'Mock Checking', $8::text, true
           )
           RETURNING id`,
          [
            acc.workspace_id,
            acc.scope_id,
            acc.owner_user_id,
            acc.visibility,
            connId,
            params.remoteAccountUid,
            params.accountId,
            params.currency ?? acc.currency,
          ],
        );
        return { connectionId: connId, linkId: linkRes.rows[0]!.id };
      },
      { pool: appPool },
    );
  }

  function createStaticProvider(pagesByCursor: Record<string, Page>): BankSyncProvider {
    return {
      begin: async () => ({ url: "https://bank.test/auth" }),
      complete: async () => ({
        ref: { id: crypto.randomUUID(), provider: "enable_banking" },
        validUntil: "2027-03-01T00:00:00.000Z",
      }),
      pull: async (_ctx, _ref, _since, cursor) => {
        const key = cursor ?? "__start__";
        const page = pagesByCursor[key];
        if (!page) {
          return { rows: [], next: null, balance: null };
        }
        return page;
      },
      revoke: async () => undefined,
    };
  }

  async function countPostedAndDelta(
    ctx: Ctx,
    accountId: string,
    openingMinor: bigint,
  ): Promise<[number, bigint]> {
    return withScope(
      ctx,
      async (tx) => {
        const cntRes = await tx.client.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM public.transactions
           WHERE account_id = $1::uuid
             AND status = 'posted'
             AND posting_kind = 'ordinary'`,
          [accountId],
        );
        const bal = await balance(tx, accountId, "2026-12-31");
        return [Number(cntRes.rows[0]!.c), bal.minor - openingMinor];
      },
      { pool: appPool },
    );
  }

  it("produces [1, -4299n] across all 6 permutations of Webhook / CSV / PSD2 and wires bank-first POST /api/v1/inbox/:id/match", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });

    try {
      const permutations: ReadonlyArray<
        readonly ["webhook" | "csv" | "psd2", "webhook" | "csv" | "psd2", "webhook" | "csv" | "psd2"]
      > = [
        ["webhook", "csv", "psd2"],
        ["webhook", "psd2", "csv"],
        ["csv", "webhook", "psd2"],
        ["csv", "psd2", "webhook"],
        ["psd2", "webhook", "csv"],
        ["psd2", "csv", "webhook"],
      ];

      for (let idx = 0; idx < permutations.length; idx++) {
        const perm = permutations[idx]!;
        const user = await signUpUser(app, `perm-${idx}`);
        await enableModules(app, user, ["inbox"]);

        const openingMinor = 10000n;
        const accId = await createAccount(app, user, {
          name: `Perm ${idx}`,
          visibility: "private",
          openingBalanceMinor: openingMinor.toString(10),
        });
        await putAlias(app, user, "card-main", accId);
        const inboxToken = await createInboxToken(
          app,
          user,
          "android_notification",
        );
        const { connectionId } = await seedBankConnection({
          ctx: user.ctx,
          accountId: accId,
          remoteAccountUid: `remote-perm-${idx}`,
        });

        const psd2Row: BankRow = {
          sourceId: `psd2-perm-${idx}-1`,
          booked: "2026-12-16",
          occurred: "2026-12-15",
          amount: { minor: -4299n, currency: "PLN" },
          payee: "BIEDRONKA 4123 WARSZAWA",
          title: "PLATNOSC KARTA",
        };
        const provider = createStaticProvider({
          __start__: {
            rows: [psd2Row],
            next: null,
            balance: { minor: 5701n, currency: "PLN" },
          },
        });

        let bankAlreadyPosted = false;

        for (const step of perm) {
          if (step === "webhook") {
            await sendWebhook(app, inboxToken, {
              amountMinor: "-4299",
              currency: "PLN",
              occurredAt: "2026-12-15T11:30:00.000Z",
              merchant: "Biedronka",
              accountAlias: "card-main",
              source: "android_notification",
              externalEventId: `evt-perm-${idx}-1`,
            });

            const listRes = await app.inject({
              method: "GET",
              url: "/api/v1/inbox?state=pending",
              headers: { cookie: user.jar.header() },
            });
            expect(listRes.statusCode).toBe(200);
            const listBody = listRes.json() as {
              events: Array<{
                id: string;
                revision: string;
                existingMatches: Array<{ transactionId: string; accountId: string }>;
              }>;
            };
            const evt = listBody.events[0]!;

            if (bankAlreadyPosted) {
              expect(evt.existingMatches.length).toBe(1);
              // Test session-only POST /api/v1/inbox/:id/match
              const patDenied = await app.inject({
                method: "POST",
                url: `/api/v1/inbox/${evt.id}/match`,
                headers: {
                  authorization: `Bearer ${inboxToken}`,
                  "idempotency-key": crypto.randomUUID(),
                  "content-type": "application/json",
                },
                payload: {
                  revision: evt.revision,
                  transactionId: evt.existingMatches[0]!.transactionId,
                },
              });
              expect(patDenied.statusCode).toBe(403);

              const matchRes = await app.inject({
                method: "POST",
                url: `/api/v1/inbox/${evt.id}/match`,
                headers: {
                  origin: ORIGIN,
                  cookie: user.jar.header(),
                  "x-csrf-token": user.csrfToken,
                  "idempotency-key": crypto.randomUUID(),
                  "content-type": "application/json",
                },
                payload: {
                  revision: evt.revision,
                  transactionId: evt.existingMatches[0]!.transactionId,
                },
              });
              expect(matchRes.statusCode).toBe(200);
              expect(matchRes.json()).toMatchObject({
                state: "matched",
                transactionId: evt.existingMatches[0]!.transactionId,
                reconciliationState: "matched",
              });
            } else {
              const accepted = await withScope(
                user.ctx,
                (tx) =>
                  acceptInbox(
                    tx,
                    user.ctx,
                    evt.id,
                    accId,
                    BigInt(evt.revision),
                    IDENTITY_PLN_FX,
                  ),
                { pool: appPool },
              );
              expect(accepted.state).toBe("accepted");
            }
          } else if (step === "csv") {
            await previewAndCommitCsv(app, user, accId, [
              [
                "2026-12-16",
                "2026-12-15",
                "BIEDRONKA 4123 WARSZAWA",
                "PLATNOSC KARTA",
                "-42.99",
                "PLN",
                "",
              ],
            ]);
            bankAlreadyPosted = true;
          } else if (step === "psd2") {
            await syncDetailed(
              user.ctx,
              { id: connectionId, provider: "enable_banking" },
              {
                pool: appPool,
                keyring,
                bankSyncProvider: provider,
                now: () => new Date("2026-12-20T12:00:00.000Z"),
              },
            );
            bankAlreadyPosted = true;
          }
        }

        const [posted, delta] = await countPostedAndDelta(
          user.ctx,
          accId,
          openingMinor,
        );
        expect([posted, delta], `permutation ${perm.join(" -> ")}`).toEqual([
          1,
          -4299n,
        ]);
      }
    } finally {
      await app.close();
    }
  }, 60_000);

  it("handles two distinct -4299n purchases via review_required -> resolution to 2 posted entries (-8598n) and distinguishes same-source replay", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });

    try {
      const user = await signUpUser(app, "multiplicity");
      await enableModules(app, user, ["inbox", "data_health"]);

      const openingMinor = 20000n;
      const accId = await createAccount(app, user, {
        name: "Multiplicity Card",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      await putAlias(app, user, "mult-card", accId);
      const inboxToken = await createInboxToken(
        app,
        user,
        "android_notification",
      );
      const { connectionId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accId,
        remoteAccountUid: "remote-mult-1",
      });

      // Accept ONE inbox purchase (-4299n Biedronka on 2026-12-15)
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "mult-card",
        source: "android_notification",
        externalEventId: "evt-mult-1",
      });

      const list1 = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox?state=pending",
          headers: { cookie: user.jar.header() },
        })
      ).json() as { events: Array<{ id: string; revision: string }> };
      const evt1 = list1.events[0]!;

      const accept1 = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            evt1.id,
            accId,
            BigInt(evt1.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(accept1.state).toBe("accepted");

      // Bank delivers TWO distinct -4299n purchases with different IDs on the same day!
      const twoPurchasesProvider = createStaticProvider({
        __start__: {
          rows: [
            {
              sourceId: "bank-purchase-A",
              booked: "2026-12-16",
              occurred: "2026-12-15",
              amount: { minor: -4299n, currency: "PLN" },
              payee: "BIEDRONKA 4123",
              title: "Zakupy 1",
            },
            {
              sourceId: "bank-purchase-B",
              booked: "2026-12-16",
              occurred: "2026-12-15",
              amount: { minor: -4299n, currency: "PLN" },
              payee: "BIEDRONKA 4123",
              title: "Zakupy 2",
            },
          ],
          next: null,
          balance: { minor: 11402n, currency: "PLN" },
        },
      });

      await syncDetailed(
        user.ctx,
        { id: connectionId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPurchasesProvider,
          now: () => new Date("2026-12-17T12:00:00.000Z"),
        },
      );

      // Neither bank row fell through to M1 post() fallback -> STILL 1 posted tx (-4299n)!
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        1,
        -4299n,
      ]);

      // Data health MUST expose actionable link to /inbox?filter=review_required
      const healthBefore = await withScope(
        user.ctx,
        (tx) =>
          getDataHealth(tx, "all", { from: "2026-12-01", to: "2027-01-01" }),
        { pool: appPool },
      );
      const inboxIssuesBefore = healthBefore.value.filter((i) =>
        i.fixPath.startsWith("/inbox?filter=review_required"),
      );
      expect(inboxIssuesBefore.length).toBeGreaterThanOrEqual(1);
      for (const issue of inboxIssuesBefore) {
        expect(isAllowedFixPath(issue.fixPath, ["data_health", "inbox"])).toBe(
          true,
        );
      }
      // Zero raw merchant/description leakage in data_health
      expect(JSON.stringify(healthBefore)).not.toContain("BIEDRONKA");

      // GET /api/v1/inbox surfaces both unresolved bank-side reviews with candidate booking
      const reviewListRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=review_required",
        headers: { cookie: user.jar.header() },
      });
      expect(reviewListRes.statusCode).toBe(200);
      const reviewListBody = reviewListRes.json() as {
        pendingReviews: Array<{
          confirmationId: string;
          sourceRef: string;
          candidateBookings: Array<{ bookingId: string; transactionId: string }>;
        }>;
      };
      expect(reviewListBody.pendingReviews).toHaveLength(2);
      const revA = reviewListBody.pendingReviews.find(
        (r) => r.sourceRef === "bank-purchase-A",
      )!;
      const revB = reviewListBody.pendingReviews.find(
        (r) => r.sourceRef === "bank-purchase-B",
      )!;
      expect(revA.candidateBookings).toHaveLength(1);
      const bookingId = revA.candidateBookings[0]!.bookingId;

      // Resolve review A by linking to the accepted inbox booking
      const resolveARes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${revA.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          action: "link_booking",
          bookingId,
        },
      });
      expect(resolveARes.statusCode).toBe(200);

      // Resolve review B by posting as a distinct 2nd purchase
      const resolveBRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${revB.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          action: "post_new",
        },
      });
      expect(resolveBRes.statusCode).toBe(200);

      // After resolution: STRICTLY 2 posted transactions, total delta -8598n!
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        2,
        -8598n,
      ]);

      // Re-syncing the exact same source rows (same-source replay) MUST NOT create a 3rd entry!
      await syncDetailed(
        user.ctx,
        { id: connectionId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPurchasesProvider,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
        },
      );
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        2,
        -8598n,
      ]);

      // Data health discrepancy cleared after resolution!
      const healthAfter = await withScope(
        user.ctx,
        (tx) =>
          getDataHealth(tx, "all", { from: "2026-12-01", to: "2027-01-01" }),
        { pool: appPool },
      );
      expect(
        healthAfter.value.filter((i) =>
          i.fixPath.startsWith("/inbox?filter=review_required"),
        ),
      ).toHaveLength(0);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("preserves user decisions (splits, tags, document, M2 shared_settlements & published_source_revision) on bank_match, updates booked_on & FX snapshot while keeping occurred_on, protects bank_match in rollback, and guards PSD2 checkpoint & reversal/cross-scope", async () => {
    const fxRatesByDay: Record<string, { n: bigint; d: bigint }> = {
      "2026-12-15": { n: 420n, d: 100n },
      "2026-12-17": { n: 435n, d: 100n },
    };
    const mockFxProvider: PriceProvider = {
      spot: async (instrument, currency) => ({
        instrument,
        currency,
        value: { n: 435n, d: 100n },
        at: "2026-12-17T12:00:00.000Z",
        source: "nbp",
        basis: "fixing",
      }),
      history: async (instrument, currency, from, to) => {
        const day = to in fxRatesByDay ? to : from;
        const rate = fxRatesByDay[day] ?? { n: 420n, d: 100n };
        return [
          {
            instrument,
            currency,
            value: rate,
            at: `${day}T12:00:00.000Z`,
            source: "nbp",
            basis: "fixing",
          },
        ];
      },
    };

    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
      fxOptions: {
        nbpProvider: mockFxProvider,
        ecbProvider: mockFxProvider,
        liveProvider: mockFxProvider,
      },
    });

    try {
      const user = await signUpUser(app, "preserve-decisions");
      await enableModules(app, user, [
        "inbox",
        "household",
        "receipts_invoices",
        "data_health",
      ]);

      const eurAccId = await createAccount(app, user, {
        name: "EUR Private Card",
        visibility: "private",
        currency: "EUR",
        openingBalanceMinor: "100000",
      });
      const plnAccId = await createAccount(app, user, {
        name: "PLN Private Card",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "50000",
      });
      const sharedPlnAccId = await createAccount(app, user, {
        name: "PLN Shared",
        visibility: "shared",
        currency: "PLN",
        openingBalanceMinor: "50000",
      });

      await putAlias(app, user, "eur-main", eurAccId);
      await putAlias(app, user, "pln-main", plnAccId);
      const inboxToken = await createInboxToken(
        app,
        user,
        "android_notification",
      );

      // Create two categories and a tag in private scope
      const createCat = async (name: string): Promise<string> => {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/categories",
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { name, kind: "expense", visibility: "private" },
        });
        expect(res.statusCode).toBe(201);
        return (res.json() as { category: { id: string } }).category.id;
      };
      const catA = await createCat("Electronics");
      const catB = await createCat("Shipping");

      // 1. Accept EUR inbox event on 2026-12-15 (-100.00 EUR = -10000n)
      await sendWebhook(app, inboxToken, {
        amountMinor: "-10000",
        currency: "EUR",
        occurredAt: "2026-12-15T09:00:00.000Z",
        merchant: "MediaMarkt",
        accountAlias: "eur-main",
        source: "android_notification",
        externalEventId: "evt-eur-preserve-1",
      });
      const eurEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;

      const acceptEur = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            eurEvt.id,
            eurAccId,
            BigInt(eurEvt.revision),
            {
              instrument: "EUR/PLN",
              currency: "PLN",
              value: { n: 420n, d: 100n },
              at: "2026-12-15T12:00:00.000Z",
              source: "nbp",
              basis: "fixing",
            },
            { categoryId: catA },
          ),
        { pool: appPool },
      );
      const eurTxId = acceptEur.transactionId!;

      // Add splits, tag, document link, AND selective M2 share onto eurTxId!
      const preMatchMeta = await withScope(
        user.ctx,
        async (tx) => {
          const scopeRes = await tx.client.query<{ scope_id: string }>(
            "SELECT scope_id FROM public.accounts WHERE id = $1::uuid",
            [eurAccId],
          );
          const privScopeId = scopeRes.rows[0]!.scope_id;

          await split(tx, eurTxId, [
            { category: catA, minor: -8000n, note: "Gadget" },
            { category: catB, minor: -2000n, note: "Delivery" },
          ]);

          const tagRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.tags (workspace_id, scope_id, owner_user_id, visibility, name)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', 'warranty')
             RETURNING id`,
            [user.workspaceId, privScopeId, user.userId],
          );
          const tagId = tagRes.rows[0]!.id;
          await tx.client.query(
            `INSERT INTO public.transaction_tags (workspace_id, scope_id, owner_user_id, visibility, transaction_id, tag_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid)`,
            [user.workspaceId, privScopeId, user.userId, eurTxId, tagId],
          );

          const docRes = await tx.client.query<{ id: string }>(
            `INSERT INTO public.documents (
               workspace_id, scope_id, owner_user_id, visibility,
               doc_type, original_filename, mime_type, plain_size_bytes,
               captured_on, vendor_name, uploaded_by_user_id, status,
               storage_backend, storage_key,
               cipher_size_bytes, plain_sha256, wrapped_file_key,
               wrap_nonce, wrap_tag, content_nonce, content_tag
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, 'private',
               'invoice', 'mediamarkt.pdf', 'application/pdf', 128,
               '2026-04-06', 'MediaMarkt', $4::uuid, 'ready',
               'disk', $5::text,
               144, $6::bytea, $7::bytea,
               $8::bytea, $9::bytea, $10::bytea, $11::bytea
             )
             RETURNING id`,
            [
              user.workspaceId,
              privScopeId,
              user.userId,
              user.userId,
              `docs/${crypto.randomUUID()}.enc`,
              crypto.randomBytes(32),
              crypto.randomBytes(32),
              crypto.randomBytes(12),
              crypto.randomBytes(16),
              crypto.randomBytes(12),
              crypto.randomBytes(16),
            ],
          );
          const docId = docRes.rows[0]!.id;
          await tx.client.query(
            `INSERT INTO public.document_transaction_links (
               workspace_id, scope_id, owner_user_id, visibility,
               document_id, transaction_id, allocated_minor
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, $5::uuid, 10000)`,
            [user.workspaceId, privScopeId, user.userId, docId, eurTxId],
          );

          const sharedSettlementId = await share(tx, eurTxId, false, {
            label: "MediaMarkt Shared",
            keyring,
          });

          const beforeRow = await tx.client.query<{
            fx_snapshot_id: string;
            revision: string;
          }>(
            "SELECT fx_snapshot_id, revision::text AS revision FROM public.transactions WHERE id = $1::uuid",
            [eurTxId],
          );
          const linkRow = await tx.client.query<{
            published_source_revision: string;
          }>(
            "SELECT published_source_revision::text AS published_source_revision FROM public.settlement_source_links WHERE source_transaction_id = $1::uuid",
            [eurTxId],
          );
          const ssRow = await tx.client.query<{
            revision: string;
            ciphertext_hex: string;
          }>(
            "SELECT revision::text AS revision, encode(payload_ciphertext, 'hex') AS ciphertext_hex FROM public.shared_settlements WHERE id = $1::uuid",
            [sharedSettlementId],
          );

          return {
            tagId,
            docId,
            sharedSettlementId,
            beforeFxSnapshotId: beforeRow.rows[0]!.fx_snapshot_id,
            beforeTxRevision: BigInt(beforeRow.rows[0]!.revision),
            publishedSourceRevision: linkRow.rows[0]!.published_source_revision,
            sharedSettlementRevision: ssRow.rows[0]!.revision,
            sharedSettlementCiphertext: ssRow.rows[0]!.ciphertext_hex,
          };
        },
        { pool: appPool },
      );

      // Commit CSV batch containing:
      // - row 0: MediaMarkt settled on 2026-12-17 (+2d, EUR -> 4.35 PLN/EUR)
      // - row 1: brand-new Spotify -15.00 EUR on 2026-12-17
      const csvCommit = await previewAndCommitCsv(app, user, eurAccId, [
        [
          "2026-12-17",
          "2026-12-15",
          "MEDIAMARKT DE",
          "CARD SETTLEMENT",
          "-100.00",
          "EUR",
          "csv-mm-1",
        ],
        [
          "2026-12-17",
          "2026-12-17",
          "Spotify EU",
          "Subscription",
          "-15.00",
          "EUR",
          "csv-spot-1",
        ],
      ]);
      expect(csvCommit.postedIds).toHaveLength(1);
      expect(csvCommit.duplicateIds).toContain(eurTxId);

      // Verify ALL user decisions preserved + booked_on/source/fx updated + occurred_on preserved + M2 untouched!
      const afterState = await withScope(
        user.ctx,
        async (tx) => {
          const txRow = (
            await tx.client.query<{
              booked_on: string;
              occurred_on: string | null;
              source_id: string | null;
              base_amount_minor: string;
              fx_snapshot_id: string;
              status: string;
              revision: string;
            }>(
              `SELECT booked_on::text AS booked_on, occurred_on::text AS occurred_on,
                      source_id, base_amount_minor::text AS base_amount_minor,
                      fx_snapshot_id, status, revision::text AS revision
               FROM public.transactions WHERE id = $1::uuid`,
              [eurTxId],
            )
          ).rows[0]!;
          const splitsRows = (
            await tx.client.query<{
              category_id: string;
              amount_minor: string;
              base_amount_minor: string;
              note: string | null;
            }>(
              `SELECT category_id, amount_minor::text AS amount_minor,
                      base_amount_minor::text AS base_amount_minor, note
               FROM public.splits WHERE transaction_id = $1::uuid ORDER BY position ASC`,
              [eurTxId],
            )
          ).rows;
          const tagsRows = (
            await tx.client.query<{ tag_id: string }>(
              "SELECT tag_id FROM public.transaction_tags WHERE transaction_id = $1::uuid",
              [eurTxId],
            )
          ).rows;
          const docsRows = (
            await tx.client.query<{ document_id: string }>(
              "SELECT document_id FROM public.document_transaction_links WHERE transaction_id = $1::uuid",
              [eurTxId],
            )
          ).rows;
          const sslRow = (
            await tx.client.query<{ published_source_revision: string }>(
              "SELECT published_source_revision::text AS published_source_revision FROM public.settlement_source_links WHERE source_transaction_id = $1::uuid",
              [eurTxId],
            )
          ).rows[0]!;
          const ssRow = (
            await tx.client.query<{ revision: string; ciphertext_hex: string }>(
              "SELECT revision::text AS revision, encode(payload_ciphertext, 'hex') AS ciphertext_hex FROM public.shared_settlements WHERE id = $1::uuid",
              [preMatchMeta.sharedSettlementId],
            )
          ).rows[0]!;
          const effectRows = (
            await tx.client.query<{ kind: string; transaction_id: string }>(
              "SELECT kind, transaction_id FROM public.import_effects WHERE batch_id = $1::uuid AND transaction_id = $2::uuid",
              [csvCommit.batchId, eurTxId],
            )
          ).rows;
          const bookingRow = (
            await tx.client.query<{
              reconciliation_state: string;
              settled_on: string | null;
            }>(
              "SELECT reconciliation_state, settled_on::text AS settled_on FROM public.inbox_bookings WHERE transaction_id = $1::uuid",
              [eurTxId],
            )
          ).rows[0]!;

          return {
            txRow,
            splitsRows,
            tagsRows,
            docsRows,
            sslRow,
            ssRow,
            effectRows,
            bookingRow,
          };
        },
        { pool: appPool },
      );

      expect(afterState.txRow.booked_on).toBe("2026-12-17");
      expect(afterState.txRow.occurred_on).toBe("2026-12-15");
      expect(afterState.txRow.source_id).toBe("csv-mm-1");
      expect(afterState.txRow.fx_snapshot_id).not.toBe(
        preMatchMeta.beforeFxSnapshotId,
      );
      expect(afterState.txRow.base_amount_minor).toBe("-43500");
      expect(BigInt(afterState.txRow.revision)).toBeGreaterThan(
        preMatchMeta.beforeTxRevision,
      );
      // Splits categories, amounts, and notes preserved; base amounts reallocated to -43500
      expect(afterState.splitsRows).toEqual([
        {
          category_id: catA,
          amount_minor: "-8000",
          base_amount_minor: "-34800",
          note: "Gadget",
        },
        {
          category_id: catB,
          amount_minor: "-2000",
          base_amount_minor: "-8700",
          note: "Delivery",
        },
      ]);
      expect(afterState.tagsRows.map((t) => t.tag_id)).toEqual([
        preMatchMeta.tagId,
      ]);
      expect(afterState.docsRows.map((d) => d.document_id)).toEqual([
        preMatchMeta.docId,
      ]);
      // M2 shared_settlements & published_source_revision UNTOUCHED!
      expect(afterState.sslRow.published_source_revision).toBe(
        preMatchMeta.publishedSourceRevision,
      );
      expect(afterState.ssRow.revision).toBe(
        preMatchMeta.sharedSettlementRevision,
      );
      expect(afterState.ssRow.ciphertext_hex).toBe(
        preMatchMeta.sharedSettlementCiphertext,
      );
      expect(afterState.bookingRow).toEqual({
        reconciliation_state: "matched",
        settled_on: "2026-12-17",
      });
      // bank_match recorded in import_effects!
      expect(afterState.effectRows).toEqual([
        { kind: "bank_match", transaction_id: eurTxId },
      ]);

      // Rollback protection: full rollback blocked on bank_match; safe rollback voids ONLY Spotify, NEVER MediaMarkt!
      const rbPlan = await withScope(
        user.ctx,
        (tx) => planRollback(tx, csvCommit.batchId),
        { pool: appPool },
      );
      expect(rbPlan.blocked.some((b) => b.id === eurTxId)).toBe(true);
      expect(rbPlan.safe).toContain(csvCommit.postedIds[0]!);

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            reverseBatch(tx, user.ctx, csvCommit.batchId, rbPlan.digest, "full"),
          { pool: appPool },
        ),
      ).rejects.toMatchObject({ code: "ROLLBACK_BLOCKED" });

      await withScope(
        user.ctx,
        (tx) =>
          reverseBatch(tx, user.ctx, csvCommit.batchId, rbPlan.digest, "safe"),
        { pool: appPool },
      );

      // MediaMarkt accepted inbox tx is STILL posted & matched!
      const eurAfterSafeRb = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ status: string }>(
            "SELECT status FROM public.transactions WHERE id = $1::uuid",
            [eurTxId],
          );
          return r.rows[0]!.status;
        },
        { pool: appPool },
      );
      expect(eurAfterSafeRb).toBe("posted");

      // 2. Reversal NEVER deletes accepted booking + PSD2 checkpoint blocked until review_required persisted + Cross-scope review_required!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T14:00:00.000Z",
        merchant: "Hotel Bristol",
        accountAlias: "pln-main",
        source: "android_notification",
        externalEventId: "evt-pln-hotel-1",
      });
      const plnEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;
      const plnAccepted = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            plnEvt.id,
            plnAccId,
            BigInt(plnEvt.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      const plnTxId = plnAccepted.transactionId!;

      const { connectionId: plnConnId, linkId: plnLinkId } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: plnAccId,
          remoteAccountUid: "remote-pln-guard",
        });

      const hotelReversalProvider = createStaticProvider({
        __start__: {
          rows: [
            {
              sourceId: "psd2-hotel-rev-1",
              booked: "2026-12-16",
              occurred: "2026-12-15",
              amount: { minor: 4299n, currency: "PLN" },
              payee: "HOTEL BRISTOL",
              title: "Reversal / Cofnieta autoryzacja",
            },
          ],
          next: "cursor-page-2",
          balance: { minor: 45701n, currency: "PLN" },
        },
        "cursor-page-2": {
          rows: [],
          next: null,
          balance: { minor: 45701n, currency: "PLN" },
        },
      });

      // Simulated persistence failure BEFORE review_required confirmation is written -> checkpoint MUST NOT advance!
      await expect(
        syncDetailed(
          user.ctx,
          { id: plnConnId, provider: "enable_banking" },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: hotelReversalProvider,
            now: () => new Date("2026-12-18T12:00:00.000Z"),
            onBeforePersistReview: () => {
              throw new Error("SIMULATED_REVIEW_WRITE_FAILURE");
            },
          },
        ),
      ).rejects.toThrow("SIMULATED_REVIEW_WRITE_FAILURE");

      const checkpointAfterFailure = await withScope(
        user.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              watermark_date: string | null;
            }>(
              "SELECT sync_cursor, watermark_date::text AS watermark_date FROM public.bank_account_links WHERE id = $1::uuid",
              [plnLinkId],
            )
          ).rows[0]!;
          const revCount = Number(
            (
              await tx.client.query<{ c: string }>(
                "SELECT COUNT(*)::text AS c FROM public.booking_confirmations WHERE account_id = $1::uuid AND state = 'review_required'",
                [plnAccId],
              )
            ).rows[0]!.c,
          );
          return { link, revCount };
        },
        { pool: appPool },
      );
      expect(checkpointAfterFailure.link.sync_cursor).toBeNull();
      expect(checkpointAfterFailure.link.watermark_date).toBeNull();
      expect(checkpointAfterFailure.revCount).toBe(0);

      // Re-run without injected failure -> review_required durably stored with page_ref & row_ref, THEN checkpoint advances!
      await syncDetailed(
        user.ctx,
        { id: plnConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: hotelReversalProvider,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
        },
      );

      // Overlap retry returns the exact same page -> idempotently zero duplicate review rows and zero extra posts!
      await syncDetailed(
        user.ctx,
        { id: plnConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: hotelReversalProvider,
          now: () => new Date("2026-12-18T18:00:00.000Z"),
        },
      );

      const plnGuardCheck = await withScope(
        user.ctx,
        async (tx) => {
          const txRow = (
            await tx.client.query<{ status: string }>(
              "SELECT status FROM public.transactions WHERE id = $1::uuid",
              [plnTxId],
            )
          ).rows[0]!;
          const reviews = (
            await tx.client.query<{
              id: string;
              state: string;
              transaction_id: string | null;
              row_ref: string | null;
              page_ref: string | null;
              bank_row_version: number | null;
            }>(
              `SELECT id, state, transaction_id, row_ref, page_ref, bank_row_version
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid AND state = 'review_required'`,
              [plnAccId],
            )
          ).rows;
          const link = (
            await tx.client.query<{ watermark_date: string | null }>(
              "SELECT watermark_date::text AS watermark_date FROM public.bank_account_links WHERE id = $1::uuid",
              [plnLinkId],
            )
          ).rows[0]!;
          return { txRow, reviews, link };
        },
        { pool: appPool },
      );
      // Reversal NEVER deleted or voided the accepted booking!
      expect(plnGuardCheck.txRow.status).toBe("posted");
      expect(plnGuardCheck.reviews).toHaveLength(1);
      expect(plnGuardCheck.reviews[0]!.transaction_id).toBeNull();
      expect(plnGuardCheck.reviews[0]!.row_ref).toBe("psd2-hotel-rev-1");
      expect(plnGuardCheck.reviews[0]!.page_ref).toBeTruthy();
      expect(plnGuardCheck.reviews[0]!.bank_row_version).toBe(1);
      expect(plnGuardCheck.link.watermark_date).toBe("2026-12-16");

      // Cross-scope conflict: importing matching row on SHARED account -> review_required (no auto-mutation across scopes!)
      const sharedRec = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(
            tx,
            sharedPlnAccId,
            [
              {
                sourceId: "shared-cross-1",
                booked: "2026-12-16",
                occurred: "2026-12-15",
                amount: { minor: -4299n, currency: "PLN" },
                payee: "HOTEL BRISTOL",
                title: "Cross scope test",
              },
            ],
            { source: "import:csv", onConflict: "hold" },
          ),
        { pool: appPool },
      );
      expect(sharedRec.postedIds).toHaveLength(0);
      expect(sharedRec.conflicts).toHaveLength(1);
      expect(sharedRec.conflicts[0]!.reason).toBe("INBOX_REVIEW_REQUIRED");

      // OpenAPI & EN/PL parity check
      expect(() => assertM3v2Namespaces()).not.toThrow();
      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const generated = buildOpenApiDocument();
      expect(generated.paths["/api/v1/inbox/{id}/match"]?.post).toBeDefined();
      expect(
        generated.paths["/api/v1/inbox/reviews/{id}/resolve"]?.post,
      ).toBeDefined();
      const committedRaw = await fs.readFile(
        path.join(repoRoot, "packages/contracts/openapi.json"),
        "utf8",
      );
      expect(committedRaw).toBe(serializeOpenApiDocument(generated));
    } finally {
      await app.close();
    }
  }, 60_000);

  it("handles sourceId=null review replays (dismissed & linked), rejects mismatched link_booking (422), applies matchInbox rules in bank-first accept, and refreshes budgets on PSD2 bank_match month shift", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });

    try {
      const user = await signUpUser(app, "review-fixes");
      await enableModules(app, user, ["inbox", "budgets", "data_health"]);

      const openingMinor = 100000n;
      const accId = await createAccount(app, user, {
        name: "Fixes PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: openingMinor.toString(10),
      });
      await putAlias(app, user, "fix-card", accId);
      const inboxToken = await createInboxToken(
        app,
        user,
        "android_notification",
      );

      // 1. Accept booking (-4299n Biedronka) and trigger sourceId=null CSV reversal review
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "fix-card",
        source: "android_notification",
        externalEventId: "evt-fix-dismiss-1",
      });
      const evt1 = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;
      const acc1 = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            evt1.id,
            accId,
            BigInt(evt1.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      const tx1Id = acc1.transactionId!;

      // Upload sourceId=null CSV containing reversal (+4299n) + tip change (-5000n)
      const revCsvRows: Array<readonly [string, string, string, string, string, string, string]> = [
        [
          "2026-12-16",
          "2026-12-15",
          "BIEDRONKA 4123",
          "Anulowanie autoryzacji",
          "42.99",
          "PLN",
          "",
        ],
        [
          "2026-12-16",
          "2026-12-15",
          "BIEDRONKA 4123",
          "Korekta napiwku",
          "-50.00",
          "PLN",
          "",
        ],
      ];
      await previewAndCommitCsv(app, user, accId, revCsvRows);

      const listReviewsRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=review_required",
        headers: { cookie: user.jar.header() },
      });
      expect(listReviewsRes.statusCode).toBe(200);
      const pendingReviews = (
        listReviewsRes.json() as {
          pendingReviews: Array<{
            confirmationId: string;
            amountMinor: string;
            sourceRef: string;
            candidateBookings: Array<{ bookingId: string; transactionId: string }>;
          }>;
        }
      ).pendingReviews;
      expect(pendingReviews).toHaveLength(2);
      const revConfirm = pendingReviews.find((r) => r.amountMinor === "4299")!;
      const tipConfirm = pendingReviews.find((r) => r.amountMinor === "-5000")!;
      const booking1Id = revConfirm.candidateBookings[0]!.bookingId;

      // Critical #3: link_booking MUST reject reversal (+4299n vs -4299n) and tip mismatch (-5000n vs -4299n) with 422!
      const badRevLink = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${revConfirm.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { action: "link_booking", bookingId: booking1Id },
      });
      expect(badRevLink.statusCode).toBe(422);
      expect(badRevLink.json().code).toBe("LINK_TRANSACTION_MISMATCH");

      const badTipLink = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${tipConfirm.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { action: "link_booking", bookingId: booking1Id },
      });
      expect(badTipLink.statusCode).toBe(422);
      expect(badTipLink.json().code).toBe("LINK_TRANSACTION_MISMATCH");

      // Dismiss both reviews cleanly against booking1Id
      for (const r of [revConfirm, tipConfirm]) {
        const dismissRes = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/reviews/${r.confirmationId}/resolve`,
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { action: "dismiss", bookingId: booking1Id },
        });
        expect(dismissRes.statusCode).toBe(200);
        expect(dismissRes.json().state).toBe("dismissed");
      }

      // Critical #1 & #2 & Important #3: Re-uploading the EXACT same sourceId=null CSV
      // MUST show decision='skip' & reason='PRIOR_REVIEW_DISMISSED' in preview AND commit,
      // MUST NOT post the dismissed rows, and MUST NOT insert bogus 'confirmed' rows!
      const replayPreviewRes = await app.inject({
        method: "POST",
        url: "/api/v1/imports/preview",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          accountId: accId,
          format: "csv",
          fileBase64: makeCsvBase64(revCsvRows),
          mapping: CUSTOM_CSV_MAPPING,
        },
      });
      expect(replayPreviewRes.statusCode).toBe(200);
      const replayPreview = replayPreviewRes.json() as {
        batch: { id: string; revision: string; inputHash: string };
        rows: Array<{ decision: string; errorCode: string | null }>;
      };
      expect(replayPreview.rows.every((r) => r.decision === "skip")).toBe(true);

      const replayCommitRes = await app.inject({
        method: "POST",
        url: `/api/v1/imports/${replayPreview.batch.id}/commit`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: replayPreview.batch.revision,
          inputHash: replayPreview.batch.inputHash,
        },
      });
      expect(replayCommitRes.statusCode).toBe(200);
      const replayCommit = replayCommitRes.json() as {
        postedIds: string[];
        decisions: Array<{ decision: string; reason: string | null; transactionId: string | null }>;
      };
      expect(replayCommit.postedIds).toHaveLength(0);
      expect(
        replayCommit.decisions.every(
          (d) =>
            d.decision === "skip" &&
            d.reason === "PRIOR_REVIEW_DISMISSED" &&
            d.transactionId === null,
        ),
      ).toBe(true);

      // Zero bogus 'confirmed' rows inserted on booking1's tx, and zero Data Health conflicts!
      const confirmedAfterDismiss = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c
             FROM public.booking_confirmations
             WHERE transaction_id = $1::uuid AND state = 'confirmed'`,
            [tx1Id],
          );
          return Number(r.rows[0]!.c);
        },
        { pool: appPool },
      );
      expect(confirmedAfterDismiss).toBe(0);
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        1,
        -4299n,
      ]);

      const healthAfterDismiss = await withScope(
        user.ctx,
        (tx) =>
          getDataHealth(tx, "all", { from: "2026-12-01", to: "2027-01-01" }),
        { pool: appPool },
      );
      expect(
        healthAfterDismiss.value.filter(
          (i) => i.code === "IMPORT_CONFIRMATION_CONFLICT",
        ),
      ).toHaveLength(0);

      // 1b. Critical #1 (second path): sourceId=null review resolved via link_booking
      // MUST also be recognized as duplicate on CSV replay (not re-emitted or re-posted)!
      const fourDayCsvRows: Array<
        readonly [string, string, string, string, string, string, string]
      > = [
        [
          "2026-12-19",
          "2026-12-15",
          "BIEDRONKA 4123",
          "PLATNOSC KARTA",
          "-42.99",
          "PLN",
          "",
        ],
      ];
      await previewAndCommitCsv(app, user, accId, fourDayCsvRows);
      const fourDayReviews = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=review_required",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          pendingReviews: Array<{
            confirmationId: string;
            amountMinor: string;
          }>;
        }
      ).pendingReviews;
      expect(fourDayReviews).toHaveLength(1);
      expect(fourDayReviews[0]!.amountMinor).toBe("-4299");

      const link4dRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${fourDayReviews[0]!.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { action: "link_booking", bookingId: booking1Id },
      });
      expect(link4dRes.statusCode).toBe(200);
      expect(link4dRes.json().state).toBe("confirmed");

      // Re-uploading the exact same sourceId=null CSV MUST recognize it as duplicate!
      const linkedReplayCommit = await previewAndCommitCsv(
        app,
        user,
        accId,
        fourDayCsvRows,
      );
      expect(linkedReplayCommit.postedIds).toHaveLength(0);
      expect(linkedReplayCommit.decisions).toHaveLength(1);
      expect(linkedReplayCommit.decisions[0]!.decision).toBe("duplicate");
      expect(linkedReplayCommit.decisions[0]!.transactionId).toBe(tx1Id);
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        1,
        -4299n,
      ]);

      // 2. Important #1: Bank-first accept uses matchInbox rules & merchantsMatchForInboxCore!
      const accBankFirstId = await createAccount(app, user, {
        name: "BankFirst PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "bf-card", accBankFirstId);

      // 2a. Multi-word merchant ("Biedronka Warszawa" vs "BIEDRONKA 4123") within ±3d -> auto-links!
      const bfNormalCommit = await previewAndCommitCsv(app, user, accBankFirstId, [
        [
          "2026-12-16",
          "2026-12-15",
          "BIEDRONKA 4123",
          "PLATNOSC KARTA",
          "-33.00",
          "PLN",
          "bf-biedr-1",
        ],
        [
          "2026-12-16",
          "2026-12-15",
          "Orlen Stacja 12",
          "Paliwo",
          "-250.00",
          "PLN",
          "bf-orlen-1",
        ],
        [
          "2026-12-19",
          "2026-12-15",
          "LIDL 99",
          "ZAKUPY",
          "-55.00",
          "PLN",
          "bf-lidl-4d",
        ],
      ]);
      expect(bfNormalCommit.postedIds).toHaveLength(3);

      // Multi-word normal merchant -> matched!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-3300",
        currency: "PLN",
        occurredAt: "2026-12-15T12:00:00.000Z",
        merchant: "Biedronka Warszawa",
        accountAlias: "bf-card",
        source: "android_notification",
        externalEventId: "evt-bf-multiword",
      });
      // Gas station -> review_required (NOT auto-linked)!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-25000",
        currency: "PLN",
        occurredAt: "2026-12-15T12:05:00.000Z",
        merchant: "Orlen",
        accountAlias: "bf-card",
        source: "android_notification",
        externalEventId: "evt-bf-orlen",
      });
      // 4 days apart -> proposed in existingMatches & review_required (NOT auto-linked)!
      await sendWebhook(app, inboxToken, {
        amountMinor: "-5500",
        currency: "PLN",
        occurredAt: "2026-12-15T12:10:00.000Z",
        merchant: "Lidl",
        accountAlias: "bf-card",
        source: "android_notification",
        externalEventId: "evt-bf-lidl-4d",
      });

      const bfList = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{
            id: string;
            externalEventId: string;
            revision: string;
            existingMatches: Array<{ transactionId: string }>;
          }>;
        }
      ).events;
      const evMulti = bfList.find((e) => e.externalEventId === "evt-bf-multiword")!;
      const evOrlen = bfList.find((e) => e.externalEventId === "evt-bf-orlen")!;
      const evLidl4d = bfList.find((e) => e.externalEventId === "evt-bf-lidl-4d")!;
      expect(evMulti.existingMatches).toHaveLength(1);
      expect(evOrlen.existingMatches).toHaveLength(1);
      expect(evLidl4d.existingMatches).toHaveLength(1);

      const resMulti = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            evMulti.id,
            accBankFirstId,
            BigInt(evMulti.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(resMulti.state).toBe("matched");

      const resOrlen = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            evOrlen.id,
            accBankFirstId,
            BigInt(evOrlen.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(resOrlen.state).toBe("review_required");
      expect(resOrlen.transactionId).toBeNull();

      const resLidl4d = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            evLidl4d.id,
            accBankFirstId,
            BigInt(evLidl4d.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      expect(resLidl4d.state).toBe("review_required");
      expect(resLidl4d.transactionId).toBeNull();

      // 3. Important #4: PSD2 bank_match shifting booked_on across months refreshes budget alerts!
      const catBudgetRes = await app.inject({
        method: "POST",
        url: "/api/v1/categories",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { name: "Groceries Budget", kind: "expense", visibility: "private" },
      });
      expect(catBudgetRes.statusCode).toBe(201);
      const catBudget = (catBudgetRes.json() as { category: { id: string } }).category.id;

      const budgetAccId = await createAccount(app, user, {
        name: "Budget Sync PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "budget-card", budgetAccId);
      const { connectionId: budgetConnId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: budgetAccId,
        remoteAccountUid: "remote-budget-shift",
      });

      const budgetRes = await app.inject({
        method: "POST",
        url: "/api/v1/budgets",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          name: "Groceries Monthly",
          visibility: "private",
          periodKind: "monthly",
          limitMinor: "3000",
          startsOn: "2026-11-01",
          categoryIds: [catBudget],
        },
      });
      expect(budgetRes.statusCode).toBe(201);
      const budgetId = (budgetRes.json() as { budget: { id: string } }).budget.id;

      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-11-30T19:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "budget-card",
        source: "android_notification",
        externalEventId: "evt-budget-month-shift",
      });
      const budgetEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string; externalEventId: string }> }
      ).events.find((e) => e.externalEventId === "evt-budget-month-shift")!;
      await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            budgetEvt.id,
            budgetAccId,
            BigInt(budgetEvt.revision),
            IDENTITY_PLN_FX,
            { categoryId: catBudget },
          ),
        { pool: appPool },
      );

      // Evaluate November budget -> persists 80% & 100% alerts for 2026-11 (spent 4299 > limit 3000)
      const evalNovRes = await app.inject({
        method: "POST",
        url: "/api/v1/budgets/evaluate",
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { date: "2026-11-30", view: "mine" },
      });
      expect(evalNovRes.statusCode).toBe(200);

      const novAlertsBefore = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ threshold: number; spent_minor: string }>(
            `SELECT threshold, spent_minor::text AS spent_minor
             FROM public.budget_alerts
             WHERE budget_id = $1::uuid AND period_key = '2026-11'
             ORDER BY threshold ASC`,
            [budgetId],
          );
          return r.rows;
        },
        { pool: appPool },
      );
      expect(novAlertsBefore.some((a) => a.threshold === 100)).toBe(true);

      // PSD2 settles on 2026-12-02 (+2d -> moves booked_on from Nov into Dec)
      const monthShiftProvider = createStaticProvider({
        __start__: {
          rows: [
            {
              sourceId: "psd2-month-shift-1",
              booked: "2026-12-02",
              occurred: "2026-11-30",
              amount: { minor: -4299n, currency: "PLN" },
              payee: "BIEDRONKA 4123",
              title: "PLATNOSC KARTA",
            },
          ],
          next: null,
          balance: { minor: 95701n, currency: "PLN" },
        },
      });
      await syncDetailed(
        user.ctx,
        { id: budgetConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: monthShiftProvider,
          now: () => new Date("2026-12-05T12:00:00.000Z"),
        },
      );

      // Refreshing scope budgets on bank_match MUST clear the stale 2026-11 alerts!
      const novAlertsAfter = await withScope(
        user.ctx,
        async (tx) => {
          const r = await tx.client.query<{ threshold: number }>(
            `SELECT threshold
             FROM public.budget_alerts
             WHERE budget_id = $1::uuid AND period_key = '2026-11'`,
            [budgetId],
          );
          return r.rows;
        },
        { pool: appPool },
      );
      expect(novAlertsAfter).toHaveLength(0);

      // 4. Critical #1 (PSD2 sourceId=null retry after dismiss):
      // Re-syncing an overlapping PSD2 page containing a sourceId=null reversal after dismissal
      // MUST skip cleanly (no re-posting, no new unresolved review_required row, and checkpoint advances cleanly).
      const psd2NullAccId = await createAccount(app, user, {
        name: "PSD2 Null SourceId PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "psd2-null-card", psd2NullAccId);
      const { connectionId: psd2NullConnId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: psd2NullAccId,
        remoteAccountUid: "remote-psd2-null-retry",
      });
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "psd2-null-card",
        source: "android_notification",
        externalEventId: "evt-psd2-null-1",
      });
      const psd2NullEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string; externalEventId: string }> }
      ).events.find((e) => e.externalEventId === "evt-psd2-null-1")!;
      await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            psd2NullEvt.id,
            psd2NullAccId,
            BigInt(psd2NullEvt.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );

      const nullReversalProvider = createStaticProvider({
        __start__: {
          rows: [
            {
              sourceId: null,
              booked: "2026-12-16",
              occurred: "2026-12-15",
              amount: { minor: 4299n, currency: "PLN" },
              payee: "BIEDRONKA 4123",
              title: "Anulowanie autoryzacji",
            },
          ],
          next: null,
          balance: { minor: 95701n, currency: "PLN" },
        },
      });
      await syncDetailed(
        user.ctx,
        { id: psd2NullConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: nullReversalProvider,
          now: () => new Date("2026-12-17T12:00:00.000Z"),
        },
      );

      // Verify review_required row has non-null page_ref and is unresolved
      const psd2NullReviews = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=review_required",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          pendingReviews: Array<{
            confirmationId: string;
            accountId: string;
            amountMinor: string;
            pageRef: string | null;
            candidateBookings: Array<{ bookingId: string }>;
          }>;
        }
      ).pendingReviews.filter((r) => r.accountId === psd2NullAccId);
      expect(psd2NullReviews).toHaveLength(1);
      expect(psd2NullReviews[0]!.pageRef).not.toBeNull();

      // Dismiss the PSD2 sourceId=null reversal review
      const dismissPsd2Null = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${psd2NullReviews[0]!.confirmationId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          action: "dismiss",
          bookingId: psd2NullReviews[0]!.candidateBookings[0]!.bookingId,
        },
      });
      expect(dismissPsd2Null.statusCode).toBe(200);

      // Re-run overlapping PSD2 sync with the same sourceId=null reversal row
      await syncDetailed(
        user.ctx,
        { id: psd2NullConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: nullReversalProvider,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
        },
      );
      expect(await countPostedAndDelta(user.ctx, psd2NullAccId, 100000n)).toEqual([
        1,
        -4299n,
      ]);
      const psd2NullReviewsAfter = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=review_required",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          pendingReviews: Array<{ accountId: string }>;
        }
      ).pendingReviews.filter((r) => r.accountId === psd2NullAccId);
      expect(psd2NullReviewsAfter).toHaveLength(0);

      // 5. Audit regression #4: Null-sourceId bank replay MUST match existing confirmed tx
      // in Pass 1 (via raw 64-hex fingerprint source_ref) and NEVER steal a newer awaiting_bank booking,
      // while a 2nd occurrence in the same batch still matches the newer booking cleanly.
      const replayAccId = await createAccount(app, user, {
        name: "Null Source Replay Guard PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "null-replay-card", replayAccId);

      // Accept 1st booking (bk1) and confirm it via null-sourceId CSV (writes booking_confirmations source_ref = raw fp, row_ref = null)
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T09:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "null-replay-card",
        source: "android_notification",
        externalEventId: "evt-null-replay-1",
      });
      const replayEvt1 = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{ id: string; revision: string; externalEventId: string }>;
        }
      ).events.find((e) => e.externalEventId === "evt-null-replay-1")!;
      const accReplay1 = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            replayEvt1.id,
            replayAccId,
            BigInt(replayEvt1.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );
      const confirmedTx1Id = accReplay1.transactionId!;

      const nullSourceCsvRow: readonly [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ] = [
        "2026-12-15",
        "2026-12-15",
        "BIEDRONKA 4123",
        "PLATNOSC KARTA",
        "-42.99",
        "PLN",
        "",
      ];
      const firstNullCsv = await previewAndCommitCsv(app, user, replayAccId, [
        nullSourceCsvRow,
      ]);
      expect(firstNullCsv.decisions[0]).toMatchObject({
        decision: "duplicate",
        transactionId: confirmedTx1Id,
        reason: "INBOX_BANK_MATCH",
      });

      const expectedRawFp = await computeTransactionFingerprint({
        accountId: replayAccId,
        currency: "PLN",
        amountMinor: -4299n,
        payee: "BIEDRONKA 4123",
        title: "PLATNOSC KARTA",
      });
      const bcCheck = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{ source_ref: string; row_ref: string | null }>(
              `SELECT source_ref, row_ref
               FROM public.booking_confirmations
               WHERE transaction_id = $1::uuid AND state = 'confirmed'`,
              [confirmedTx1Id],
            )
          ).rows,
        { pool: appPool },
      );
      expect(bcCheck).toContainEqual({ source_ref: expectedRawFp, row_ref: null });

      // Now create a NEWER awaiting_bank booking (bk2) with the exact same merchant, amount, and date
      await sendWebhook(app, inboxToken, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T15:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "null-replay-card",
        source: "android_notification",
        externalEventId: "evt-null-replay-2",
      });
      const replayEvt2 = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{ id: string; revision: string; externalEventId: string }>;
        }
      ).events.find((e) => e.externalEventId === "evt-null-replay-2")!;
      const accReplay2 = await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            replayEvt2.id,
            replayAccId,
            BigInt(replayEvt2.revision),
            IDENTITY_PLN_FX,
            { forcePostNew: true },
          ),
        { pool: appPool },
      );
      const bk2TxId = accReplay2.transactionId!;

      // Replay the SINGLE already-confirmed null-sourceId bank row -> MUST match confirmedTx1Id, NEVER bk2!
      const singleReplayCsv = await previewAndCommitCsv(app, user, replayAccId, [
        nullSourceCsvRow,
      ]);
      expect(singleReplayCsv.postedIds).toHaveLength(0);
      expect(singleReplayCsv.decisions[0]).toMatchObject({
        decision: "duplicate",
        transactionId: confirmedTx1Id,
        reason: "FINGERPRINT_MATCH",
      });

      const bk2StateAfterSingleReplay = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{ reconciliation_state: string }>(
              "SELECT reconciliation_state FROM public.inbox_bookings WHERE transaction_id = $1::uuid",
              [bk2TxId],
            )
          ).rows[0]!.reconciliation_state,
        { pool: appPool },
      );
      expect(bk2StateAfterSingleReplay).toBe("awaiting_bank");

      // Now send a batch with TWO identical null-sourceId rows -> row 0 matches confirmedTx1Id, row 1 matches bk2!
      const doubleBatchCsv = await previewAndCommitCsv(app, user, replayAccId, [
        nullSourceCsvRow,
        nullSourceCsvRow,
      ]);
      expect(doubleBatchCsv.postedIds).toHaveLength(0);
      expect(doubleBatchCsv.decisions[0]).toMatchObject({
        decision: "duplicate",
        transactionId: confirmedTx1Id,
        reason: "FINGERPRINT_MATCH",
      });
      expect(doubleBatchCsv.decisions[1]).toMatchObject({
        decision: "duplicate",
        transactionId: bk2TxId,
        reason: "INBOX_BANK_MATCH",
      });
      const bk2StateAfterDoubleBatch = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{ reconciliation_state: string }>(
              "SELECT reconciliation_state FROM public.inbox_bookings WHERE transaction_id = $1::uuid",
              [bk2TxId],
            )
          ).rows[0]!.reconciliation_state,
        { pool: appPool },
      );
      expect(bk2StateAfterDoubleBatch).toBe("matched");
      expect(await countPostedAndDelta(user.ctx, replayAccId, 100000n)).toEqual([
        2,
        -8598n,
      ]);

      // 6. Audit regression #5: Two-page PSD2 sync with identical sourceId=null ambiguous rows
      // MUST isolate per-page row_ref & verify bc.page_ref = $pageRef so page 1 never drops page 2
      // or satisfies page 2's durability checkpoint check!
      const twoPageAccId = await createAccount(app, user, {
        name: "PSD2 Two Page Anon Review PLN",
        visibility: "private",
        currency: "PLN",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "twopage-card", twoPageAccId);
      const { connectionId: twoPageConnId, linkId: twoPageLinkId } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: twoPageAccId,
          remoteAccountUid: "remote-two-page-anon",
        });

      await sendWebhook(app, inboxToken, {
        amountMinor: "-45000",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Hotel Bristol",
        accountAlias: "twopage-card",
        source: "android_notification",
        externalEventId: "evt-twopage-hotel-1",
      });
      const twoPageEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{ id: string; revision: string; externalEventId: string }>;
        }
      ).events.find((e) => e.externalEventId === "evt-twopage-hotel-1")!;
      await withScope(
        user.ctx,
        (tx) =>
          acceptInbox(
            tx,
            user.ctx,
            twoPageEvt.id,
            twoPageAccId,
            BigInt(twoPageEvt.revision),
            IDENTITY_PLN_FX,
          ),
        { pool: appPool },
      );

      const anonHotelRow: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-15",
        amount: { minor: -45000n, currency: "PLN" },
        payee: "HOTEL BRISTOL",
        title: "Pobyt",
      };
      const twoPageAnonProvider = createStaticProvider({
        __start__: {
          rows: [anonHotelRow],
          next: "cursor-anon-p2",
          balance: { minor: 10000n, currency: "PLN" },
        },
        "cursor-anon-p2": {
          rows: [anonHotelRow],
          next: null,
          balance: { minor: 10000n, currency: "PLN" },
        },
      });

      // First run: fail review persistence specifically on page 2 -> page 1 persists, page 2 checkpoint MUST stay blocked!
      let reviewPersistCalls = 0;
      await expect(
        syncDetailed(
          user.ctx,
          { id: twoPageConnId, provider: "enable_banking" },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: twoPageAnonProvider,
            now: () => new Date("2026-12-17T12:00:00.000Z"),
            onBeforePersistReview: () => {
              reviewPersistCalls += 1;
              if (reviewPersistCalls === 2) {
                throw new Error("SIMULATED_PAGE2_REVIEW_FAILURE");
              }
            },
          },
        ),
      ).rejects.toThrow("SIMULATED_PAGE2_REVIEW_FAILURE");

      const midCheck = await withScope(
        user.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              watermark_date: string | null;
            }>(
              "SELECT sync_cursor, watermark_date::text AS watermark_date FROM public.bank_account_links WHERE id = $1::uuid",
              [twoPageLinkId],
            )
          ).rows[0]!;
          const reviews = (
            await tx.client.query<{ row_ref: string; page_ref: string | null }>(
              `SELECT row_ref, page_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid AND state = 'review_required'
               ORDER BY confirmed_at ASC, id ASC`,
              [twoPageAccId],
            )
          ).rows;
          return { link, reviews };
        },
        { pool: appPool },
      );
      expect(midCheck.link.sync_cursor).toBe("cursor-anon-p2");
      expect(midCheck.link.watermark_date).toBeNull();
      expect(midCheck.reviews).toHaveLength(1);
      const midPage1Ref = midCheck.reviews[0]!.page_ref;
      expect(midPage1Ref).toMatch(
        /^pass:[0-9a-f-]{36}:page:1$/,
      );
      const resumedPassPrefix = midPage1Ref!.slice(0, 42);

      // Resume without failure -> page 2 persists a SECOND distinct review row with the SAME passId + hashed cursor!
      await syncDetailed(
        user.ctx,
        { id: twoPageConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPageAnonProvider,
          now: () => new Date("2026-12-17T12:05:00.000Z"),
        },
      );

      // Re-syncing the exact same 2 pages again MUST remain strictly idempotent (still 2 review rows)!
      await syncDetailed(
        user.ctx,
        { id: twoPageConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPageAnonProvider,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
        },
      );

      const finalTwoPageCheck = await withScope(
        user.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              active_sync_pass_id: string | null;
              watermark_date: string | null;
            }>(
              "SELECT sync_cursor, active_sync_pass_id, watermark_date::text AS watermark_date FROM public.bank_account_links WHERE id = $1::uuid",
              [twoPageLinkId],
            )
          ).rows[0]!;
          const reviews = (
            await tx.client.query<{ row_ref: string; page_ref: string | null }>(
              `SELECT row_ref, page_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid AND state = 'review_required'
               ORDER BY page_ref ASC`,
              [twoPageAccId],
            )
          ).rows;
          return { link, reviews };
        },
        { pool: appPool },
      );
      const expectedPage2Ref = `${resumedPassPrefix}cursor:${crypto.createHash("sha256").update("cursor-anon-p2", "utf8").digest("hex")}`;
      expect(finalTwoPageCheck.link.sync_cursor).toBeNull();
      expect(finalTwoPageCheck.link.active_sync_pass_id).toBeNull();
      expect(finalTwoPageCheck.link.watermark_date).toBe("2026-12-16");
      expect(finalTwoPageCheck.reviews).toHaveLength(2);
      expect(finalTwoPageCheck.reviews.map((r) => r.page_ref)).toEqual([
        expectedPage2Ref,
        midPage1Ref,
      ]);
      expect(finalTwoPageCheck.reviews[0]!.row_ref).not.toBe(
        finalTwoPageCheck.reviews[1]!.row_ref,
      );
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C2 & I2: multi-page anonymous PSD2 purchases preserve multiplicity across pages and long cursors >512 chars never collide", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c2-i2-multi-page");
      await enableModules(app, user, ["inbox"]);
      const token = await createInboxToken(app, user, "tasker");

      // Part 1 (C2): 1 awaiting_bank inbox booking + 2 identical anonymous PSD2 purchases across page 1 & page 2.
      // Page 1 auto-matches the booking; page 2 MUST NOT collide with page 1's transaction and vanish!
      const accMulti = await createAccount(app, user, {
        name: "C2 Multi Page Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "c2-main", accMulti);
      await sendWebhook(app, token, {
        amountMinor: "-1450",
        currency: "PLN",
        occurredAt: "2026-12-15T09:00:00.000Z",
        merchant: "Zabka",
        accountAlias: "c2-main",
        source: "tasker",
        externalEventId: "evt-c2-zabka-1",
      });

      const listRes = await app.inject({
        method: "GET",
        url: "/api/v1/inbox?state=pending",
        headers: { cookie: user.jar.header() },
      });
      expect(listRes.statusCode).toBe(200);
      const evt = (
        listRes.json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;

      const acceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          accountId: accMulti,
          revision: evt.revision,
        },
      });
      expect(acceptRes.statusCode).toBe(200);
      const bookingTxId = (acceptRes.json() as { transactionId: string })
        .transactionId;

      const { connectionId: c2ConnId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accMulti,
        remoteAccountUid: "remote-c2-multipage",
      });

      const identicalAnonRow: BankRow = {
        sourceId: null,
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -1450n, currency: "PLN" },
        payee: "ZABKA Z4123 WARSZAWA",
        title: "PLATNOSC KARTA",
      };

      const twoPageC2Provider = createStaticProvider({
        __start__: {
          rows: [identicalAnonRow],
          next: "c2-page-2",
          balance: null,
        },
        "c2-page-2": {
          rows: [identicalAnonRow],
          next: null,
          balance: null,
        },
      });

      // Sync #1: page 1 matches bookingTxId, page 2 MUST post a 2nd independent transaction!
      await syncDetailed(
        user.ctx,
        { id: c2ConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPageC2Provider,
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );

      // Sync #2 (re-sync same 2 pages): MUST be 100% idempotent (still exactly 2 transactions)!
      await syncDetailed(
        user.ctx,
        { id: c2ConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: twoPageC2Provider,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );

      const c2State = await withScope(
        user.ctx,
        async (tx) => {
          const txRows = (
            await tx.client.query<{ id: string; amount_minor: string }>(
              `SELECT id, amount_minor::text AS amount_minor
               FROM public.transactions
               WHERE account_id = $1::uuid AND status = 'posted'
               ORDER BY created_at ASC, id ASC`,
              [accMulti],
            )
          ).rows;
          const bcs = (
            await tx.client.query<{
              transaction_id: string | null;
              state: string;
              page_ref: string | null;
              row_ref: string | null;
            }>(
              `SELECT transaction_id, state, page_ref, row_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid
               ORDER BY confirmed_at ASC, id ASC`,
              [accMulti],
            )
          ).rows;
          return { txRows, bcs };
        },
        { pool: appPool },
      );

      expect(c2State.txRows).toHaveLength(2);
      expect(c2State.txRows.some((r) => r.id === bookingTxId)).toBe(true);
      expect(c2State.txRows.every((r) => r.amount_minor === "-1450")).toBe(true);
      expect(
        c2State.bcs.filter((r) => r.state === "confirmed").length,
      ).toBeGreaterThanOrEqual(2);

      // Part 2 (I2): Two 700-char PSD2 cursors sharing an identical 600-char prefix MUST hash to
      // distinct 71-char page_ref values and distinct row_ref values (zero truncation collision!).
      const accLongCursor = await createAccount(app, user, {
        name: "I2 Long Cursor Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "i2-main", accLongCursor);
      for (const extId of ["evt-i2-ambig-1", "evt-i2-ambig-2"]) {
        await sendWebhook(app, token, {
          amountMinor: "-2200",
          currency: "PLN",
          occurredAt: "2026-12-15T11:00:00.000Z",
          merchant: "Orlen",
          accountAlias: "i2-main",
          source: "tasker",
          externalEventId: extId,
        });
      }
      const i2Pending = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events;
      expect(i2Pending).toHaveLength(2);
      for (const item of i2Pending) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${item.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: accLongCursor, revision: item.revision },
        });
        expect(res.statusCode).toBe(200);
      }

      const sharedPrefix600 = "x".repeat(600);
      const longCursor1 = `${sharedPrefix600}-page-2-${"a".repeat(92)}`;
      const longCursor2 = `${sharedPrefix600}-page-3-${"b".repeat(92)}`;
      expect(longCursor1.length).toBeGreaterThan(690);
      expect(longCursor2.length).toBeGreaterThan(690);

      const { connectionId: i2ConnId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accLongCursor,
        remoteAccountUid: "remote-i2-long-cursor",
      });

      const ambigAnonRow: BankRow = {
        sourceId: null,
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -2200n, currency: "PLN" },
        payee: "ORLEN STACJA 99",
        title: "PALIWO",
      };

      const longCursorProvider = createStaticProvider({
        __start__: { rows: [], next: longCursor1, balance: null },
        [longCursor1]: {
          rows: [ambigAnonRow],
          next: longCursor2,
          balance: null,
        },
        [longCursor2]: { rows: [ambigAnonRow], next: null, balance: null },
      });

      await syncDetailed(
        user.ctx,
        { id: i2ConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: longCursorProvider,
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );

      const expectedHash1 = `cursor:${crypto.createHash("sha256").update(longCursor1, "utf8").digest("hex")}`;
      const expectedHash2 = `cursor:${crypto.createHash("sha256").update(longCursor2, "utf8").digest("hex")}`;
      expect(expectedHash1).toHaveLength(71);
      expect(expectedHash2).toHaveLength(71);
      expect(expectedHash1).not.toBe(expectedHash2);

      const i2Reviews = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{ page_ref: string | null; row_ref: string }>(
              `SELECT page_ref, row_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid AND state = 'review_required'
               ORDER BY confirmed_at ASC, id ASC`,
              [accLongCursor],
            )
          ).rows,
        { pool: appPool },
      );

      expect(i2Reviews).toHaveLength(2);
      const i2PassPrefixes = new Set(
        i2Reviews.map((r) => r.page_ref?.slice(0, 42)),
      );
      expect(i2PassPrefixes.size).toBe(1);
      const i2PassPrefix = [...i2PassPrefixes][0]!;
      expect(i2PassPrefix).toMatch(/^pass:[0-9a-f-]{36}:$/);
      expect(new Set(i2Reviews.map((r) => r.page_ref))).toEqual(
        new Set([
          `${i2PassPrefix}${expectedHash1}`,
          `${i2PassPrefix}${expectedHash2}`,
        ]),
      );
      expect(i2Reviews[0]!.row_ref).not.toBe(i2Reviews[1]!.row_ref);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C3 & I3: restore preserves anonymous reconciliation identity (even with different user vs bank payee) and unblocks restored named reviews during PSD2 sync", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const srcUser = await signUpUser(app, "c3-i3-src");
      await enableModules(app, srcUser, ["inbox"]);
      const token = await createInboxToken(app, srcUser, "tasker");

      const srcAcc = await createAccount(app, srcUser, {
        name: "C3 Restore Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, srcUser, "c3-main", srcAcc);

      // 1. Seed Inbox booking with user-edited payee ("Zakupy Biedra") different from bank payee ("BIEDRONKA 4123 WARSZAWA")
      await sendWebhook(app, token, {
        amountMinor: "-4299",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Biedronka",
        accountAlias: "c3-main",
        source: "tasker",
        externalEventId: "evt-c3-biedronka-1",
      });

      const evt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: srcUser.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;

      const acceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: srcUser.jar.header(),
          "x-csrf-token": srcUser.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          accountId: srcAcc,
          revision: evt.revision,
          merchant: "Biedronka",
        },
      });
      expect(acceptRes.statusCode).toBe(200);
      const srcMatchedTxId = (acceptRes.json() as { transactionId: string })
        .transactionId;

      // Match anonymous bank row (sourceId = "") to the Inbox booking via CSV -> bank payee & title differ from user tx!
      const csvFirst = await previewAndCommitCsv(app, srcUser, srcAcc, [
        [
          "2026-12-15",
          "2026-12-15",
          "BIEDRONKA 4123 WARSZAWA",
          "PLATNOSC KARTA 4123",
          "-42.99",
          "PLN",
          "",
        ],
      ]);
      expect(csvFirst.postedIds).toHaveLength(0);
      expect(csvFirst.decisions[0]!.decision).toBe("duplicate");
      expect(csvFirst.decisions[0]!.reason).toBe("INBOX_BANK_MATCH");
      expect(csvFirst.decisions[0]!.transactionId).toBe(srcMatchedTxId);

      // Even after user renames tx payee to something completely unrelated to the bank payee,
      // restore MUST still recompute booking_confirmations.source_ref from preserved bank_row_payload!
      await withScope(
        srcUser.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET payee = 'Moje Zakupy Spozywcze',
                 title = 'Notatka domowa',
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [srcMatchedTxId],
          );
        },
        { pool: appPool },
      );

      // 2. Also seed an unresolved NAMED (sourceId !== null) review_required row for I3
      for (const extId of ["evt-i3-named-1", "evt-i3-named-2"]) {
        await sendWebhook(app, token, {
          amountMinor: "-6100",
          currency: "PLN",
          occurredAt: "2026-12-16T11:00:00.000Z",
          merchant: "Rossmann",
          accountAlias: "c3-main",
          source: "tasker",
          externalEventId: extId,
        });
      }
      const i3Pending = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: srcUser.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events;
      expect(i3Pending).toHaveLength(2);
      for (const item of i3Pending) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${item.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: srcUser.jar.header(),
            "x-csrf-token": srcUser.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: srcAcc, revision: item.revision },
        });
        expect(res.statusCode).toBe(200);
      }

      const { connectionId: srcConnId } = await seedBankConnection({
        ctx: srcUser.ctx,
        accountId: srcAcc,
        remoteAccountUid: "remote-src-i3",
      });
      const namedReviewBankRow: BankRow = {
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -6100n, currency: "PLN" },
        payee: "ROSSMANN 105",
        title: "DROGERIA",
        sourceId: "bank-named-review-i3-001",
      };
      const i3Provider = createStaticProvider({
        __start__: {
          rows: [
            {
              sourceId: null,
              booked: "2026-12-15",
              occurred: "2026-12-15",
              amount: { minor: -4299n, currency: "PLN" },
              payee: "BIEDRONKA 4123 WARSZAWA",
              title: "PLATNOSC KARTA 4123",
            },
            namedReviewBankRow,
          ],
          next: null,
          balance: null,
        },
      });

      await syncDetailed(
        srcUser.ctx,
        { id: srcConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: i3Provider,
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );

      // Export full visible archive from srcUser and restore into a brand-new dstUser workspace (new account UUID!)
      const chunks: Buffer[] = [];
      for await (const chunk of exportAll(srcUser.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      })) {
        chunks.push(Buffer.from(chunk));
      }
      const archiveBytes = new Uint8Array(Buffer.concat(chunks));

      const dstUser = await signUpUser(app, "c3-i3-dst");
      const restorePlan = await planRestore(dstUser.ctx, archiveBytes, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      });
      await withScope(
        dstUser.ctx,
        (tx) =>
          restoreArchive(tx, dstUser.ctx, archiveBytes, restorePlan.digest, {
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      // Look up the newly allocated restored account UUID (MUST differ from srcAcc!)
      const dstAccId = await withScope(
        dstUser.ctx,
        async (tx) => {
          const row = (
            await tx.client.query<{ id: string }>(
              `SELECT id FROM public.accounts WHERE name = 'C3 Restore Account'`,
            )
          ).rows[0]!;
          return row.id;
        },
        { pool: appPool },
      );
      expect(dstAccId).not.toBe(srcAcc);

      // C3 check #1: Replaying the anonymous bank row via CSV after restore MUST classify as duplicate (ZERO double-posting!)
      const csvReplayAfterRestore = await previewAndCommitCsv(
        app,
        dstUser,
        dstAccId,
        [
          [
            "2026-12-15",
            "2026-12-15",
            "BIEDRONKA 4123 WARSZAWA",
            "PLATNOSC KARTA 4123",
            "-42.99",
            "PLN",
            "",
          ],
        ],
      );
      expect(csvReplayAfterRestore.postedIds).toHaveLength(0);
      expect(csvReplayAfterRestore.decisions[0]!.decision).toBe("duplicate");

      // C3 check #2 + I3 check: Replaying BOTH the anonymous bank row AND the restored unresolved named review
      // via PSD2 sync after restore MUST classify the anonymous row as duplicate AND advance watermark cleanly
      // without failing with SYNC_REVIEW_PERSISTENCE_FAILED even though restored page_ref IS NULL!
      const { connectionId: dstConnId, linkId: dstLinkId } =
        await seedBankConnection({
          ctx: dstUser.ctx,
          accountId: dstAccId,
          remoteAccountUid: "remote-dst-c3-i3",
        });

      const syncAfterRestore = await syncDetailed(
        dstUser.ctx,
        { id: dstConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: i3Provider,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );
      expect(syncAfterRestore.bookedCount).toBe(0);

      const dstAfter = await withScope(
        dstUser.ctx,
        async (tx) => {
          const txCount = (
            await tx.client.query<{ count: string }>(
              `SELECT COUNT(*)::text AS count
               FROM public.transactions
               WHERE account_id = $1::uuid AND status = 'posted'`,
              [dstAccId],
            )
          ).rows[0]!.count;
          const link = (
            await tx.client.query<{ watermark_date: string | null }>(
              `SELECT watermark_date::text AS watermark_date
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [dstLinkId],
            )
          ).rows[0]!;
          return { txCount: Number(txCount), watermarkDate: link.watermark_date };
        },
        { pool: appPool },
      );

      // Still exactly 3 posted transactions (1 matched Biedronka + 2 Rossmann bookings) — ZERO double-postings!
      expect(dstAfter.txCount).toBe(3);
      expect(dstAfter.watermarkDate).toBe("2026-12-16");
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C4: bank-first accept escalates tip changes, partial settlements, opposite-sign reversals, and competing notifications to review_required", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c4-bank-first");
      await enableModules(app, user, ["inbox"]);
      const token = await createInboxToken(app, user, "tasker");

      const runDiscrepancyCase = async (params: {
        label: string;
        bankAmount: string;
        bankPayee: string;
        inboxAmount: string;
        inboxMerchant: string;
      }): Promise<void> => {
        const accId = await createAccount(app, user, {
          name: `C4 ${params.label}`,
          visibility: "private",
          openingBalanceMinor: "100000",
        });
        await putAlias(app, user, `c4-${params.label}`, accId);

        const csvRes = await previewAndCommitCsv(app, user, accId, [
          [
            "2026-12-15",
            "2026-12-15",
            params.bankPayee,
            "PLATNOSC KARTA",
            params.bankAmount,
            "PLN",
            `src-c4-${params.label}`,
          ],
        ]);
        expect(csvRes.postedIds).toHaveLength(1);

        await sendWebhook(app, token, {
          amountMinor: params.inboxAmount,
          currency: "PLN",
          occurredAt: "2026-12-15T12:00:00.000Z",
          merchant: params.inboxMerchant,
          accountAlias: `c4-${params.label}`,
          source: "tasker",
          externalEventId: `evt-c4-${params.label}`,
        });

        const pending = (
          (
            await app.inject({
              method: "GET",
              url: "/api/v1/inbox?state=pending",
              headers: { cookie: user.jar.header() },
            })
          ).json() as {
            events: Array<{ id: string; revision: string; accountAlias: string }>;
          }
        ).events.find((i) => i.accountAlias === `c4-${params.label}`)!;

        const acceptRes = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${pending.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: accId, revision: pending.revision },
        });
        expect(acceptRes.statusCode).toBe(200);
        const body = acceptRes.json() as {
          state: string;
          transactionId: string | null;
          ambiguousMatches: Array<{ transactionId: string }>;
        };
        expect(body.state).toBe("review_required");
        expect(body.transactionId).toBeNull();
        expect(body.ambiguousMatches.length).toBeGreaterThanOrEqual(1);

        // Must NOT have silently posted a duplicate transaction!
        const txCount = await withScope(
          user.ctx,
          async (tx) =>
            Number(
              (
                await tx.client.query<{ count: string }>(
                  `SELECT COUNT(*)::text AS count FROM public.transactions WHERE account_id = $1::uuid AND status = 'posted'`,
                  [accId],
                )
              ).rows[0]!.count,
            ),
          { pool: appPool },
        );
        expect(txCount).toBe(1);
      };

      // Tip change: bank settled -55.00 PLN vs inbox -50.00 PLN
      await runDiscrepancyCase({
        label: "tip",
        bankAmount: "-55.00",
        bankPayee: "RESTAURACJA PIEROGARNIA",
        inboxAmount: "-5000",
        inboxMerchant: "Restauracja Pierogarnia",
      });

      // Partial settlement: bank settled -30.00 PLN vs inbox -50.00 PLN
      await runDiscrepancyCase({
        label: "partial",
        bankAmount: "-30.00",
        bankPayee: "ALLEGRO PAY",
        inboxAmount: "-5000",
        inboxMerchant: "Allegro Pay",
      });

      // Opposite-sign reversal: bank settled +50.00 PLN vs inbox -50.00 PLN
      await runDiscrepancyCase({
        label: "reversal",
        bankAmount: "50.00",
        bankPayee: "EMPIK SKLEP",
        inboxAmount: "-5000",
        inboxMerchant: "Empik Sklep",
      });

      // Two competing pending notifications targeting the SAME pre-existing bank transaction!
      const accCompeting = await createAccount(app, user, {
        name: "C4 Competing Notifications",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "c4-competing", accCompeting);
      const bankCsv = await previewAndCommitCsv(app, user, accCompeting, [
        [
          "2026-12-15",
          "2026-12-15",
          "STARBUCKS WARSZAWA",
          "KAWA",
          "-24.00",
          "PLN",
          "src-c4-starbucks-1",
        ],
      ]);
      expect(bankCsv.postedIds).toHaveLength(1);

      for (const extId of ["evt-c4-competing-1", "evt-c4-competing-2"]) {
        await sendWebhook(app, token, {
          amountMinor: "-2400",
          currency: "PLN",
          occurredAt: "2026-12-15T08:30:00.000Z",
          merchant: "Starbucks",
          accountAlias: "c4-competing",
          source: "tasker",
          externalEventId: extId,
        });
      }

      const competingPending = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{ id: string; revision: string; accountAlias: string }>;
        }
      ).events.filter((i) => i.accountAlias === "c4-competing");
      expect(competingPending).toHaveLength(2);

      // Accepting the first competing notification MUST escalate to review_required rather than auto-matching!
      const firstAccept = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${competingPending[0]!.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          accountId: accCompeting,
          revision: competingPending[0]!.revision,
        },
      });
      expect(firstAccept.statusCode).toBe(200);
      expect((firstAccept.json() as { state: string }).state).toBe(
        "review_required",
      );
      expect(
        (firstAccept.json() as { transactionId: string | null }).transactionId,
      ).toBeNull();
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C5: concurrent transaction edits invalidate automatic matching in both bank-first and reverse reconcile directions", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c5-concurrency");
      await enableModules(app, user, ["inbox"]);
      const token = await createInboxToken(app, user, "tasker");

      // Direction 1 (Bank-first accept): bank tx edited concurrently right before FOR UPDATE re-verification -> 409 CONCURRENT_MODIFICATION!
      const accBankFirst = await createAccount(app, user, {
        name: "C5 Bank First Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "c5-bf", accBankFirst);
      const bankCsv = await previewAndCommitCsv(app, user, accBankFirst, [
        [
          "2026-12-15",
          "2026-12-15",
          "CARREFOUR EXPRESS",
          "ZAKUPY",
          "-35.00",
          "PLN",
          "src-c5-bf-1",
        ],
      ]);
      const bankTxId = bankCsv.postedIds[0]!;

      await sendWebhook(app, token, {
        amountMinor: "-3500",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Carrefour Express",
        accountAlias: "c5-bf",
        source: "tasker",
        externalEventId: "evt-c5-bf-1",
      });

      const bfEvent = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            acceptInboxDetailed(
              tx,
              user.ctx,
              bfEvent.id,
              accBankFirst,
              BigInt(bfEvent.revision),
              IDENTITY_PLN_FX,
              {
                onBeforeVerifyBankMatch: async () => {
                  // Simulate concurrent edit on a separate DB connection changing payee & bumping revision!
                  await withScope(
                    user.ctx,
                    async (otherTx) => {
                      await otherTx.client.query(
                        `UPDATE public.transactions
                         SET payee = 'Completely Unrelated Store',
                             revision = revision + 1
                         WHERE id = $1::uuid`,
                        [bankTxId],
                      );
                    },
                    { pool: appPool },
                  );
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ConflictError &&
          err.code === "CONCURRENT_MODIFICATION",
      );

      // Verify zero inbox_bookings were created and event remained pending!
      const bfAfter = await withScope(
        user.ctx,
        async (tx) => {
          const bookings = (
            await tx.client.query<{ count: string }>(
              `SELECT COUNT(*)::text AS count FROM public.inbox_bookings WHERE transaction_id = $1::uuid`,
              [bankTxId],
            )
          ).rows[0]!.count;
          const evtState = (
            await tx.client.query<{ state: string }>(
              `SELECT state FROM public.inbox_events WHERE id = $1::uuid`,
              [bfEvent.id],
            )
          ).rows[0]!.state;
          return { bookings: Number(bookings), evtState };
        },
        { pool: appPool },
      );
      expect(bfAfter.bookings).toBe(0);
      expect(bfAfter.evtState).toBe("pending");

      // Direction 2 (Reverse reconcile bank_match): awaiting_bank booking tx edited concurrently right before FOR UPDATE lock -> 409 CONCURRENT_MODIFICATION!
      const accReverse = await createAccount(app, user, {
        name: "C5 Reverse Reconcile Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "c5-rev", accReverse);
      await sendWebhook(app, token, {
        amountMinor: "-4800",
        currency: "PLN",
        occurredAt: "2026-12-15T14:00:00.000Z",
        merchant: "Lidl",
        accountAlias: "c5-rev",
        source: "tasker",
        externalEventId: "evt-c5-rev-1",
      });

      const revEvent = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{ id: string; revision: string; accountAlias: string }>;
        }
      ).events.find((i) => i.accountAlias === "c5-rev")!;

      const revAcceptRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${revEvent.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: accReverse, revision: revEvent.revision },
      });
      expect(revAcceptRes.statusCode).toBe(200);
      const revTxId = (revAcceptRes.json() as { transactionId: string })
        .transactionId;

      await expect(
        withScope(
          user.ctx,
          (tx) =>
            reconcileDetailed(
              tx,
              accReverse,
              [
                {
                  booked: "2026-12-15",
                  occurred: "2026-12-15",
                  amount: { minor: -4800n, currency: "PLN" },
                  payee: "LIDL 204 WARSZAWA",
                  title: "PLATNOSC",
                  sourceId: "src-c5-rev-bank-1",
                },
              ],
              {
                source: "csv",
                quote: IDENTITY_PLN_FX,
                onBeforeLockBankMatches: async () => {
                  await withScope(
                    user.ctx,
                    async (otherTx) => {
                      await otherTx.client.query(
                        `UPDATE public.transactions
                         SET payee = 'User Renamed To Different Merchant',
                             revision = revision + 1
                         WHERE id = $1::uuid`,
                        [revTxId],
                      );
                    },
                    { pool: appPool },
                  );
                },
              },
            ),
          { pool: appPool },
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ConflictError &&
          err.code === "CONCURRENT_MODIFICATION",
      );

      // Edited transaction MUST remain completely untouched (payee & awaiting_bank preserved)!
      const revAfter = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              payee: string;
              source_id: string | null;
              reconciliation_state: string;
            }>(
              `SELECT t.payee, t.source_id, ib.reconciliation_state
               FROM public.transactions t
               JOIN public.inbox_bookings ib ON ib.transaction_id = t.id
               WHERE t.id = $1::uuid`,
              [revTxId],
            )
          ).rows[0]!,
        { pool: appPool },
      );
      expect(revAfter.payee).toBe("User Renamed To Different Merchant");
      expect(revAfter.source_id).toBeNull();
      expect(revAfter.reconciliation_state).toBe("awaiting_bank");
    } finally {
      await app.close();
    }
  }, 60_000);

  it("I8 & Promoted Minor 1: zero-candidate cross-scope review can be dismissed cleanly without transactionId, persists across restore, and Inbox.tsx renders distinguishing candidate labels", async () => {
    // Promoted Minor 1 static check on Inbox.tsx UI
    const inboxTsx = await fs.readFile(
      path.resolve(process.cwd(), "apps/web/src/features/Inbox.tsx"),
      "utf8",
    );
    expect(inboxTsx).toContain("inbox.bankReviews.candidateLabel");
    expect(inboxTsx).not.toContain("review.candidateBookings[0]");

    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "i8-zero-cand-dismiss");
      await enableModules(app, user, ["inbox", "data_health"]);
      const token = await createInboxToken(app, user, "tasker");

      const sharedAcc = await createAccount(app, user, {
        name: "I8 Shared Bank Account",
        visibility: "shared",
        openingBalanceMinor: "100000",
      });
      const privAcc = await createAccount(app, user, {
        name: "I8 Private Account",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      await putAlias(app, user, "i8-priv", privAcc);

      // Seed a private inbox booking matching the same amount/payee as a bank row imported into the SHARED account ->
      // cross-scope review on sharedAcc with 0 same-scope candidates!
      await sendWebhook(app, token, {
        amountMinor: "-8800",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Decathlon",
        accountAlias: "i8-priv",
        source: "tasker",
        externalEventId: "evt-i8-cross-scope-1",
      });
      const pendingEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;
      const acceptPriv = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${pendingEvt.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: privAcc, revision: pendingEvt.revision },
      });
      expect(acceptPriv.statusCode).toBe(200);

      // Import the matching bank row into sharedAcc via REAL CSV flow -> triggers cross-scope review_required with 0 same-scope candidates!
      const crossScopeCsv = await previewAndCommitCsv(app, user, sharedAcc, [
        [
          "2026-12-15",
          "2026-12-15",
          "DECATHLON POLSKA",
          "SPORT",
          "-88.00",
          "PLN",
          "src-i8-cross-scope-row",
        ],
      ]);
      expect(crossScopeCsv.postedIds).toHaveLength(0);
      expect(crossScopeCsv.decisions[0]!.decision).toBe("conflict");
      expect(crossScopeCsv.decisions[0]!.reason).toBe("INBOX_REVIEW_REQUIRED");

      // GET /api/v1/inbox surfaces the cross-scope review with 0 same-scope candidateBookings
      const inboxBefore = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: user.jar.header() },
        })
      ).json() as {
        pendingReviews: Array<{
          confirmationId: string;
          sourceRef: string;
          candidateBookings: unknown[];
        }>;
      };
      const reviewEntry = inboxBefore.pendingReviews.find(
        (r) => r.sourceRef === "src-i8-cross-scope-row",
      );
      expect(reviewEntry).toBeDefined();
      expect(reviewEntry!.candidateBookings).toHaveLength(0);
      const reviewConfId = reviewEntry!.confirmationId;

      // Dismiss WITHOUT transactionId or bookingId -> 200 { state: "dismissed", transactionId: null }!
      const dismissRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${reviewConfId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          action: "dismiss",
          reason: "Cross-scope notification already tracked privately",
        },
      });
      expect(dismissRes.statusCode).toBe(200);
      expect(dismissRes.json()).toMatchObject({
        confirmationId: reviewConfId,
        action: "dismiss",
        state: "dismissed",
        transactionId: null,
      });

      // Second dismiss on same review MUST fail with 409 CONFIRMATION_ALREADY_RESOLVED
      const doubleDismiss = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/reviews/${reviewConfId}/resolve`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { action: "dismiss" },
      });
      expect(doubleDismiss.statusCode).toBe(409);

      // Pending reviews & Data Health MUST now be completely clear!
      const inboxAfter = (
        await app.inject({
          method: "GET",
          url: "/api/v1/inbox",
          headers: { cookie: user.jar.header() },
        })
      ).json() as { pendingReviews: Array<{ confirmationId: string }> };
      expect(
        inboxAfter.pendingReviews.some((r) => r.confirmationId === reviewConfId),
      ).toBe(false);

      const health = await withScope(
        user.ctx,
        (tx) => getDataHealth(tx, "all", { from: "2026-12-01", to: "2027-01-01" }),
        { pool: appPool },
      );
      expect(
        health.value.some((item) => item.code === "IMPORT_CONFIRMATION_CONFLICT"),
      ).toBe(false);

      // Replaying the dismissed bank row via CSV MUST classify as skip (PRIOR_REVIEW_DISMISSED)
      const replayDismissed = await previewAndCommitCsv(app, user, sharedAcc, [
        [
          "2026-12-15",
          "2026-12-15",
          "DECATHLON POLSKA",
          "SPORT",
          "-88.00",
          "PLN",
          "src-i8-cross-scope-row",
        ],
      ]);
      expect(replayDismissed.postedIds).toHaveLength(0);
      expect(replayDismissed.decisions[0]!.decision).toBe("skip");
      expect(replayDismissed.decisions[0]!.reason).toBe(
        "PRIOR_REVIEW_DISMISSED",
      );

      // Round-trip through exportAll -> restoreArchive preserves booking_review_dismissals!
      const chunks: Buffer[] = [];
      for await (const chunk of exportAll(user.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      })) {
        chunks.push(Buffer.from(chunk));
      }
      const archiveBytes = new Uint8Array(Buffer.concat(chunks));

      const dstUser = await signUpUser(app, "i8-dst-restore");
      const plan = await planRestore(dstUser.ctx, archiveBytes, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      });
      await withScope(
        dstUser.ctx,
        (tx) =>
          restoreArchive(tx, dstUser.ctx, archiveBytes, plan.digest, {
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      const restoredDismissals = await withScope(
        dstUser.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              confirmation_id: string;
              transaction_id: string | null;
              reason: string | null;
            }>(
              `SELECT confirmation_id, transaction_id, reason
               FROM public.booking_review_dismissals`,
            )
          ).rows,
        { pool: appPool },
      );
      expect(restoredDismissals).toHaveLength(1);
      expect(restoredDismissals[0]!.transaction_id).toBeNull();
      expect(restoredDismissals[0]!.reason).toBe(
        "Cross-scope notification already tracked privately",
      );
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C2 (round 2): resuming PSD2 pagination from saved sync_cursor preserves identical anonymous purchases across pages", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c2-checkpoint-resume");
      await enableModules(app, user, ["inbox"]);

      const openingMinor = 100000n;
      const accId = await createAccount(app, user, {
        name: "C2 Checkpoint Resume Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const { connectionId, linkId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accId,
        remoteAccountUid: "remote-c2-resume",
      });

      const identicalAnonCoffee: BankRow = {
        sourceId: null,
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -1750n, currency: "PLN" },
        payee: "COSTA COFFEE 12",
        title: "PLATNOSC KARTA",
      };

      // Sync #1: Page 1 commits an anonymous purchase and saves sync_cursor='resume-p2',
      // then Page 2 fails transiently so sync stops cleanly at the checkpoint.
      let failPage2Once = true;
      const resumableProvider: BankSyncProvider = {
        begin: async () => ({ url: "https://bank.test/auth" }),
        complete: async () => ({
          ref: { id: crypto.randomUUID(), provider: "enable_banking" },
          validUntil: "2027-03-01T00:00:00.000Z",
        }),
        pull: async (_ctx, _ref, _since, cursor) => {
          if (cursor === null) {
            return {
              rows: [identicalAnonCoffee],
              next: "resume-p2",
              balance: null,
            };
          }
          if (cursor === "resume-p2") {
            if (failPage2Once) {
              failPage2Once = false;
              throw new Error("Transient upstream failure on page 2");
            }
            return {
              rows: [identicalAnonCoffee],
              next: null,
              balance: null,
            };
          }
          return { rows: [], next: null, balance: null };
        },
        revoke: async () => undefined,
      };

      await expect(
        syncDetailed(
          user.ctx,
          { id: connectionId, provider: "enable_banking" },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: resumableProvider,
            now: () => new Date("2026-12-17T10:00:00.000Z"),
          },
        ),
      ).rejects.toThrow("Transient upstream failure on page 2");

      const midState = await withScope(
        user.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              watermark_date: string | null;
            }>(
              `SELECT sync_cursor, watermark_date::text AS watermark_date
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [linkId],
            )
          ).rows[0]!;
          return link;
        },
        { pool: appPool },
      );
      expect(midState.sync_cursor).toBe("resume-p2");
      expect(midState.watermark_date).toBeNull();
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        1,
        -1750n,
      ]);

      // Sync #2: Brand-new sync invocation resumes from saved sync_cursor='resume-p2' (empty in-memory state!).
      // Page 2 delivers an identical anonymous purchase -> MUST NOT vanish as FINGERPRINT_MATCH against Page 1!
      const sync2 = await syncDetailed(
        user.ctx,
        { id: connectionId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: resumableProvider,
          now: () => new Date("2026-12-17T10:05:00.000Z"),
        },
      );
      expect(sync2.bookedCount).toBe(1);
      expect(sync2.duplicateCount).toBe(0);
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        2,
        -3500n,
      ]);

      // Sync #3: Full re-sync from Page 1 -> Page 2 MUST be 100% idempotent (0 new posts, 2 duplicates)!
      const sync3 = await syncDetailed(
        user.ctx,
        { id: connectionId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: resumableProvider,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );
      expect(sync3.bookedCount).toBe(0);
      expect(sync3.duplicateCount).toBe(2);
      expect(await countPostedAndDelta(user.ctx, accId, openingMinor)).toEqual([
        2,
        -3500n,
      ]);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C3 + Regression #3 (round 2): restore preserves anonymous reconciliation identity for renamed CSV & bank-first edited tx while preserving 64-hex named sourceIds verbatim", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const srcUser = await signUpUser(app, "c3-r2-src");
      await enableModules(app, srcUser, ["inbox"]);
      const token = await createInboxToken(app, srcUser, "tasker");

      const srcAcc = await createAccount(app, srcUser, {
        name: "C3 R2 Account",
        visibility: "private",
        openingBalanceMinor: "200000",
      });
      await putAlias(app, srcUser, "c3-r2-main", srcAcc);

      // (a) Anonymous CSV posting -> user renames tx payee & title completely
      const csvA = await previewAndCommitCsv(app, srcUser, srcAcc, [
        [
          "2026-12-15",
          "2026-12-15",
          "BIEDRONKA 9911 WARSZAWA",
          "ZAKUPY KARTA 9911",
          "-33.40",
          "PLN",
          "",
        ],
      ]);
      expect(csvA.postedIds).toHaveLength(1);
      const renamedCsvTxId = csvA.postedIds[0]!;

      await withScope(
        srcUser.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET payee = 'Weekly Home Groceries',
                 title = 'Renamed by user',
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [renamedCsvTxId],
          );
        },
        { pool: appPool },
      );

      // (b) Anonymous CSV posting -> user edits tx BEFORE bank-first linking via /match
      const csvB = await previewAndCommitCsv(app, srcUser, srcAcc, [
        [
          "2026-12-15",
          "2026-12-15",
          "LIDL 8822 KRAKOW",
          "PLATNOSC KARTA 8822",
          "-27.60",
          "PLN",
          "",
        ],
      ]);
      expect(csvB.postedIds).toHaveLength(1);
      const editedBeforeLinkTxId = csvB.postedIds[0]!;

      await withScope(
        srcUser.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.transactions
             SET payee = 'Lidl Domowe Zakupy',
                 title = 'User edited before bank-first link',
                 revision = revision + 1
             WHERE id = $1::uuid`,
            [editedBeforeLinkTxId],
          );
        },
        { pool: appPool },
      );

      await sendWebhook(app, token, {
        amountMinor: "-2760",
        currency: "PLN",
        occurredAt: "2026-12-15T11:00:00.000Z",
        merchant: "Lidl",
        accountAlias: "c3-r2-main",
        source: "tasker",
        externalEventId: "evt-c3-r2-bf-1",
      });
      const bfEvt = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: srcUser.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events[0]!;

      const matchRes = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${bfEvt.id}/match`,
        headers: {
          origin: ORIGIN,
          cookie: srcUser.jar.header(),
          "x-csrf-token": srcUser.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: {
          revision: bfEvt.revision,
          transactionId: editedBeforeLinkTxId,
        },
      });
      expect(matchRes.statusCode).toBe(200);

      // (c) Legitimate named 64-char lowercase hex sourceIds (1 confirmed + 1 review_required)
      const hex64Confirmed = "a1".repeat(32);
      const hex64Review = "b2".repeat(32);
      const csvHex = await previewAndCommitCsv(app, srcUser, srcAcc, [
        [
          "2026-12-16",
          "2026-12-16",
          "AUCHAN 77",
          "HEX SOURCE ID TX",
          "-41.00",
          "PLN",
          hex64Confirmed,
        ],
      ]);
      expect(csvHex.postedIds).toHaveLength(1);
      // Confirm via a second CSV replay so a booking_confirmations row exists with source_ref = hex64Confirmed
      const csvHexDup = await previewAndCommitCsv(app, srcUser, srcAcc, [
        [
          "2026-12-16",
          "2026-12-16",
          "AUCHAN 77",
          "HEX SOURCE ID TX",
          "-41.00",
          "PLN",
          hex64Confirmed,
        ],
      ]);
      expect(csvHexDup.duplicateIds).toHaveLength(1);

      // Seed 2 identical bookings to trigger a named review_required with sourceId = hex64Review
      for (const extId of ["evt-hex-rev-1", "evt-hex-rev-2"]) {
        await sendWebhook(app, token, {
          amountMinor: "-5300",
          currency: "PLN",
          occurredAt: "2026-12-16T14:00:00.000Z",
          merchant: "Carrefour",
          accountAlias: "c3-r2-main",
          source: "tasker",
          externalEventId: extId,
        });
      }
      const hexPending = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: srcUser.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events;
      for (const ev of hexPending) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${ev.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: srcUser.jar.header(),
            "x-csrf-token": srcUser.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: srcAcc, revision: ev.revision },
        });
        expect(res.statusCode).toBe(200);
      }

      const { connectionId: srcConnId } = await seedBankConnection({
        ctx: srcUser.ctx,
        accountId: srcAcc,
        remoteAccountUid: "remote-c3-r2-hex",
      });
      await syncDetailed(
        srcUser.ctx,
        { id: srcConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [
                {
                  sourceId: hex64Review,
                  booked: "2026-12-16",
                  occurred: "2026-12-16",
                  amount: { minor: -5300n, currency: "PLN" },
                  payee: "CARREFOUR EXPRESS 99",
                  title: "ZAKUPY",
                },
              ],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );

      // Export & restore into brand-new dstUser workspace (different account UUID!)
      const chunks: Buffer[] = [];
      for await (const chunk of exportAll(srcUser.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      })) {
        chunks.push(Buffer.from(chunk));
      }
      const archiveBytes = new Uint8Array(Buffer.concat(chunks));

      const dstUser = await signUpUser(app, "c3-r2-dst");
      const restorePlan = await planRestore(dstUser.ctx, archiveBytes, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      });
      await withScope(
        dstUser.ctx,
        (tx) =>
          restoreArchive(tx, dstUser.ctx, archiveBytes, restorePlan.digest, {
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      const dstAccId = await withScope(
        dstUser.ctx,
        async (tx) =>
          (
            await tx.client.query<{ id: string }>(
              `SELECT id FROM public.accounts WHERE name = 'C3 R2 Account'`,
            )
          ).rows[0]!.id,
        { pool: appPool },
      );
      expect(dstAccId).not.toBe(srcAcc);

      // (a) & (b) Post-restore CSV replay of BOTH renamed anonymous rows MUST classify as duplicate (0 double-posts!)
      const csvReplay = await previewAndCommitCsv(app, dstUser, dstAccId, [
        [
          "2026-12-15",
          "2026-12-15",
          "BIEDRONKA 9911 WARSZAWA",
          "ZAKUPY KARTA 9911",
          "-33.40",
          "PLN",
          "",
        ],
        [
          "2026-12-15",
          "2026-12-15",
          "LIDL 8822 KRAKOW",
          "PLATNOSC KARTA 8822",
          "-27.60",
          "PLN",
          "",
        ],
      ]);
      expect(csvReplay.postedIds).toHaveLength(0);
      expect(csvReplay.decisions.map((d) => d.decision)).toEqual([
        "duplicate",
        "duplicate",
      ]);

      // Also verify cross-source PSD2 replay of BOTH renamed anonymous rows deduplicates cleanly!
      const { connectionId: dstConnId } = await seedBankConnection({
        ctx: dstUser.ctx,
        accountId: dstAccId,
        remoteAccountUid: "remote-dst-c3-r2",
      });
      const psd2Replay = await syncDetailed(
        dstUser.ctx,
        { id: dstConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [
                {
                  sourceId: null,
                  booked: "2026-12-15",
                  occurred: "2026-12-15",
                  amount: { minor: -3340n, currency: "PLN" },
                  payee: "BIEDRONKA 9911 WARSZAWA",
                  title: "ZAKUPY KARTA 9911",
                },
                {
                  sourceId: null,
                  booked: "2026-12-15",
                  occurred: "2026-12-15",
                  amount: { minor: -2760n, currency: "PLN" },
                  payee: "LIDL 8822 KRAKOW",
                  title: "PLATNOSC KARTA 8822",
                },
              ],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );
      expect(psd2Replay.bookedCount).toBe(0);
      expect(psd2Replay.duplicateCount).toBe(2);

      // (c) Verify BOTH named 64-hex sourceIds survived restore VERBATIM (never corrupted into fingerprints!)
      const restoredHexRows = await withScope(
        dstUser.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              state: string;
              source_ref: string;
              row_ref: string | null;
              payload_source_id: string | null;
            }>(
              `SELECT
                 state,
                 source_ref,
                 row_ref,
                 (bank_row_payload->>'sourceId') AS payload_source_id
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid
                 AND source_ref = ANY($2::text[])
               ORDER BY state ASC`,
              [dstAccId, [hex64Confirmed, hex64Review]],
            )
          ).rows,
        { pool: appPool },
      );
      expect(restoredHexRows).toEqual([
        {
          state: "confirmed",
          source_ref: hex64Confirmed,
          row_ref: null,
          payload_source_id: null,
        },
        {
          state: "review_required",
          source_ref: hex64Review,
          row_ref: hex64Review,
          payload_source_id: hex64Review,
        },
      ]);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C4 + Regressions #1 & #4 (round 2): bank-first matching never truncates past 200 candidates, catches days 4–6 amount changes, and gates Inbox.tsx Link button on exact amount/currency", async () => {
    // Regression #4 static UI + EN/PL parity check
    const inboxTsx = await fs.readFile(
      path.resolve(process.cwd(), "apps/web/src/features/Inbox.tsx"),
      "utf8",
    );
    expect(inboxTsx).toContain("canLinkExact");
    expect(inboxTsx).toContain("match.currency === effectiveCurrency");
    expect(inboxTsx).toContain("match.amountMinor === effectiveAmountMinor");
    expect(inboxTsx).toContain("inbox.card.matchAmountMismatchHint");
    expect(() => assertM3v2Namespaces()).not.toThrow();

    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c4-r2-limit-and-days");
      await enableModules(app, user, ["inbox"]);
      const token = await createInboxToken(app, user, "tasker");

      // Regression #1: 205 unrelated bank transactions on 2026-12-15 (day diff = 0)
      // + 1 exact match on 2026-12-17 (day diff = 2 -> strictly candidate #206 in ORDER BY!).
      const acc206 = await createAccount(app, user, {
        name: "C4 206 Candidates Account",
        visibility: "private",
        openingBalanceMinor: "5000000",
      });
      await putAlias(app, user, "c4-206", acc206);

      const candidate206TxId = await withScope(
        user.ctx,
        async (tx) => {
          const accScopeRow = (
            await tx.client.query<{
              workspace_id: string;
              scope_id: string;
              owner_user_id: string;
              visibility: string;
            }>(
              `SELECT workspace_id, scope_id, owner_user_id, visibility
               FROM public.accounts WHERE id = $1::uuid`,
              [acc206],
            )
          ).rows[0]!;

          // Batch-insert 205 unrelated bank_sync transactions on 2026-12-15
          await tx.client.query(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title, source, source_id, status, posting_kind
             )
             SELECT
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, DATE '2026-12-15', DATE '2026-12-15', -(1000 + g), 'PLN',
               -(1000 + g), 'PLN', 'Unrelated Store ' || g::text, 'Buy ' || g::text,
               'bank_sync', 'unrel-src-' || g::text, 'posted', 'ordinary'
             FROM generate_series(1, 205) AS g`,
            [
              accScopeRow.workspace_id,
              accScopeRow.scope_id,
              accScopeRow.owner_user_id,
              accScopeRow.visibility,
              acc206,
            ],
          );

          // Insert exact match candidate #206 on 2026-12-17 (sorted AFTER all 205 day-0 rows!)
          const res = await tx.client.query<{ id: string }>(
            `INSERT INTO public.transactions (
               workspace_id, scope_id, owner_user_id, visibility,
               account_id, booked_on, occurred_on, amount_minor, currency,
               base_amount_minor, base_currency, payee, title, source, source_id, status, posting_kind
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               $5::uuid, DATE '2026-12-17', DATE '2026-12-17', -5900, 'PLN',
               -5900, 'PLN', 'EMPIK GALERIA', 'KSIAZKI', 'bank_sync', 'exact-cand-206', 'posted', 'ordinary'
             )
             RETURNING id`,
            [
              accScopeRow.workspace_id,
              accScopeRow.scope_id,
              accScopeRow.owner_user_id,
              accScopeRow.visibility,
              acc206,
            ],
          );
          return res.rows[0]!.id;
        },
        { pool: appPool },
      );

      await sendWebhook(app, token, {
        amountMinor: "-5900",
        currency: "PLN",
        occurredAt: "2026-12-15T10:00:00.000Z",
        merchant: "Empik",
        accountAlias: "c4-206",
        source: "tasker",
        externalEventId: "evt-c4-206-exact",
      });

      const evt206 = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as {
          events: Array<{
            id: string;
            revision: string;
            accountAlias: string;
            existingMatches: Array<{ transactionId: string }>;
          }>;
        }
      ).events.find((e) => e.accountAlias === "c4-206")!;
      expect(evt206.existingMatches.map((m) => m.transactionId)).toContain(
        candidate206TxId,
      );

      const accept206 = await app.inject({
        method: "POST",
        url: `/api/v1/inbox/${evt206.id}/accept`,
        headers: {
          origin: ORIGIN,
          cookie: user.jar.header(),
          "x-csrf-token": user.csrfToken,
          "idempotency-key": crypto.randomUUID(),
          "content-type": "application/json",
        },
        payload: { accountId: acc206, revision: evt206.revision },
      });
      expect(accept206.statusCode).toBe(200);
      expect(accept206.json()).toMatchObject({
        state: "matched",
        transactionId: candidate206TxId,
      });

      // Days 4 and 6 changed amounts (tip / partial) -> review_required (ZERO silent double-post!)
      for (const tc of [
        { label: "day4-tip", bankDay: "2026-12-19", bankAmount: "-55.00" },
        { label: "day6-partial", bankDay: "2026-12-21", bankAmount: "-30.00" },
      ]) {
        const accGap = await createAccount(app, user, {
          name: `C4 ${tc.label}`,
          visibility: "private",
          openingBalanceMinor: "100000",
        });
        await putAlias(app, user, `c4-${tc.label}`, accGap);
        await previewAndCommitCsv(app, user, accGap, [
          [
            tc.bankDay,
            tc.bankDay,
            "RESTAURACJA SMAK",
            "OBIAD",
            tc.bankAmount,
            "PLN",
            `src-c4-${tc.label}`,
          ],
        ]);
        await sendWebhook(app, token, {
          amountMinor: "-5000",
          currency: "PLN",
          occurredAt: "2026-12-15T12:00:00.000Z",
          merchant: "Restauracja Smak",
          accountAlias: `c4-${tc.label}`,
          source: "tasker",
          externalEventId: `evt-c4-${tc.label}`,
        });
        const evtGap = (
          (
            await app.inject({
              method: "GET",
              url: "/api/v1/inbox?state=pending",
              headers: { cookie: user.jar.header() },
            })
          ).json() as {
            events: Array<{
              id: string;
              revision: string;
              accountAlias: string;
            }>;
          }
        ).events.find((e) => e.accountAlias === `c4-${tc.label}`)!;

        const acceptGap = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${evtGap.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: accGap, revision: evtGap.revision },
        });
        expect(acceptGap.statusCode).toBe(200);
        expect(acceptGap.json()).toMatchObject({
          state: "review_required",
          transactionId: null,
        });
      }
    } finally {
      await app.close();
    }
  }, 60_000);

  it("I3 + Regression #2 (round 2): PSD2 checkpoint guard handles named 'pg:' sourceIds and restored unresolved anonymous reviews without blocking, while page 2 still creates its own review", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const srcUser = await signUpUser(app, "i3-r2-src");
      await enableModules(app, srcUser, ["inbox"]);
      const token = await createInboxToken(app, srcUser, "tasker");

      const srcAcc = await createAccount(app, srcUser, {
        name: "I3 R2 Account",
        visibility: "private",
        openingBalanceMinor: "200000",
      });
      await putAlias(app, srcUser, "i3-r2-main", srcAcc);

      // Seed 2 identical Media Markt bookings (for named 'pg:bank-tx-1') and 2 identical KFC bookings (for anonymous review)
      for (const [extId, merchant, amountMinor, occurredAt] of [
        ["evt-i3-pg-1", "Media Markt", "-9900", "2026-12-15T10:00:00.000Z"],
        ["evt-i3-pg-2", "Media Markt", "-9900", "2026-12-15T10:05:00.000Z"],
        ["evt-i3-anon-1", "KFC", "-3400", "2026-12-16T10:00:00.000Z"],
        ["evt-i3-anon-2", "KFC", "-3400", "2026-12-16T10:05:00.000Z"],
      ] as const) {
        await sendWebhook(app, token, {
          amountMinor,
          currency: "PLN",
          occurredAt,
          merchant,
          accountAlias: "i3-r2-main",
          source: "tasker",
          externalEventId: extId,
        });
      }
      const pendingEvts = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: srcUser.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events;
      expect(pendingEvts).toHaveLength(4);
      for (const ev of pendingEvts) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${ev.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: srcUser.jar.header(),
            "x-csrf-token": srcUser.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: srcAcc, revision: ev.revision },
        });
        expect(res.statusCode).toBe(200);
      }

      const namedPgRow: BankRow = {
        sourceId: "pg:bank-tx-1",
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -9900n, currency: "PLN" },
        payee: "MEDIA MARKT 10",
        title: "ELEKTRONIKA",
      };
      const anonKfcRow: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -3400n, currency: "PLN" },
        payee: "KFC GALERIA",
        title: "POSILEK",
      };

      const { connectionId: srcConnId } = await seedBankConnection({
        ctx: srcUser.ctx,
        accountId: srcAcc,
        remoteAccountUid: "remote-i3-r2-src",
      });
      await syncDetailed(
        srcUser.ctx,
        { id: srcConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [namedPgRow, anonKfcRow],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );

      // Export & restore into brand-new dstUser workspace (page_ref becomes NULL on restored reviews!)
      const chunks: Buffer[] = [];
      for await (const chunk of exportAll(srcUser.ctx, {
        pool: appPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
      })) {
        chunks.push(Buffer.from(chunk));
      }
      const archiveBytes = new Uint8Array(Buffer.concat(chunks));

      const dstUser = await signUpUser(app, "i3-r2-dst");
      const plan = await planRestore(dstUser.ctx, archiveBytes, {
        pool: appPool,
        includePrivate: true,
        includeShared: true,
      });
      await withScope(
        dstUser.ctx,
        (tx) =>
          restoreArchive(tx, dstUser.ctx, archiveBytes, plan.digest, {
            includePrivate: true,
            includeShared: true,
          }),
        { pool: appPool },
      );

      const dstAccId = await withScope(
        dstUser.ctx,
        async (tx) =>
          (
            await tx.client.query<{ id: string }>(
              `SELECT id FROM public.accounts WHERE name = 'I3 R2 Account'`,
            )
          ).rows[0]!.id,
        { pool: appPool },
      );
      const { connectionId: dstConnId, linkId: dstLinkId } =
        await seedBankConnection({
          ctx: dstUser.ctx,
          accountId: dstAccId,
          remoteAccountUid: "remote-i3-r2-dst",
        });

      // Post-restore 2-page PSD2 sync:
      // - Page 1 replays BOTH named 'pg:bank-tx-1' AND the restored anonymous KFC review (page_ref IS NULL) -> MUST succeed without SYNC_REVIEW_PERSISTENCE_FAILED!
      // - Page 2 delivers an identical anonymous KFC row -> MUST STILL persist its own distinct Page 2 review!
      await syncDetailed(
        dstUser.ctx,
        { id: dstConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [namedPgRow, anonKfcRow],
              next: "i3-r2-page-2",
              balance: null,
            },
            "i3-r2-page-2": {
              rows: [anonKfcRow],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );

      const dstState = await withScope(
        dstUser.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              watermark_date: string | null;
            }>(
              `SELECT sync_cursor, watermark_date::text AS watermark_date
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [dstLinkId],
            )
          ).rows[0]!;
          const reviews = (
            await tx.client.query<{
              row_ref: string;
              page_ref: string | null;
              payload_source_id: string | null;
            }>(
              `SELECT
                 row_ref,
                 page_ref,
                 (bank_row_payload->>'sourceId') AS payload_source_id
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid
                 AND state = 'review_required'
               ORDER BY row_ref ASC`,
              [dstAccId],
            )
          ).rows;
          return { link, reviews };
        },
        { pool: appPool },
      );

      expect(dstState.link.sync_cursor).toBeNull();
      expect(dstState.link.watermark_date).toBe("2026-12-16");
      expect(dstState.reviews).toHaveLength(3);

      const namedPgReviews = dstState.reviews.filter(
        (r) => r.payload_source_id === "pg:bank-tx-1",
      );
      expect(namedPgReviews).toHaveLength(1);
      expect(namedPgReviews[0]!.row_ref).toBe("pg:bank-tx-1");

      const anonReviews = dstState.reviews.filter(
        (r) => r.payload_source_id === null,
      );
      expect(anonReviews).toHaveLength(2);
      expect(anonReviews[0]!.row_ref).not.toBe(anonReviews[1]!.row_ref);
      const expectedPage2Suffix = `:cursor:${crypto.createHash("sha256").update("i3-r2-page-2", "utf8").digest("hex")}`;
      const nonNullAnonPageRefs = anonReviews
        .map((r) => r.page_ref)
        .filter((p): p is string => p !== null);
      const nullAnonPageRefs = anonReviews.filter((r) => r.page_ref === null);
      expect(nullAnonPageRefs).toHaveLength(1);
      expect(nonNullAnonPageRefs).toHaveLength(1);
      expect(nonNullAnonPageRefs[0]).toMatch(/^pass:[0-9a-f-]{36}:cursor:[0-9a-f]{64}$/);
      expect(nonNullAnonPageRefs[0]!.endsWith(expectedPage2Suffix)).toBe(true);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C2 (round 3): scopes cross-page durable consumption strictly to the active sync pass across all 5 scenarios (same replay, rotated cursor, page-2->page-1 shift, anon checkpoint resume, and mixed named+anon checkpoint resume)", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c2-r3-all-five");
      await enableModules(app, user, ["inbox"]);

      const openingMinor = 500000n;

      // =========================================================================
      // Part A: Direct reconcileDetailed unit tests (NO excludeConsumedTxIds!)
      // =========================================================================
      const unitAcc = await createAccount(app, user, {
        name: "C2 R3 Unit Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });

      const unitAnonCoffee: BankRow = {
        sourceId: null,
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -1850n, currency: "PLN" },
        payee: "GREEN CAFFE NERO",
        title: "PLATNOSC KARTA",
      };
      const unitNamedCoffee: BankRow = {
        ...unitAnonCoffee,
        sourceId: "bank-named-unit-1",
      };

      const passA = crypto.randomUUID();
      const passB = crypto.randomUUID();
      const passC = crypto.randomUUID();
      const passD = crypto.randomUUID();
      const page1Key = "page:1";
      const cursor2Key = `cursor:${crypto.createHash("sha256").update("unit-c2", "utf8").digest("hex")}`;
      const rotatedCursor2Key = `cursor:${crypto.createHash("sha256").update("unit-c2-rotated", "utf8").digest("hex")}`;

      // Seed Pass A Page 1 (anonymous) + Page 2 (identical anonymous, same passA, empty excludeConsumedTxIds)
      const u1 = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAcc, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passA}:${page1Key}`,
            pageKey: page1Key,
            activeSyncPassId: passA,
          }),
        { pool: appPool },
      );
      expect(u1.decisions[0]!.decision).toBe("import");
      expect(u1.postedIds).toHaveLength(1);

      // Scenario 4 (unit): Checkpoint resume on Page 2 of SAME passA (without excludeConsumedTxIds) -> import!
      const u2 = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAcc, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passA}:${cursor2Key}`,
            pageKey: cursor2Key,
            activeSyncPassId: passA,
          }),
        { pool: appPool },
      );
      expect(u2.decisions[0]!.decision).toBe("import");
      expect(u2.postedIds).toHaveLength(1);
      expect(u2.postedIds[0]).not.toBe(u1.postedIds[0]);

      // Scenario 1 (unit): Same cursor replay on Page 2 of SAME passA -> duplicate!
      const u1Replay = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAcc, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passA}:${cursor2Key}`,
            pageKey: cursor2Key,
            activeSyncPassId: passA,
          }),
        { pool: appPool },
      );
      expect(u1Replay.decisions[0]!.decision).toBe("duplicate");
      expect(u1Replay.decisions[0]!.transactionId).toBe(u2.postedIds[0]);

      // Scenario 2 (unit): Later independent sync (NEW passB) with ROTATED cursor -> duplicate (NO double-post!)
      const uRotated = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAcc, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passB}:${rotatedCursor2Key}`,
            pageKey: rotatedCursor2Key,
            activeSyncPassId: passB,
          }),
        { pool: appPool },
      );
      expect(uRotated.decisions[0]!.decision).toBe("duplicate");
      expect(uRotated.postedIds).toHaveLength(0);

      // Scenario 3 (unit): Existing page-2 purchase moves to Page 1 on later sync (NEW passC) -> duplicate (NO double-post!)
      const unitAccShift = await createAccount(app, user, {
        name: "C2 R3 Shift Unit Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const uShiftSeed = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAccShift, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passA}:${cursor2Key}`,
            pageKey: cursor2Key,
            activeSyncPassId: passA,
          }),
        { pool: appPool },
      );
      expect(uShiftSeed.postedIds).toHaveLength(1);

      const uShiftToP1 = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAccShift, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passC}:${page1Key}`,
            pageKey: page1Key,
            activeSyncPassId: passC,
          }),
        { pool: appPool },
      );
      expect(uShiftToP1.decisions[0]!.decision).toBe("duplicate");
      expect(uShiftToP1.decisions[0]!.transactionId).toBe(
        uShiftSeed.postedIds[0],
      );
      expect(uShiftToP1.postedIds).toHaveLength(0);

      // Scenario 5 (unit): Named purchase on Page 1 (passD) records page_ref in booking_confirmations,
      // so identical anonymous purchase on Page 2 (SAME passD, WITHOUT excludeConsumedTxIds) -> import!
      const unitAccMixed = await createAccount(app, user, {
        name: "C2 R3 Mixed Unit Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const uMixedP1 = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAccMixed, [unitNamedCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passD}:${page1Key}`,
            pageKey: page1Key,
            activeSyncPassId: passD,
          }),
        { pool: appPool },
      );
      expect(uMixedP1.decisions[0]!.decision).toBe("import");
      expect(uMixedP1.postedIds).toHaveLength(1);

      const mixedP1Bc = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              transaction_id: string | null;
              source_ref: string;
              page_ref: string | null;
            }>(
              `SELECT transaction_id, source_ref, page_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid AND state = 'confirmed'`,
              [unitAccMixed],
            )
          ).rows,
        { pool: appPool },
      );
      expect(mixedP1Bc).toHaveLength(1);
      expect(mixedP1Bc[0]!.transaction_id).toBe(uMixedP1.postedIds[0]);
      expect(mixedP1Bc[0]!.source_ref).toBe("bank-named-unit-1");
      expect(mixedP1Bc[0]!.page_ref).toBe(`pass:${passD}:${page1Key}`);

      const uMixedP2 = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, unitAccMixed, [unitAnonCoffee], {
            source: "enable_banking",
            pageRef: `pass:${passD}:${cursor2Key}`,
            pageKey: cursor2Key,
            activeSyncPassId: passD,
          }),
        { pool: appPool },
      );
      expect(uMixedP2.decisions[0]!.decision).toBe("import");
      expect(uMixedP2.postedIds).toHaveLength(1);
      expect(uMixedP2.postedIds[0]).not.toBe(uMixedP1.postedIds[0]);

      // =========================================================================
      // Part B: Full syncDetailed integration tests (Scenarios 1, 2, 3, 4, 5)
      // =========================================================================

      // Integration Scenarios 1 + 2 + 3: Same cursor replay, rotated cursor, and page-2 -> page-1 shift
      const accOverlap = await createAccount(app, user, {
        name: "C2 R3 Overlap Integration Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const { connectionId: overlapConnId, linkId: overlapLinkId } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: accOverlap,
          remoteAccountUid: "remote-c2-r3-overlap",
        });

      const p1AnonRow: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -2100n, currency: "PLN" },
        payee: "EMPik SKLEP 1",
        title: "PLATNOSC KARTA",
      };
      const p2AnonRow: BankRow = {
        sourceId: null,
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -1590n, currency: "PLN" },
        payee: "ROSSMANN 44",
        title: "PLATNOSC KARTA",
      };

      // Initial 2-page sync: page 1 has p1AnonRow, page 2 (cursor 'ov-c2-v1') has p2AnonRow
      const sInit = await syncDetailed(
        user.ctx,
        { id: overlapConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: { rows: [p1AnonRow], next: "ov-c2-v1", balance: null },
            "ov-c2-v1": { rows: [p2AnonRow], next: null, balance: null },
          }),
          now: () => new Date("2026-12-17T08:00:00.000Z"),
        },
      );
      expect(sInit.bookedCount).toBe(2);
      expect(sInit.duplicateCount).toBe(0);

      // Verify active_sync_pass_id & sync_cursor are cleared on completion
      const afterInitLink = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              sync_cursor: string | null;
              active_sync_pass_id: string | null;
            }>(
              `SELECT sync_cursor, active_sync_pass_id
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [overlapLinkId],
            )
          ).rows[0]!,
        { pool: appPool },
      );
      expect(afterInitLink.sync_cursor).toBeNull();
      expect(afterInitLink.active_sync_pass_id).toBeNull();

      // Scenario 1 (integration): Same cursor replay -> 0 booked, 2 duplicates
      const sReplay = await syncDetailed(
        user.ctx,
        { id: overlapConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: { rows: [p1AnonRow], next: "ov-c2-v1", balance: null },
            "ov-c2-v1": { rows: [p2AnonRow], next: null, balance: null },
          }),
          now: () => new Date("2026-12-17T09:00:00.000Z"),
        },
      );
      expect(sReplay.bookedCount).toBe(0);
      expect(sReplay.duplicateCount).toBe(2);

      // Scenario 2 (integration): Later independent sync with ROTATED cursor ('ov-c2-rotated-v2') -> 0 booked, 2 duplicates (NO double-post!)
      const sRotated = await syncDetailed(
        user.ctx,
        { id: overlapConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [p1AnonRow],
              next: "ov-c2-rotated-v2",
              balance: null,
            },
            "ov-c2-rotated-v2": {
              rows: [p2AnonRow],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-17T10:00:00.000Z"),
        },
      );
      expect(sRotated.bookedCount).toBe(0);
      expect(sRotated.duplicateCount).toBe(2);

      // Scenario 3 (integration): Existing page-2 purchase MOVES onto Page 1 on a later sync -> 0 booked, 2 duplicates (NO double-post!)
      const sShifted = await syncDetailed(
        user.ctx,
        { id: overlapConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [p1AnonRow, p2AnonRow],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-17T11:00:00.000Z"),
        },
      );
      expect(sShifted.bookedCount).toBe(0);
      expect(sShifted.duplicateCount).toBe(2);
      expect(
        await countPostedAndDelta(user.ctx, accOverlap, openingMinor),
      ).toEqual([2, -3690n]);

      // Scenario 4b (integration): Later sync replays an ALREADY-CONFIRMED page-1 tx, pauses at checkpoint,
      // and resumes onto page 2 where a BRAND NEW identical anonymous purchase appears -> MUST NOT vanish!
      let failShiftResumeOnce = true;
      const shiftResumeProvider: BankSyncProvider = {
        begin: async () => ({ url: "https://bank.test/auth" }),
        complete: async () => ({
          ref: { id: crypto.randomUUID(), provider: "enable_banking" },
          validUntil: "2027-03-01T00:00:00.000Z",
        }),
        pull: async (_ctx, _ref, _since, cursor) => {
          if (cursor === null) {
            return {
              rows: [p1AnonRow],
              next: "ov-c2-new-identical",
              balance: null,
            };
          }
          if (cursor === "ov-c2-new-identical") {
            if (failShiftResumeOnce) {
              failShiftResumeOnce = false;
              throw new Error("Transient failure before page 2");
            }
            return {
              rows: [p1AnonRow],
              next: null,
              balance: null,
            };
          }
          return { rows: [], next: null, balance: null };
        },
        revoke: async () => undefined,
      };
      await expect(
        syncDetailed(
          user.ctx,
          { id: overlapConnId, provider: "enable_banking" },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: shiftResumeProvider,
            now: () => new Date("2026-12-17T12:00:00.000Z"),
          },
        ),
      ).rejects.toThrow("Transient failure before page 2");
      const sAfterReplayResume = await syncDetailed(
        user.ctx,
        { id: overlapConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: shiftResumeProvider,
          now: () => new Date("2026-12-17T12:05:00.000Z"),
        },
      );
      expect(sAfterReplayResume.bookedCount).toBe(1);
      expect(sAfterReplayResume.duplicateCount).toBe(0);
      expect(
        await countPostedAndDelta(user.ctx, accOverlap, openingMinor),
      ).toEqual([3, -5790n]);

      // Scenario 5 (integration): Mixed-identity (named on page 1 + identical anonymous on page 2)
      // BOTH uninterrupted AND after checkpoint resume!
      const mixedNamedRow: BankRow = {
        sourceId: "mixed-bank-id-001",
        booked: "2026-12-15",
        occurred: "2026-12-15",
        amount: { minor: -2450n, currency: "PLN" },
        payee: "STARBUCKS CENTRAL",
        title: "PLATNOSC KARTA",
      };
      const mixedAnonRow: BankRow = {
        ...mixedNamedRow,
        sourceId: null,
      };

      // 5a. Uninterrupted 2-page mixed-identity sync -> 2 distinct transactions
      const accMixedUninterrupted = await createAccount(app, user, {
        name: "C2 R3 Mixed Uninterrupted Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const { connectionId: mixedUnintConnId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accMixedUninterrupted,
        remoteAccountUid: "remote-c2-r3-mixed-unint",
      });
      const mixedUnintProvider = createStaticProvider({
        __start__: {
          rows: [mixedNamedRow],
          next: "mixed-unint-p2",
          balance: null,
        },
        "mixed-unint-p2": {
          rows: [mixedAnonRow],
          next: null,
          balance: null,
        },
      });
      const sMixedUnint = await syncDetailed(
        user.ctx,
        { id: mixedUnintConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: mixedUnintProvider,
          now: () => new Date("2026-12-17T13:00:00.000Z"),
        },
      );
      expect(sMixedUnint.bookedCount).toBe(2);
      expect(sMixedUnint.duplicateCount).toBe(0);
      expect(
        await countPostedAndDelta(
          user.ctx,
          accMixedUninterrupted,
          openingMinor,
        ),
      ).toEqual([2, -4900n]);

      // Re-sync uninterrupted mixed-identity -> 0 booked, 2 duplicates
      const sMixedUnintReplay = await syncDetailed(
        user.ctx,
        { id: mixedUnintConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: mixedUnintProvider,
          now: () => new Date("2026-12-18T13:00:00.000Z"),
        },
      );
      expect(sMixedUnintReplay.bookedCount).toBe(0);
      expect(sMixedUnintReplay.duplicateCount).toBe(2);

      // 5b. Checkpoint-resumed 2-page mixed-identity sync -> MUST ALSO produce 2 distinct transactions!
      const accMixedResume = await createAccount(app, user, {
        name: "C2 R3 Mixed Resume Account",
        visibility: "private",
        openingBalanceMinor: openingMinor.toString(10),
      });
      const { connectionId: mixedResConnId, linkId: mixedResLinkId } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: accMixedResume,
          remoteAccountUid: "remote-c2-r3-mixed-resume",
        });

      let failMixedP2Once = true;
      const mixedResumeProvider: BankSyncProvider = {
        begin: async () => ({ url: "https://bank.test/auth" }),
        complete: async () => ({
          ref: { id: crypto.randomUUID(), provider: "enable_banking" },
          validUntil: "2027-03-01T00:00:00.000Z",
        }),
        pull: async (_ctx, _ref, _since, cursor) => {
          if (cursor === null) {
            return {
              rows: [mixedNamedRow],
              next: "mixed-resume-p2",
              balance: null,
            };
          }
          if (cursor === "mixed-resume-p2") {
            if (failMixedP2Once) {
              failMixedP2Once = false;
              throw new Error("Simulated page 2 failure on mixed sync");
            }
            return {
              rows: [mixedAnonRow],
              next: null,
              balance: null,
            };
          }
          return { rows: [], next: null, balance: null };
        },
        revoke: async () => undefined,
      };

      await expect(
        syncDetailed(
          user.ctx,
          { id: mixedResConnId, provider: "enable_banking" },
          {
            pool: appPool,
            keyring,
            bankSyncProvider: mixedResumeProvider,
            now: () => new Date("2026-12-17T14:00:00.000Z"),
          },
        ),
      ).rejects.toThrow("Simulated page 2 failure on mixed sync");

      const midMixedLink = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              sync_cursor: string | null;
              active_sync_pass_id: string | null;
            }>(
              `SELECT sync_cursor, active_sync_pass_id
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [mixedResLinkId],
            )
          ).rows[0]!,
        { pool: appPool },
      );
      expect(midMixedLink.sync_cursor).toBe("mixed-resume-p2");
      expect(midMixedLink.active_sync_pass_id).toBeTruthy();

      const sMixedResumed = await syncDetailed(
        user.ctx,
        { id: mixedResConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: mixedResumeProvider,
          now: () => new Date("2026-12-17T14:05:00.000Z"),
        },
      );
      expect(sMixedResumed.bookedCount).toBe(1);
      expect(sMixedResumed.duplicateCount).toBe(0);
      expect(
        await countPostedAndDelta(user.ctx, accMixedResume, openingMinor),
      ).toEqual([2, -4900n]);

      const endMixedLink = await withScope(
        user.ctx,
        async (tx) =>
          (
            await tx.client.query<{
              sync_cursor: string | null;
              active_sync_pass_id: string | null;
            }>(
              `SELECT sync_cursor, active_sync_pass_id
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [mixedResLinkId],
            )
          ).rows[0]!,
        { pool: appPool },
      );
      expect(endMixedLink.sync_cursor).toBeNull();
      expect(endMixedLink.active_sync_pass_id).toBeNull();

      // Re-sync after mixed checkpoint resume -> strictly 0 booked, 2 duplicates
      const sMixedResumedReplay = await syncDetailed(
        user.ctx,
        { id: mixedResConnId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: mixedResumeProvider,
          now: () => new Date("2026-12-18T14:00:00.000Z"),
        },
      );
      expect(sMixedResumedReplay.bookedCount).toBe(0);
      expect(sMixedResumedReplay.duplicateCount).toBe(2);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("I3 (round 3): recognizes BOTH prefix-form (pg:<hash>:fp:...) and suffix-form (fp:...:pg:<hash>) restored anonymous review refs in reconcileDetailed and syncDetailed checkpoint durability", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "i3-r3-prefix-suffix");
      await enableModules(app, user, ["inbox"]);
      const token = await createInboxToken(app, user, "tasker");

      const accId = await createAccount(app, user, {
        name: "I3 R3 Prefix Suffix Account",
        visibility: "private",
        openingBalanceMinor: "200000",
      });
      await putAlias(app, user, "i3-r3-main", accId);

      // Seed 2 identical awaiting_bank inbox bookings so an anonymous bank row on any page triggers ambiguity
      for (const extId of ["evt-i3-r3-1", "evt-i3-r3-2"]) {
        await sendWebhook(app, token, {
          amountMinor: "-4500",
          currency: "PLN",
          occurredAt: "2026-12-16T11:00:00.000Z",
          merchant: "Carrefour",
          accountAlias: "i3-r3-main",
          source: "tasker",
          externalEventId: extId,
        });
      }
      const pending = (
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/inbox?state=pending",
            headers: { cookie: user.jar.header() },
          })
        ).json() as { events: Array<{ id: string; revision: string }> }
      ).events;
      for (const ev of pending) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/inbox/${ev.id}/accept`,
          headers: {
            origin: ORIGIN,
            cookie: user.jar.header(),
            "x-csrf-token": user.csrfToken,
            "idempotency-key": crypto.randomUUID(),
            "content-type": "application/json",
          },
          payload: { accountId: accId, revision: ev.revision },
        });
        expect(res.statusCode).toBe(200);
      }

      const anonCarrefourRow: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -4500n, currency: "PLN" },
        payee: "CARREFOUR MARKET 88",
        title: "PLATNOSC KARTA",
      };

      const fp = await computeTransactionFingerprint({
        accountId: accId,
        currency: "PLN",
        amountMinor: -4500n,
        payee: anonCarrefourRow.payee,
        title: anonCarrefourRow.title,
      });

      const page1Key = "page:1";
      const page2Cursor = "i3-r3-page-2";
      const page2Key = `cursor:${crypto.createHash("sha256").update(page2Cursor, "utf8").digest("hex")}`;
      const page3Cursor = "i3-r3-page-3";

      const page1Hash = crypto
        .createHash("sha256")
        .update(page1Key, "utf8")
        .digest("hex");
      const page2Hash = crypto
        .createHash("sha256")
        .update(page2Key, "utf8")
        .digest("hex");

      const prefixFormPage1Ref = `pg:${page1Hash}:fp:${fp}:2026-12-16:1`;
      const suffixFormPage1Ref = `fp:${fp}:2026-12-16:1:pg:${page1Hash}`;
      const suffixFormPage2Ref = `fp:${fp}:2026-12-16:1:pg:${page2Hash}`;

      // Verify helper directly (prefix -> suffix, suffix -> suffix, named pg:* untouched)
      expect(canonicalizeAnonymousRowRef(prefixFormPage1Ref)).toBe(
        suffixFormPage1Ref,
      );
      expect(canonicalizeAnonymousRowRef(suffixFormPage1Ref)).toBe(
        suffixFormPage1Ref,
      );
      expect(canonicalizeAnonymousRowRef("pg:bank-tx-1")).toBe("pg:bank-tx-1");

      // Seed BOTH restored anonymous reviews (page_ref IS NULL, as produced by restoreArchive):
      // - Page 1 in legacy/restored PREFIX form: pg:<hash>:fp:<fp>:2026-12-16:1
      // - Page 2 in canonical SUFFIX form:       fp:<fp>:2026-12-16:1:pg:<hash>
      const minimalBankRowPayload = JSON.stringify({
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amountMinor: "-4500",
        currency: "PLN",
        payee: anonCarrefourRow.payee,
        title: anonCarrefourRow.title,
        fingerprint: fp,
      });

      await withScope(
        user.ctx,
        async (tx) => {
          const accScope = (
            await tx.client.query<{
              workspace_id: string;
              scope_id: string;
              owner_user_id: string;
              visibility: string;
            }>(
              `SELECT workspace_id, scope_id, owner_user_id, visibility
               FROM public.accounts
               WHERE id = $1::uuid`,
              [accId],
            )
          ).rows[0]!;
          await tx.client.query(
            `INSERT INTO public.booking_confirmations (
               workspace_id, scope_id, owner_user_id, visibility,
               transaction_id, account_id, source, source_ref, state,
               row_ref, page_ref, bank_row_version, bank_row_payload
             )
             VALUES
               ($1::uuid, $2::uuid, $3::uuid, $4::text, NULL, $5::uuid, 'enable_banking', $6::text, 'review_required', $6::text, NULL, 1, $8::jsonb),
               ($1::uuid, $2::uuid, $3::uuid, $4::text, NULL, $5::uuid, 'enable_banking', $7::text, 'review_required', $7::text, NULL, 1, $8::jsonb)`,
            [
              accScope.workspace_id,
              accScope.scope_id,
              accScope.owner_user_id,
              accScope.visibility,
              accId,
              prefixFormPage1Ref,
              suffixFormPage2Ref,
              minimalBankRowPayload,
            ],
          );
        },
        { pool: appPool },
      );

      // 1. Direct reconcileDetailed checks: BOTH prefix-form (Page 1) AND suffix-form (Page 2)
      //    MUST resolve to PRIOR_REVIEW_REQUIRED with alreadyPersisted: true!
      const checkPassId = crypto.randomUUID();
      const recPrefix = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, accId, [anonCarrefourRow], {
            source: "enable_banking",
            onConflict: "hold",
            deferConfirmations: true,
            pageRef: `pass:${checkPassId}:${page1Key}`,
            pageKey: page1Key,
            activeSyncPassId: checkPassId,
          }),
        { pool: appPool },
      );
      expect(recPrefix.decisions[0]!.decision).toBe("conflict");
      expect(recPrefix.decisions[0]!.reason).toBe("PRIOR_REVIEW_REQUIRED");
      expect(recPrefix.inboxReviews).toHaveLength(1);
      expect(recPrefix.inboxReviews![0]!.alreadyPersisted).toBe(true);

      const recSuffix = await withScope(
        user.ctx,
        (tx) =>
          reconcileDetailed(tx, accId, [anonCarrefourRow], {
            source: "enable_banking",
            onConflict: "hold",
            deferConfirmations: true,
            pageRef: `pass:${checkPassId}:${page2Key}`,
            pageKey: page2Key,
            activeSyncPassId: checkPassId,
          }),
        { pool: appPool },
      );
      expect(recSuffix.decisions[0]!.decision).toBe("conflict");
      expect(recSuffix.decisions[0]!.reason).toBe("PRIOR_REVIEW_REQUIRED");
      expect(recSuffix.inboxReviews).toHaveLength(1);
      expect(recSuffix.inboxReviews![0]!.alreadyPersisted).toBe(true);

      // 2. Full 3-page syncDetailed checkpoint durability check:
      //    - Page 1 hits restored PREFIX-form review (page_ref IS NULL) -> MUST pass durability check!
      //    - Page 2 hits restored SUFFIX-form review (page_ref IS NULL) -> MUST pass durability check!
      //    - Page 3 (new cursor) MUST persist a 3rd distinct review row (neither Page 1 nor Page 2 masks it)!
      const { connectionId, linkId } = await seedBankConnection({
        ctx: user.ctx,
        accountId: accId,
        remoteAccountUid: "remote-i3-r3-pref-suff",
      });

      await syncDetailed(
        user.ctx,
        { id: connectionId, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: createStaticProvider({
            __start__: {
              rows: [anonCarrefourRow],
              next: page2Cursor,
              balance: null,
            },
            [page2Cursor]: {
              rows: [anonCarrefourRow],
              next: page3Cursor,
              balance: null,
            },
            [page3Cursor]: {
              rows: [anonCarrefourRow],
              next: null,
              balance: null,
            },
          }),
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );

      const finalState = await withScope(
        user.ctx,
        async (tx) => {
          const link = (
            await tx.client.query<{
              sync_cursor: string | null;
              active_sync_pass_id: string | null;
              watermark_date: string | null;
            }>(
              `SELECT sync_cursor, active_sync_pass_id, watermark_date::text AS watermark_date
               FROM public.bank_account_links
               WHERE id = $1::uuid`,
              [linkId],
            )
          ).rows[0]!;
          const reviews = (
            await tx.client.query<{
              row_ref: string;
              page_ref: string | null;
            }>(
              `SELECT row_ref, page_ref
               FROM public.booking_confirmations
               WHERE account_id = $1::uuid
                 AND state = 'review_required'
               ORDER BY confirmed_at ASC, id ASC`,
              [accId],
            )
          ).rows;
          return { link, reviews };
        },
        { pool: appPool },
      );

      expect(finalState.link.sync_cursor).toBeNull();
      expect(finalState.link.active_sync_pass_id).toBeNull();
      expect(finalState.link.watermark_date).toBe("2026-12-16");
      expect(finalState.reviews).toHaveLength(3);
      expect(
        finalState.reviews.some(
          (r) => r.row_ref === prefixFormPage1Ref && r.page_ref === null,
        ),
      ).toBe(true);
      expect(
        finalState.reviews.some(
          (r) => r.row_ref === suffixFormPage2Ref && r.page_ref === null,
        ),
      ).toBe(true);
      const page3Review = finalState.reviews.find((r) => r.page_ref !== null);
      expect(page3Review).toBeDefined();
      const expectedPage3Suffix = `:cursor:${crypto.createHash("sha256").update(page3Cursor, "utf8").digest("hex")}`;
      expect(page3Review!.page_ref!.endsWith(expectedPage3Suffix)).toBe(true);
    } finally {
      await app.close();
    }
  }, 60_000);

  it("C2 legacy pre-042 checkpoint: restarts from page 1 when sync_cursor has no active_sync_pass_id, preserving identical anonymous and named->anonymous purchases", async () => {
    const app = await buildServer({
      authOptions: buildAuthOptions(),
      scopePool: appPool,
      workerPool,
      keyring,
      staticDir: false,
      rateLimit: false,
      inboxRateLimit: false,
      jobs: false,
    });
    try {
      const user = await signUpUser(app, "c2-legacy-pre042-ckpt");
      await enableModules(app, user, ["inbox"]);

      // Case 1: Pre-042 anonymous page-1 posted before upgrade, link carries legacy sync_cursor with active_sync_pass_id = NULL
      const accAnon = await createAccount(app, user, {
        name: "Pre-042 Anon Checkpoint",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      const { connectionId: connAnon, linkId: linkAnon } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: accAnon,
          remoteAccountUid: "remote-c2-pre042-anon",
        });

      const anonRow: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -3100n, currency: "PLN" },
        payee: "ZABKA LEGACY 1",
        title: "ZAKUP",
      };

      // Simulate pre-042 state: page 1 posted its anonymous row (legacy confirmation without pass page_ref)
      // and left sync_cursor='legacy-p2' with active_sync_pass_id=NULL & active_sync_consumed_tx_ids='{}'
      await withScope(
        user.ctx,
        async (tx) => {
          const rec = await reconcileDetailed(tx, accAnon, [anonRow], {
            source: "enable_banking",
          });
          expect(rec.postedIds).toHaveLength(1);
          await tx.client.query(
            `UPDATE public.bank_account_links
             SET sync_cursor = 'legacy-p2',
                 active_sync_pass_id = NULL,
                 active_sync_consumed_tx_ids = '{}'::uuid[],
                 watermark_date = '2026-12-15'::date
             WHERE id = $1::uuid`,
            [linkAnon],
          );
        },
        { pool: appPool },
      );

      const anonSeenCursors: Array<string | null> = [];
      const anonProvider: BankSyncProvider = {
        ...createStaticProvider({
          __start__: { rows: [anonRow], next: "legacy-p2", balance: null },
          "legacy-p2": { rows: [anonRow], next: null, balance: null },
        }),
        async pull(ctxArg, linkArg, sinceArg, cursorArg) {
          anonSeenCursors.push(cursorArg ?? null);
          return createStaticProvider({
            __start__: { rows: [anonRow], next: "legacy-p2", balance: null },
            "legacy-p2": { rows: [anonRow], next: null, balance: null },
          }).pull(ctxArg, linkArg, sinceArg, cursorArg);
        },
      };

      await syncDetailed(
        user.ctx,
        { id: connAnon, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: anonProvider,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );

      // Must have restarted from page 1 (cursor = null) before reading 'legacy-p2', posting the 2nd distinct purchase!
      expect(anonSeenCursors).toEqual([null, "legacy-p2"]);
      const anonTxCount = await withScope(
        user.ctx,
        async (tx) => {
          const res = await tx.client.query<{ cnt: string; sum_minor: string }>(
            `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS sum_minor
             FROM public.transactions
             WHERE account_id = $1::uuid AND status = 'posted'`,
            [accAnon],
          );
          return res.rows[0]!;
        },
        { pool: appPool },
      );
      expect(Number(anonTxCount.cnt)).toBe(2);
      expect(BigInt(anonTxCount.sum_minor)).toBe(-6200n);

      // Case 2: Pre-042 named page-1 posted before upgrade, page 2 carries identical anonymous purchase
      const accNamed = await createAccount(app, user, {
        name: "Pre-042 Named Checkpoint",
        visibility: "private",
        openingBalanceMinor: "100000",
      });
      const { connectionId: connNamed, linkId: linkNamed } =
        await seedBankConnection({
          ctx: user.ctx,
          accountId: accNamed,
          remoteAccountUid: "remote-c2-pre042-named",
        });

      const namedPage1Row: BankRow = {
        sourceId: "legacy-named-tx-1",
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -4700n, currency: "PLN" },
        payee: "LIDL LEGACY 2",
        title: "KARTA",
      };
      const anonPage2Row: BankRow = {
        sourceId: null,
        booked: "2026-12-16",
        occurred: "2026-12-16",
        amount: { minor: -4700n, currency: "PLN" },
        payee: "LIDL LEGACY 2",
        title: "KARTA",
      };

      await withScope(
        user.ctx,
        async (tx) => {
          const rec = await reconcileDetailed(tx, accNamed, [namedPage1Row], {
            source: "enable_banking",
          });
          expect(rec.postedIds).toHaveLength(1);
          await tx.client.query(
            `UPDATE public.bank_account_links
             SET sync_cursor = 'legacy-named-p2',
                 active_sync_pass_id = NULL,
                 active_sync_consumed_tx_ids = '{}'::uuid[],
                 watermark_date = '2026-12-15'::date
             WHERE id = $1::uuid`,
            [linkNamed],
          );
        },
        { pool: appPool },
      );

      const namedSeenCursors: Array<string | null> = [];
      const namedProvider: BankSyncProvider = {
        ...createStaticProvider({
          __start__: {
            rows: [namedPage1Row],
            next: "legacy-named-p2",
            balance: null,
          },
          "legacy-named-p2": { rows: [anonPage2Row], next: null, balance: null },
        }),
        async pull(ctxArg, linkArg, sinceArg, cursorArg) {
          namedSeenCursors.push(cursorArg ?? null);
          return createStaticProvider({
            __start__: {
              rows: [namedPage1Row],
              next: "legacy-named-p2",
              balance: null,
            },
            "legacy-named-p2": {
              rows: [anonPage2Row],
              next: null,
              balance: null,
            },
          }).pull(ctxArg, linkArg, sinceArg, cursorArg);
        },
      };

      await syncDetailed(
        user.ctx,
        { id: connNamed, provider: "enable_banking" },
        {
          pool: appPool,
          keyring,
          bankSyncProvider: namedProvider,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        },
      );

      expect(namedSeenCursors).toEqual([null, "legacy-named-p2"]);
      const namedTxCount = await withScope(
        user.ctx,
        async (tx) => {
          const res = await tx.client.query<{ cnt: string; sum_minor: string }>(
            `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS sum_minor
             FROM public.transactions
             WHERE account_id = $1::uuid AND status = 'posted'`,
            [accNamed],
          );
          return res.rows[0]!;
        },
        { pool: appPool },
      );
      expect(Number(namedTxCount.cnt)).toBe(2);
      expect(BigInt(namedTxCount.sum_minor)).toBe(-9400n);
    } finally {
      await app.close();
    }
  }, 60_000);
});
