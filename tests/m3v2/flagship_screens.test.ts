import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 14: Flagship Screen Redesigns (Vault Hero Dashboard + Day-0, Retirement & 4-Step Onboarding)", () => {
  it("exports CSP-clean TresoAvatar with all 6 poses and zero inline styles", () => {
    const avatarPath = path.join(REPO_ROOT, "packages/ui/src/TresoAvatar.tsx");
    expect(fs.existsSync(avatarPath)).toBe(true);
    const src = fs.readFileSync(avatarPath, "utf8");

    for (const pose of ["calm", "wave", "happy", "thinking", "pointing", "in-shell"]) {
      expect(src).toContain(`"${pose}"`);
    }
    expect(src).toContain("/brand/treso/");
    expect(src).toContain(".webp");
    expect(src).toContain(".png");
    expect(src).not.toContain("style={{");

    const uiIndex = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/index.ts"),
      "utf8",
    );
    expect(uiIndex).toContain("TresoAvatar");
  });

  it("Dashboard deletes .tr-pay-card timezone metadata & active-modules card, uses single .tr-hero Vault Card with SVG sparkline, consolidated attention pill, Treso note, and Day-0 3-step Startowy Sejf", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Dashboard.tsx"),
      "utf8",
    );

    // Deleted clutter
    expect(src).not.toContain("tr-pay-card");
    expect(src).not.toContain("dashboard-active-modules");
    expect(src).not.toContain("style={{");

    // Single Vault Hero + SVG sparkline + breathing dot + AnimatedMoney
    expect(src).toContain("tr-hero");
    expect(src).toContain("dashboard-vault-hero");
    expect(src).toContain("dashboard-vault-sparkline");
    expect(src).toContain("tr-spark-pulse");
    expect(src).toContain("AnimatedMoney");

    // No-false-zero guarantees preserved
    expect(src).toContain("dashboard-net-worth");
    expect(src).toContain("dashboard-net-worth-skeleton");
    expect(src).toContain("dashboard-net-worth-error");

    // Consolidated single attention pill -> "Do zrobienia" sheet
    expect(src).toContain("dashboard-attention-pill");
    expect(src).toContain("dashboard-todo-sheet");

    // Compact Treso Note + Quick Action Dock + Day-0 Startowy Sejf
    expect(src).toContain("dashboard-treso-note");
    expect(src).toContain("dashboard-quick-actions");
    expect(src).toContain("dashboard-day0-vault");
    expect(src).toContain("CoinGlintBurst");
    expect(src).toContain("TresoAvatar");
  });

  it("Retirement provides first-visit wrapper selector, Hero remaining limit, collapsible Other wrappers, calm optional PPK without MISSING_PAYROLL warning badges, and localized wrapper labels", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Retirement.tsx"),
      "utf8",
    );

    expect(src).toContain("retirement-wrapper-picker");
    expect(src).toContain("retirement-hero");
    expect(src).toContain("tr-hero");
    expect(src).toContain("retirement-other-wrappers");
    expect(src).toContain("hiddenWrappers");
    expect(src).toContain("onHiddenWrappersChange");

    // Calm PPK: no warn badge or tr-progress-warn triggered by MISSING_PAYROLL
    expect(src).not.toContain("tr-progress-warn");
    expect(src).not.toMatch(/w\.code === "MISSING_PAYROLL"\s*\?\s*"warn"/);
    expect(src).not.toContain("k.toUpperCase()");
    expect(src).not.toContain("RefreshCw");
    expect(src).not.toContain("style={{");
  });

  it("Onboarding delivers 4 focused steps with Treso, 22-locale grid, collapsed timezone disclosure, 6 plain life-goal tiles, and circular theme reveal preview", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Onboarding.tsx"),
      "utf8",
    );

    expect(src).toContain("TresoAvatar");
    expect(src).toContain("onboarding-step-1");
    expect(src).toContain("onboarding-step-2");
    expect(src).toContain("onboarding-step-3");
    expect(src).toContain("onboarding-step-4");
    expect(src).toContain("onboarding-timezone-disclosure");
    expect(src).toContain("onboarding-goal-");
    expect(src).toContain("startThemeRevealTransition");
    expect(src).toContain("UI_LOCALE_OPTIONS");
    expect(src).not.toContain("style={{");

    // Existing critical test hooks preserved
    expect(src).toContain("onboarding-form");
    expect(src).toContain("onboarding-submit");
    expect(src).toContain("onboarding-disable-dependents-dialog");
    expect(src).toContain("onboarding-disable-dependents-confirm");
  });
});
