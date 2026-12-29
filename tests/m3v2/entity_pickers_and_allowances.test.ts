import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { convertAllowanceFormToPayload } from "../../apps/web/src/features/allowancesModel.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 7: Entity Pickers, Natural Allowances Inputs, Polish Copy & Raw-Code/UUID Purge", () => {
  it("replaces 'loterie FIFO' mistranslation in pl/portfolio.json with 'partie zakupu'", () => {
    const plPortfolio = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/locales/pl/portfolio.json"),
      "utf8",
    );
    expect(plPortfolio.toLowerCase()).not.toContain("loteri");
    expect(plPortfolio.toLowerCase()).toContain("parti");
  });

  it("replaces all 5 raw UUID inputs in Rental.tsx and Allowances.tsx with accessible entity pickers", () => {
    const rentalSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Rental.tsx"),
      "utf8",
    );
    expect(rentalSrc).not.toContain('placeholder="UUID"');
    expect(rentalSrc).not.toContain('placeholder="Optional UUID"');
    expect(rentalSrc).toContain("TransactionPicker");
    expect(rentalSrc).toContain("SplitPicker");

    const allowancesSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Allowances.tsx"),
      "utf8",
    );
    expect(allowancesSrc).toContain("TransactionPicker");
    expect(allowancesSrc).toContain("HouseholdMemberPicker");
    expect(allowancesSrc).not.toMatch(/<code[^>]*>\s*\{g\.guardianUserId\}\s*<\/code>/);
  });

  it("Review Focus #2: converts parent allowance currency + percentage inputs into exact minor units and bps", () => {
    const ok = convertAllowanceFormToPayload({
      amountText: "100,00",
      currency: "PLN",
      spendPct: "60",
      savePct: "30",
      sharePct: "10",
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.amountMinor).toBe("10000");
      expect(ok.spendBps).toBe(6000);
      expect(ok.saveBps).toBe(3000);
      expect(ok.shareBps).toBe(1000);
    }

    const badSum = convertAllowanceFormToPayload({
      amountText: "50.00",
      currency: "PLN",
      spendPct: "60",
      savePct: "30",
      sharePct: "5",
    });
    expect(badSum.ok).toBe(false);

    const badNeg = convertAllowanceFormToPayload({
      amountText: "-25,00",
      currency: "PLN",
      spendPct: "100",
      savePct: "0",
      sharePct: "0",
    });
    expect(badNeg.ok).toBe(false);
  });

  it("eliminates raw ERR badges, raw warning codes, and visible UUID slices in Retirement, Oki, Assistant, and Dashboard", () => {
    const retirementSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Retirement.tsx"),
      "utf8",
    );
    expect(retirementSrc).not.toContain("person.personId.slice(0, 8)");
    expect(retirementSrc).toContain("presentIssue");

    const okiSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Oki.tsx"),
      "utf8",
    );
    expect(okiSrc).not.toContain("account.taxpayerId.slice(0, 8)");

    const assistantSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Assistant.tsx"),
      "utf8",
    );
    expect(assistantSrc).not.toMatch(/\{proposal\.budgetProposal\.categoryId\}/);

    const dashboardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Dashboard.tsx"),
      "utf8",
    );
    expect(dashboardSrc).not.toMatch(/>\s*ERR\s*</);
  });
});
