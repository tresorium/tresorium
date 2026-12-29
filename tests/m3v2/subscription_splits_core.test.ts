import { describe, expect, it } from "vitest";
import {
  AccrueSubscriptionSplitBodySchema,
  PersonalLoanReminderItemDtoSchema,
  PersonalLoanRemindersResponseSchema,
  PutUserPreferencesBodySchema,
  UpsertSubscriptionSplitBodySchema,
  UserPreferencesResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  buildPersonalLoanReminderMessage,
  buildReminderLinks,
  computeSubscriptionPeriodKey,
  computeSubscriptionSplitDueOn,
  computeSubscriptionSplitShares,
  normalizeBlikPhone,
  SUBSCRIPTION_SPLIT_MODES,
  ValidationError,
} from "../../packages/core/src/index.js";

const PARTY_A = "11111111-1111-4111-8111-111111111111";
const PARTY_B = "22222222-2222-4222-8222-222222222222";
const PARTY_C = "33333333-3333-4333-8333-333333333333";

describe("subscriptionSplits core math", () => {
  it("exposes canonical split modes", () => {
    expect(SUBSCRIPTION_SPLIT_MODES).toEqual(["equal", "exact", "shares"]);
  });

  it("splits 1000n equally across owner + 2 friends with deterministic remainder and exact sum", () => {
    const res = computeSubscriptionSplitShares({
      totalMinor: 1000n,
      splitMode: "equal",
      ownerIncluded: true,
      participants: [{ partyId: PARTY_A }, { partyId: PARTY_B }],
    });

    const sharesSum = res.shares.reduce((acc, s) => acc + s.amountMinor, 0n);
    expect(res.totalMinor).toBe(1000n);
    expect(res.ownMinor + sharesSum).toBe(1000n);
    expect(res.receivableMinor).toBe(sharesSum);
    expect(res.shares).toHaveLength(2);
    // Deterministic remainder: owner (__own__) sorts before UUIDs, so owner receives the extra 1n
    expect(res.ownMinor).toBe(334n);
    expect(res.shares[0]).toEqual({ partyId: PARTY_A, amountMinor: 333n });
    expect(res.shares[1]).toEqual({ partyId: PARTY_B, amountMinor: 333n });

    // Running again with reversed input order preserves exact per-party amounts
    const reversed = computeSubscriptionSplitShares({
      totalMinor: 1000n,
      splitMode: "equal",
      ownerIncluded: true,
      participants: [{ partyId: PARTY_B }, { partyId: PARTY_A }],
    });
    expect(reversed.ownMinor).toBe(334n);
    expect(reversed.shares).toEqual([
      { partyId: PARTY_B, amountMinor: 333n },
      { partyId: PARTY_A, amountMinor: 333n },
    ]);
  });

  it("splits 1000n equally with ownerIncluded: false across 2 friends", () => {
    const res = computeSubscriptionSplitShares({
      totalMinor: 1000n,
      splitMode: "equal",
      ownerIncluded: false,
      participants: [{ partyId: PARTY_A }, { partyId: PARTY_B }],
    });

    const sharesSum = res.shares.reduce((acc, s) => acc + s.amountMinor, 0n);
    expect(res.ownMinor).toBe(0n);
    expect(sharesSum).toBe(1000n);
    expect(res.receivableMinor).toBe(1000n);
    expect(res.shares).toEqual([
      { partyId: PARTY_A, amountMinor: 500n },
      { partyId: PARTY_B, amountMinor: 500n },
    ]);
  });

  it("computes ownMinor = totalMinor - sum(participants) in exact mode and rejects sum exceeding totalMinor", () => {
    const res = computeSubscriptionSplitShares({
      totalMinor: 6000n,
      splitMode: "exact",
      ownerIncluded: true,
      participants: [
        { partyId: PARTY_A, exactMinor: 2000n },
        { partyId: PARTY_B, exactMinor: 1500n },
      ],
    });

    expect(res.ownMinor).toBe(2500n);
    expect(res.receivableMinor).toBe(3500n);
    expect(res.shares).toEqual([
      { partyId: PARTY_A, amountMinor: 2000n },
      { partyId: PARTY_B, amountMinor: 1500n },
    ]);

    expect(() =>
      computeSubscriptionSplitShares({
        totalMinor: 3000n,
        splitMode: "exact",
        ownerIncluded: true,
        participants: [
          { partyId: PARTY_A, exactMinor: 2000n },
          { partyId: PARTY_B, exactMinor: 1500n },
        ],
      }),
    ).toThrow(ValidationError);
  });

  it("rejects exact mode with ownerIncluded: false when participant sum does not match totalMinor", () => {
    expect(() =>
      computeSubscriptionSplitShares({
        totalMinor: 3000n,
        splitMode: "exact",
        ownerIncluded: false,
        participants: [
          { partyId: PARTY_A, exactMinor: 1000n },
          { partyId: PARTY_B, exactMinor: 1500n },
        ],
      }),
    ).toThrow(ValidationError);
  });

  it("allocates weighted shares with ownerShareWeight=2, friend1=1, friend2=1 summing exactly to totalMinor", () => {
    const res = computeSubscriptionSplitShares({
      totalMinor: 1001n,
      splitMode: "shares",
      ownerIncluded: true,
      ownerShareWeight: 2,
      participants: [
        { partyId: PARTY_A, shareWeight: 1 },
        { partyId: PARTY_B, shareWeight: 1 },
      ],
    });

    const sharesSum = res.shares.reduce((acc, s) => acc + s.amountMinor, 0n);
    expect(res.ownMinor + sharesSum).toBe(1001n);
    expect(res.ownMinor).toBe(501n);
    expect(res.shares).toEqual([
      { partyId: PARTY_A, amountMinor: 250n },
      { partyId: PARTY_B, amountMinor: 250n },
    ]);
  });

  it("rejects duplicate participants and out-of-range share weights", () => {
    expect(() =>
      computeSubscriptionSplitShares({
        totalMinor: 1000n,
        splitMode: "equal",
        ownerIncluded: true,
        participants: [{ partyId: PARTY_A }, { partyId: PARTY_A }],
      }),
    ).toThrow(ValidationError);

    expect(() =>
      computeSubscriptionSplitShares({
        totalMinor: 1000n,
        splitMode: "shares",
        ownerIncluded: true,
        ownerShareWeight: 10001,
        participants: [{ partyId: PARTY_A, shareWeight: 1 }],
      }),
    ).toThrow(ValidationError);
  });

  it("validates period keys and due date offsets", () => {
    expect(computeSubscriptionPeriodKey("2026-05-01")).toBe("2026-05-01");
    expect(() => computeSubscriptionPeriodKey("2026-02-30")).toThrow(
      ValidationError,
    );
    expect(computeSubscriptionSplitDueOn("2026-05-01", 7)).toBe("2026-05-08");
    expect(() => computeSubscriptionSplitDueOn("2026-05-01", 61)).toThrow(
      ValidationError,
    );
  });
});

describe("normalizeBlikPhone", () => {
  it("normalizes formatted phone numbers and handles null/empty cleanly", () => {
    expect(normalizeBlikPhone(null)).toBeNull();
    expect(normalizeBlikPhone(undefined)).toBeNull();
    expect(normalizeBlikPhone("   ")).toBeNull();
    expect(normalizeBlikPhone("+48 500-123-456")).toBe("+48500123456");
    expect(normalizeBlikPhone("500 123 456")).toBe("500123456");
    expect(normalizeBlikPhone("+48 (500) 123-456")).toBe("+48500123456");
  });

  it("rejects too-short phone numbers and card-PAN-shaped 16-digit Luhn numbers", () => {
    expect(() => normalizeBlikPhone("12345")).toThrow(ValidationError);
    expect(() => normalizeBlikPhone("abc-500-123")).toThrow(ValidationError);
    expect(() => normalizeBlikPhone("4111 1111 1111 1111")).toThrow(
      ValidationError,
    );
    expect(() => normalizeBlikPhone("4111111111111111")).toThrow(
      ValidationError,
    );
    expect(() => normalizeBlikPhone("4539-8821-7743-0042")).toThrow(
      ValidationError,
    );
  });
});

describe("reminder message & link builder", () => {
  it("formats Polish upcoming & overdue reminders with and without BLIK phone", () => {
    const upcoming = buildPersonalLoanReminderMessage({
      partyAlias: "Kuba",
      amountMinor: 2500n,
      currency: "PLN",
      dueOn: "2026-05-10",
      today: "2026-05-05",
      label: "Spotify Family",
      blikPhone: "+48 500-123-456",
      locale: "pl",
    });

    expect(upcoming.subject).toContain("Spotify Family");
    expect(upcoming.body).toContain("Cześć Kuba");
    expect(upcoming.body).toContain("2026-05-10");
    expect(upcoming.body).toContain("+48500123456");
    expect(upcoming.body).not.toContain("zaległ");

    const overdue = buildPersonalLoanReminderMessage({
      partyAlias: "Kuba",
      amountMinor: 2500n,
      currency: "PLN",
      dueOn: "2026-05-01",
      today: "2026-05-05",
      label: "Spotify Family",
      blikPhone: null,
      locale: "pl",
    });

    expect(overdue.subject).toContain("po terminie");
    expect(overdue.body).toContain("zaległ");
    expect(overdue.body).not.toContain("BLIK");
  });

  it("formats English upcoming & overdue reminders with and without BLIK phone", () => {
    const upcoming = buildPersonalLoanReminderMessage({
      partyAlias: "Alex",
      amountMinor: 1299n,
      currency: "EUR",
      dueOn: "2026-05-10",
      today: "2026-05-05",
      label: "Netflix",
      blikPhone: "500123456",
      locale: "en",
    });

    expect(upcoming.subject).toContain("Settlement reminder");
    expect(upcoming.subject).toContain("Netflix");
    expect(upcoming.body).toContain("Hi Alex");
    expect(upcoming.body).toContain("500123456");

    const overdue = buildPersonalLoanReminderMessage({
      partyAlias: "Alex",
      amountMinor: 1299n,
      currency: "EUR",
      dueOn: "2026-05-01",
      today: "2026-05-05",
      label: "Netflix",
      locale: "en-US",
    });

    expect(overdue.subject).toContain("Overdue reminder");
    expect(overdue.body).toContain("overdue");
    expect(overdue.body).not.toContain("BLIK");
  });

  it("strictly URL-encodes &, ?, #, newlines, and javascript: into safe wa.me, sms, and mailto URLs", () => {
    const links = buildReminderLinks({
      subject: "Pay & settle? #1 javascript:alert(1)",
      body: "Line 1 & more?\n#hash\njavascript:alert(2)",
    });

    expect(links.whatsappUrl.startsWith("https://wa.me/?text=")).toBe(true);
    expect(links.smsUrl.startsWith("sms:?body=")).toBe(true);
    expect(links.mailtoUrl.startsWith("mailto:?subject=")).toBe(true);

    // No raw unencoded special characters inside query values
    const waValue = links.whatsappUrl.slice("https://wa.me/?text=".length);
    expect(waValue).not.toMatch(/[&?#\n]/);
    expect(decodeURIComponent(waValue)).toBe(
      "Line 1 & more?\n#hash\njavascript:alert(2)",
    );

    const smsValue = links.smsUrl.slice("sms:?body=".length);
    expect(smsValue).not.toMatch(/[&?#\n]/);
    expect(decodeURIComponent(smsValue)).toBe(
      "Line 1 & more?\n#hash\njavascript:alert(2)",
    );

    const mailtoQuery = links.mailtoUrl.slice("mailto:?".length);
    const parts = mailtoQuery.split("&");
    expect(parts).toHaveLength(2);
    expect(parts[0]!.startsWith("subject=")).toBe(true);
    expect(parts[1]!.startsWith("body=")).toBe(true);
    expect(decodeURIComponent(parts[0]!.slice("subject=".length))).toBe(
      "Pay & settle? #1 javascript:alert(1)",
    );
    expect(decodeURIComponent(parts[1]!.slice("body=".length))).toBe(
      "Line 1 & more?\n#hash\njavascript:alert(2)",
    );
  });

  it("rejects card PAN and CVV secrets in buildPersonalLoanReminderMessage and buildReminderLinks", () => {
    expect(() =>
      buildPersonalLoanReminderMessage({
        partyAlias: "4111 1111 1111 1111",
        amountMinor: 1000n,
        currency: "PLN",
        locale: "pl",
      }),
    ).toThrow(ValidationError);

    expect(() =>
      buildPersonalLoanReminderMessage({
        partyAlias: "Kuba",
        amountMinor: 1000n,
        currency: "PLN",
        label: "Netflix CVV 123",
        locale: "pl",
      }),
    ).toThrow(ValidationError);

    expect(() =>
      buildPersonalLoanReminderMessage({
        partyAlias: "Kuba",
        amountMinor: 1000n,
        currency: "PLN",
        locale: "pl",
        copy: {
          closingLine: "Card 4539-8821-7743-0042",
        },
      }),
    ).toThrow(ValidationError);

    expect(() =>
      buildReminderLinks({
        subject: "Pay 4111 1111 1111 1111",
        body: "Thanks",
      }),
    ).toThrow(ValidationError);

    expect(() =>
      buildReminderLinks({
        subject: "Reminder",
        body: "Use CVV 739 please",
      }),
    ).toThrow(ValidationError);
  });
  it("tie-breaks equal/shares remainders deterministically by normalized partyAlias regardless of UUID sort order (I7)", () => {
    const uuidHigh = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const uuidLow = "00000000-0000-4000-8000-000000000001";

    // Browser preview uses draft row keys before UUIDs exist; server uses DB UUIDs
    const browserPreview = computeSubscriptionSplitShares({
      totalMinor: 101n,
      splitMode: "equal",
      ownerIncluded: false,
      participants: [
        { partyId: "row-1", partyAlias: "Alice" },
        { partyId: "row-2", partyAlias: "Bob" },
      ],
    });
    const serverPersisted = computeSubscriptionSplitShares({
      totalMinor: 101n,
      splitMode: "equal",
      ownerIncluded: false,
      participants: [
        { partyId: uuidHigh, partyAlias: "Alice" },
        { partyId: uuidLow, partyAlias: "Bob" },
      ],
    });

    // Alice sorts BEFORE Bob by alias even though uuidHigh sorts AFTER uuidLow
    expect(browserPreview.shares.map((s) => s.amountMinor)).toEqual([51n, 50n]);
    expect(serverPersisted.shares).toEqual([
      { partyId: uuidHigh, amountMinor: 51n },
      { partyId: uuidLow, amountMinor: 50n },
    ]);
  });

  it("formats large BigInt reminder amounts with exact decimal precision and zero float rounding (M1)", () => {
    // 7036874417766401n minor PLN = 70,368,744,177,664.01 PLN (exceeds float64 exact precision for .01)
    const msgEn = buildPersonalLoanReminderMessage({
      partyAlias: "Alex",
      amountMinor: 7036874417766401n,
      currency: "PLN",
      locale: "en-US",
    });
    expect(msgEn.subject).toContain(".01");
    expect(msgEn.subject).not.toContain(".02");
    expect(msgEn.body).toContain(".01");
    expect(msgEn.body).not.toContain(".02");

    const msgPl = buildPersonalLoanReminderMessage({
      partyAlias: "Kuba",
      amountMinor: 7036874417766401n,
      currency: "PLN",
      locale: "pl-PL",
    });
    expect(msgPl.subject).toContain(",01");
    expect(msgPl.subject).not.toContain(",02");
    expect(msgPl.body).toContain(",01");
    expect(msgPl.body).not.toContain(",02");
  });
});

describe("@tresorium/contracts subscription split & preference schemas", () => {
  it("validates PutUserPreferencesBodySchema with blikPhone and rejects PAN-like values", () => {
    const ok = PutUserPreferencesBodySchema.safeParse({
      blikPhone: "+48 500-123-456",
    });
    expect(ok.success).toBe(true);

    const clear = PutUserPreferencesBodySchema.safeParse({ blikPhone: null });
    expect(clear.success).toBe(true);

    const pan = PutUserPreferencesBodySchema.safeParse({
      blikPhone: "4111 1111 1111 1111",
    });
    expect(pan.success).toBe(false);
  });

  it("validates UpsertSubscriptionSplitBodySchema mode constraints", () => {
    const equalOk = UpsertSubscriptionSplitBodySchema.safeParse({
      splitMode: "equal",
      ownerIncluded: true,
      dueOffsetDays: 7,
      autoAccrue: true,
      enabled: true,
      participants: [{ partyId: PARTY_A }, { partyAlias: "Marek" }],
    });
    expect(equalOk.success).toBe(true);

    const sharesMissingWeight = UpsertSubscriptionSplitBodySchema.safeParse({
      splitMode: "shares",
      ownerIncluded: true,
      ownerShareWeight: 2,
      participants: [{ partyId: PARTY_A }],
    });
    expect(sharesMissingWeight.success).toBe(false);

    const exactMissingMinor = UpsertSubscriptionSplitBodySchema.safeParse({
      splitMode: "exact",
      ownerIncluded: true,
      participants: [{ partyId: PARTY_C }],
    });
    expect(exactMissingMinor.success).toBe(false);

    const accrueOk = AccrueSubscriptionSplitBodySchema.safeParse({
      periodKey: "2026-05-01",
    });
    expect(accrueOk.success).toBe(true);
  });

  it("accepts blikPhone on UserPreferencesResponseSchema and PersonalLoanRemindersResponseSchema", () => {
    const pref = UserPreferencesResponseSchema.safeParse({
      workspaceId: PARTY_A,
      userId: PARTY_B,
      revision: "1",
      navMode: "simple",
      motionMode: "full",
      tresoMuted: false,
      collapsedNavGroups: [],
      dismissedTresoTips: [],
      hiddenRetirementWrappers: [],
      localeOverride: null,
      themeOverride: null,
      colorModeOverride: null,
      layoutOverride: null,
      locale: "pl",
      theme: "emerald",
      colorMode: "system",
      layout: "sidebar",
      blikPhone: "+48500123456",
    });
    expect(pref.success).toBe(true);

    const reminders = PersonalLoanRemindersResponseSchema.safeParse({
      view: "all",
      asOf: "2026-05-05",
      blikPhone: "+48500123456",
      items: [],
    });
    expect(reminders.success).toBe(true);

    const badReminderUrl = PersonalLoanReminderItemDtoSchema.safeParse({
      claimId: PARTY_A,
      partyId: PARTY_B,
      partyAlias: "Kuba",
      openMinor: "2500",
      currency: "PLN",
      dueOn: "2026-05-10",
      overdueDays: 0,
      subscriptionId: null,
      label: "Spotify",
      note: null,
      subject: "Reminder",
      body: "Hi Kuba",
      whatsappUrl: "javascript:alert(1)",
      smsUrl: "sms:?body=Hi",
      mailtoUrl: "mailto:?subject=Reminder&body=Hi",
    });
    expect(badReminderUrl.success).toBe(false);
  });
});
