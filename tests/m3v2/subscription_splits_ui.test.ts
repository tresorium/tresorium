import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildReminderComposerState,
  evaluateSubscriptionSplitDraft,
  recomputeReminderLinks,
  resolveReminderBadgeState,
  shouldInitializeReminderComposer,
} from "../../apps/web/src/lib/subscriptionSplitsModel.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 4 · Subscription Splits, Due-Date Loan Alerts & 1-Click Reminder Composer UI", () => {
  it("builds localized reminder messages with/without BLIK phone and safe Copy / WhatsApp / SMS / mailto links with zero network calls", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const withBlikPl = buildReminderComposerState({
        partyAlias: "Kasia",
        openMinor: 2150n,
        currency: "PLN",
        dueOn: "2026-06-05",
        today: "2026-06-10",
        label: "Netflix Rodzina & 4K #1?",
        blikPhone: "+48 501 234 567",
        locale: "pl",
      });

      expect(withBlikPl.isOverdue).toBe(true);
      expect(withBlikPl.normalizedBlikPhone).toBe("+48501234567");
      expect(withBlikPl.blikErrorCode).toBeNull();
      expect(withBlikPl.body).toContain("Kasia");
      expect(withBlikPl.body).toContain("21,50");
      expect(withBlikPl.body).toContain("+48501234567");
      expect(withBlikPl.body).toContain("2026-06-05");
      expect(withBlikPl.links.whatsappUrl.startsWith("https://wa.me/?text=")).toBe(
        true,
      );
      expect(withBlikPl.links.smsUrl.startsWith("sms:?body=")).toBe(true);
      expect(withBlikPl.links.mailtoUrl.startsWith("mailto:?subject=")).toBe(
        true,
      );
      // Must never leak raw '&' or '#' from label into query parameters
      expect(withBlikPl.links.whatsappUrl).not.toContain("#1?");
      expect(withBlikPl.links.mailtoUrl).toContain(encodeURIComponent("&"));

      const withoutBlikEn = buildReminderComposerState({
        partyAlias: "Alex",
        openMinor: 1500n,
        currency: "EUR",
        dueOn: "2026-06-15",
        today: "2026-06-10",
        label: "Spotify Duo",
        blikPhone: null,
        locale: "en",
      });

      expect(withoutBlikEn.isOverdue).toBe(false);
      expect(withoutBlikEn.normalizedBlikPhone).toBeNull();
      expect(withoutBlikEn.blikErrorCode).toBeNull();
      expect(withoutBlikEn.body).toContain("Hi Alex");
      expect(withoutBlikEn.body).not.toContain("BLIK");
      expect(withoutBlikEn.links.whatsappUrl.startsWith("https://wa.me/?text=")).toBe(
        true,
      );

      // Recomputing links after manual user edit preserves strict URL encoding
      const editedLinks = recomputeReminderLinks(
        "Custom subject & note?",
        "Hej Kasia,\nDzięki za 21,50 zł #netflix",
      );
      expect(editedLinks.whatsappUrl).toBe(
        `https://wa.me/?text=${encodeURIComponent("Hej Kasia,\nDzięki za 21,50 zł #netflix")}`,
      );
      expect(editedLinks.smsUrl).toBe(
        `sms:?body=${encodeURIComponent("Hej Kasia,\nDzięki za 21,50 zł #netflix")}`,
      );
      expect(editedLinks.mailtoUrl).toBe(
        `mailto:?subject=${encodeURIComponent("Custom subject & note?")}&body=${encodeURIComponent("Hej Kasia,\nDzięki za 21,50 zł #netflix")}`,
      );

      // Invalid BLIK phone or card PAN returns typed error without crashing
      const invalidPan = buildReminderComposerState({
        partyAlias: "Kasia",
        openMinor: 2000n,
        currency: "PLN",
        dueOn: "2026-06-12",
        today: "2026-06-10",
        label: "Spotify",
        blikPhone: "4111 1111 1111 1111",
        locale: "pl",
      });
      expect(invalidPan.blikErrorCode).toBe("CARD_SECRET_FORBIDDEN");
      expect(invalidPan.normalizedBlikPhone).toBeNull();
      expect(invalidPan.body).not.toContain("4111");

      // Zero network calls during message & link generation
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("validates split draft participant sums, computes exact BigInt per-person minor amounts, and disables submit when exact shares exceed total", () => {
    // 1. Equal split: 100.00 PLN across owner + 2 participants -> exact sum === 10000n
    const equalRes = evaluateSubscriptionSplitDraft({
      totalMinor: 10_000n,
      currency: "PLN",
      splitMode: "equal",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "", shareWeightText: "1" },
        { key: "p-2", partyId: null, partyAlias: "Tomek", exactText: "", shareWeightText: "1" },
      ],
    });
    expect(equalRes.canSubmit).toBe(true);
    expect(equalRes.errorCode).toBeNull();
    expect(equalRes.computed).not.toBeNull();
    const equalSharesSum = equalRes.computed!.shares.reduce(
      (acc, s) => acc + s.amountMinor,
      0n,
    );
    expect(equalRes.computed!.ownMinor + equalSharesSum).toBe(10_000n);
    expect(equalRes.computed!.shares).toHaveLength(2);

    // 2. Exact split: valid when participant sum <= totalMinor and ownerIncluded = true
    const exactValid = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "exact",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "5",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "20,00", shareWeightText: "1" },
        { key: "p-2", partyId: null, partyAlias: "Tomek", exactText: "15.50", shareWeightText: "1" },
      ],
    });
    expect(exactValid.canSubmit).toBe(true);
    expect(exactValid.errorCode).toBeNull();
    expect(exactValid.computed?.ownMinor).toBe(2_450n);
    expect(exactValid.computed?.receivableMinor).toBe(3_550n);
    expect(exactValid.computed?.shares.map((s) => s.amountMinor)).toEqual([
      2_000n,
      1_550n,
    ]);

    // 3. Exact split: disables submit when participant exact shares exceed subscription amount
    const exactExceeds = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "exact",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "40.00", shareWeightText: "1" },
        { key: "p-2", partyId: null, partyAlias: "Tomek", exactText: "25.00", shareWeightText: "1" },
      ],
    });
    expect(exactExceeds.canSubmit).toBe(false);
    expect(exactExceeds.errorCode).toBe("EXACT_SUM_EXCEEDS_TOTAL");
    expect(exactExceeds.computed).toBeNull();

    // 4. Exact split when ownerIncluded = false requires sum === totalMinor
    const exactShortWithoutOwner = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "exact",
      ownerIncluded: false,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "30.00", shareWeightText: "1" },
      ],
    });
    expect(exactShortWithoutOwner.canSubmit).toBe(false);
    expect(exactShortWithoutOwner.errorCode).toBe("EXACT_SUM_MISMATCH");

    // 5. Shares split: weighted allocation
    const sharesRes = evaluateSubscriptionSplitDraft({
      totalMinor: 10_000n,
      currency: "PLN",
      splitMode: "shares",
      ownerIncluded: true,
      ownerShareWeightText: "2",
      dueOffsetDaysText: "10",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "", shareWeightText: "1" },
        { key: "p-2", partyId: null, partyAlias: "Tomek", exactText: "", shareWeightText: "1" },
      ],
    });
    expect(sharesRes.canSubmit).toBe(true);
    expect(sharesRes.computed?.ownMinor).toBe(5_000n);
    expect(sharesRes.computed?.shares.map((s) => s.amountMinor)).toEqual([
      2_500n,
      2_500n,
    ]);

    // 6. Rejects duplicate participant aliases (case-insensitive) and partyId+alias collisions
    const dupRes = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "equal",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "", shareWeightText: "1" },
        { key: "p-2", partyId: null, partyAlias: "ala ", exactText: "", shareWeightText: "1" },
      ],
    });
    expect(dupRes.canSubmit).toBe(false);
    expect(dupRes.errorCode).toBe("DUPLICATE_PARTICIPANT");

    const dupIdAndAlias = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "equal",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        {
          key: "p-1",
          partyId: "11111111-1111-4111-8111-111111111111",
          partyAlias: "Ala",
          exactText: "",
          shareWeightText: "1",
        },
        { key: "p-2", partyId: null, partyAlias: "ala", exactText: "", shareWeightText: "1" },
      ],
    });
    expect(dupIdAndAlias.canSubmit).toBe(false);
    expect(dupIdAndAlias.errorCode).toBe("DUPLICATE_PARTICIPANT");

    // 7. Rejects invalid dueOffsetDays > 60
    const badOffset = evaluateSubscriptionSplitDraft({
      totalMinor: 6_000n,
      currency: "PLN",
      splitMode: "equal",
      ownerIncluded: true,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "61",
      participants: [
        { key: "p-1", partyId: null, partyAlias: "Ala", exactText: "", shareWeightText: "1" },
      ],
    });
    expect(badOffset.canSubmit).toBe(false);
    expect(badOffset.errorCode).toBe("INVALID_DUE_OFFSET_DAYS");
  });

  it("enforces strict CSP (zero inline styles / blob URLs), lazy-chunk isolation, viewer guards, and BLIK preference wiring", () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    const splitModalSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/SubscriptionSplitModal.tsx"),
      "utf8",
    );
    const reminderModalSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/components/ReminderComposerModal.tsx"),
      "utf8",
    );
    const subsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Subscriptions.tsx"),
      "utf8",
    );
    const loansSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/PersonalLoans.tsx"),
      "utf8",
    );
    const securitySrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Security.tsx"),
      "utf8",
    );
    const prefsClientSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/preferencesClient.ts"),
      "utf8",
    );

    // Lazy chunk isolation: modals MUST NOT be statically imported in main.tsx
    expect(mainSrc).not.toContain("SubscriptionSplitModal");
    expect(mainSrc).not.toContain("ReminderComposerModal");

    // Strict CSP: zero inline style attributes or blob: URLs in new components
    for (const [name, src] of [
      ["SubscriptionSplitModal.tsx", splitModalSrc],
      ["ReminderComposerModal.tsx", reminderModalSrc],
    ] as const) {
      expect(src, `${name} must not use inline style={{`).not.toContain("style={{");
      expect(src, `${name} must not use inline style="`).not.toContain('style="');
      expect(src, `${name} must not use blob: URLs`).not.toContain("blob:");
    }

    // ReminderComposerModal has all 4 channels + privacy note + inline BLIK save + echo-safe init + timer cleanup
    expect(reminderModalSrc).toContain("whatsappUrl");
    expect(reminderModalSrc).toContain("smsUrl");
    expect(reminderModalSrc).toContain("mailtoUrl");
    expect(reminderModalSrc).toContain('rel="noopener noreferrer"');
    expect(reminderModalSrc).toContain("clipboard");
    expect(reminderModalSrc).toContain("updateBlikPhonePreference");
    expect(reminderModalSrc).toContain("shouldInitializeReminderComposer");
    expect(reminderModalSrc).toContain("resolveReminderBadgeState");
    expect(reminderModalSrc).toContain("copyTimerRef");
    expect(reminderModalSrc).toContain("clearTimeout");
    expect(reminderModalSrc).not.toContain("[open, target, initialBlikPhone");

    // Subscriptions uses bulk splits fetch (no N+1), tracks splitsLoadError separately, guards write actions for viewers, and maps split accrual errors accurately
    expect(subsSrc).toContain("listSubscriptionSplits");
    expect(subsSrc).toContain("splitsLoadError");
    expect(subsSrc).toContain("subscriptions-splits-load-error");
    expect(subsSrc).toContain("SubscriptionSplitModal");
    expect(subsSrc).toContain("accrueSubscriptionSplit");
    expect(subsSrc).toContain("translateSplitAccrualError");
    expect(subsSrc).toContain('subscriptions.split.errors.moduleDisabled');
    expect(subsSrc).toContain("canWrite");
    expect(subsSrc).not.toContain("onOpenPersonalLoans");
    expect(mainSrc).not.toContain("onOpenPersonalLoans");

    // SubscriptionSplitModal fetches fresh split on open, shows error/retry instead of blank overwrite modal, and sends expectedRevision on save & delete (I8)
    expect(splitModalSrc).toContain("getSubscriptionSplit");
    expect(splitModalSrc).toContain("subscription-split-load-error");
    expect(splitModalSrc).toContain("subscription-split-retry-btn");
    expect(splitModalSrc).toContain("expectedRevision");
    expect(splitModalSrc).toContain("REVISION_CONFLICT");

    // I7: evaluateSubscriptionSplitDraft passes partyAlias for deterministic alias tie-breaking even when UUIDs sort inversely
    const aliasDraft = evaluateSubscriptionSplitDraft({
      totalMinor: 101n,
      currency: "PLN",
      splitMode: "equal",
      ownerIncluded: false,
      ownerShareWeightText: "1",
      dueOffsetDaysText: "7",
      participants: [
        {
          key: "row-z-high",
          partyId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          partyAlias: "Alice",
          exactText: "",
          shareWeightText: "1",
        },
        {
          key: "row-a-low",
          partyId: "00000000-0000-4000-8000-000000000001",
          partyAlias: "Bob",
          exactText: "",
          shareWeightText: "1",
        },
      ],
    });
    expect(aliasDraft.canSubmit).toBe(true);
    expect(aliasDraft.shareByRowKey["row-z-high"]).toBe(51n);
    expect(aliasDraft.shareByRowKey["row-a-low"]).toBe(50n);

    // PersonalLoans fetches reminders, shows banner, and renders 1-click remind button
    expect(loansSrc).toContain("listPersonalLoanReminders");
    expect(loansSrc).toContain("ReminderComposerModal");
    expect(loansSrc).toContain("personal-loans-reminders-banner");

    // Security preferences exposes per-user BLIK phone setting
    expect(securitySrc).toContain("blik-phone-input");
    expect(securitySrc).toContain("saveUserPreferences");
    expect(prefsClientSrc).toContain("blikPhone");
  });

  it("prevents inline BLIK save/clear echo from resetting reminder modal state and computes accurate overdue/undated badges", () => {
    // 1. Initialization guard: initializes on open and on claim switch, NEVER re-initializes on same claimId (e.g. parent initialBlikPhone echo)
    expect(
      shouldInitializeReminderComposer({
        open: true,
        targetClaimId: "claim-1",
        initializedClaimId: null,
      }),
    ).toBe(true);
    expect(
      shouldInitializeReminderComposer({
        open: true,
        targetClaimId: "claim-1",
        initializedClaimId: "claim-1",
      }),
    ).toBe(false);
    expect(
      shouldInitializeReminderComposer({
        open: true,
        targetClaimId: "claim-2",
        initializedClaimId: "claim-1",
      }),
    ).toBe(true);
    expect(
      shouldInitializeReminderComposer({
        open: false,
        targetClaimId: "claim-1",
        initializedClaimId: null,
      }),
    ).toBe(false);

    // 2. Inline BLIK save regenerates body WITH BLIK phone; clearing regenerates WITHOUT BLIK phone
    const savedState = buildReminderComposerState({
      partyAlias: "Kasia",
      openMinor: 2_500n,
      currency: "PLN",
      dueOn: "2026-06-01",
      today: "2026-06-10",
      label: "Netflix",
      blikPhone: "+48 501 234 567",
      locale: "pl",
    });
    expect(savedState.body).toContain("+48501234567");
    const clearedState = buildReminderComposerState({
      partyAlias: "Kasia",
      openMinor: 2_500n,
      currency: "PLN",
      dueOn: "2026-06-01",
      today: "2026-06-10",
      label: "Netflix",
      blikPhone: null,
      locale: "pl",
    });
    expect(clearedState.body).not.toContain("BLIK");
    expect(clearedState.body).not.toContain("+48501234567");

    // 3. Undated receivables omit the Upcoming badge completely
    expect(
      resolveReminderBadgeState({
        dueOn: null,
        today: "2026-06-10",
        overdueDays: 0,
      }),
    ).toEqual({ kind: "none" });

    // 4. Fallback overdue receivables (overdueDays: 0) compute exact calendar days overdue
    expect(
      resolveReminderBadgeState({
        dueOn: "2026-06-03",
        today: "2026-06-10",
        overdueDays: 0,
      }),
    ).toEqual({ kind: "overdue", overdueDays: 7 });

    // 5. Future due date renders upcoming badge; explicit overdueDays preserved
    expect(
      resolveReminderBadgeState({
        dueOn: "2026-06-15",
        today: "2026-06-10",
        overdueDays: 0,
      }),
    ).toEqual({ kind: "upcoming" });
    expect(
      resolveReminderBadgeState({
        dueOn: "2026-06-01",
        today: "2026-06-10",
        overdueDays: 9,
      }),
    ).toEqual({ kind: "overdue", overdueDays: 9 });
  });
});
