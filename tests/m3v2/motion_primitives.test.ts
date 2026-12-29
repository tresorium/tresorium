import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  shouldAnimateMoneyRollup,
  startRouteViewTransition,
  startThemeRevealTransition,
  TR_SPRING,
} from "../../packages/ui/src/motionLogic.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 13: Disciplined Motion System, BigInt-Safe Roll-Up & View Transitions", () => {
  it("Review Focus #2: skips numeric roll-up when |minor| > Number.MAX_SAFE_INTEGER, unchanged, or motion reduced/off", () => {
    const safeMax = BigInt(Number.MAX_SAFE_INTEGER);
    const overSafe = safeMax + 1n;
    const underSafe = -safeMax - 1n;

    // Normal change under full motion animates
    expect(shouldAnimateMoneyRollup(10000n, 25000n, "full", false)).toBe(true);
    expect(shouldAnimateMoneyRollup(null, 25000n, "full", false)).toBe(true);

    // Unchanged refetch MUST NOT animate
    expect(shouldAnimateMoneyRollup(25000n, 25000n, "full", false)).toBe(false);

    // BigInt beyond MAX_SAFE_INTEGER MUST skip float roll-up and render exact formatMoney(BigInt)
    expect(shouldAnimateMoneyRollup(0n, overSafe, "full", false)).toBe(false);
    expect(shouldAnimateMoneyRollup(0n, underSafe, "full", false)).toBe(false);
    expect(shouldAnimateMoneyRollup(overSafe, 100n, "full", false)).toBe(false);

    // Reduced / Off / OS prefers-reduced-motion MUST skip roll-up
    expect(shouldAnimateMoneyRollup(0n, 25000n, "reduced", false)).toBe(false);
    expect(shouldAnimateMoneyRollup(0n, 25000n, "off", false)).toBe(false);
    expect(shouldAnimateMoneyRollup(0n, 25000n, "full", true)).toBe(false);
  });

  it("exposes snappy, soft, and joy spring presets and wraps motion with CSP nonce + strict LazyMotion", () => {
    expect(TR_SPRING.snappy.type).toBe("spring");
    expect(TR_SPRING.soft.type).toBe("spring");
    expect(TR_SPRING.joy.type).toBe("spring");

    const motionTsx = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/motion.tsx"),
      "utf8",
    );
    expect(motionTsx).toContain("MotionConfig");
    expect(motionTsx).toContain("nonce={getCspNonce()}");
    expect(motionTsx).toContain("LazyMotion");
    expect(motionTsx).toContain("strict");
    expect(motionTsx).toContain("AnimatedMoney");
    expect(motionTsx).toContain("DelayedSkeleton");
    expect(motionTsx).toContain("CoinGlintBurst");
    // Zero inline style="..." HTML attributes (strict CSP compliance)
    expect(motionTsx).not.toMatch(/style=\{\{/);

    const motionFeaturesTs = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/motion-features.ts"),
      "utf8",
    );
    expect(motionFeaturesTs).toContain("domMax");
  });

  it("skips View Transitions cleanly when motionMode is reduced/off or startViewTransition is unavailable", () => {
    const apply = vi.fn();
    startThemeRevealTransition(null, apply, "reduced");
    expect(apply).toHaveBeenCalledTimes(1);

    const apply2 = vi.fn();
    startThemeRevealTransition(null, apply2, "off");
    expect(apply2).toHaveBeenCalledTimes(1);

    const apply3 = vi.fn();
    startRouteViewTransition(apply3, "full");
    expect(apply3).toHaveBeenCalledTimes(1);
  });

  it("wires MotionProvider, NavActivePill, DelayedSkeleton, and theme reveal in main.tsx", () => {
    const mainTsx = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    expect(mainTsx).toContain("MotionProvider");
    expect(mainTsx).toContain("NavActivePill");
    expect(mainTsx).toContain("DelayedSkeleton");
    expect(mainTsx).toContain("startThemeRevealTransition");
  });
});
