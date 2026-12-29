import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("Task 5: CSS Token Debt, Scroll-Jank Removal, Dark Mode Deduplication & Self-Hosted Variable Fonts", () => {
  const tokensCss = () =>
    fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
      "utf8",
    );

  it("defines full radius hierarchy and missing semantic token aliases", () => {
    const css = tokensCss();
    for (const token of [
      "--tr-radius-xs:",
      "--tr-radius-sm:",
      "--tr-radius-md:",
      "--tr-radius:",
      "--tr-radius-lg:",
      "--tr-radius-xl:",
      "--tr-warning:",
      "--tr-positive:",
      "--tr-bg-subtle:",
    ]) {
      expect(css, `Missing CSS token ${token}`).toContain(token);
    }
  });

  it("eliminates scroll-jank anti-patterns and duplicated prefers-color-scheme dark blocks", () => {
    const css = tokensCss();
    expect(css).not.toContain("background-attachment: fixed");
    expect(css).not.toMatch(/\[data-theme="cobalt"\]\s*\.tr-card/);
    expect(css).not.toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("body::before");
    expect(css).toContain("body::after");
    expect(css).toContain(".tr-meter-fill");
  });

  it("fixes all 6 white-on-white text-[var(--tr-accent-fg)] misuses in Assistant.tsx", () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Assistant.tsx"),
      "utf8",
    );
    expect(src).not.toContain("text-[var(--tr-accent-fg)]");
  });

  it("Review Focus #3: self-hosts 5 variable fonts with metric-matched fallbacks, keeps CJK/Devanagari on system stacks, and stays <= 120 KiB Latin first view", () => {
    const css = tokensCss();
    expect(css).toContain("Jakarta Fallback");
    expect(css).toContain("Inter Fallback");
    expect(css).toContain("DM Sans Fallback");
    expect(css).toContain("Newsreader Fallback");
    expect(css).toContain("html:lang(zh-CN)");
    expect(css).toContain("html:lang(hi)");

    const indexCss = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/index.css"),
      "utf8",
    );
    expect(indexCss).toContain("@fontsource-variable/plus-jakarta-sans");
    expect(indexCss).toContain("@fontsource-variable/inter");
    expect(indexCss).toContain("@fontsource-variable/dm-sans");
    expect(indexCss).toContain("@fontsource-variable/newsreader");
    expect(indexCss).toContain("@fontsource-variable/jetbrains-mono");

    const assetsDir = path.join(REPO_ROOT, "apps/web/dist/assets");
    const fontFiles = fs
      .readdirSync(assetsDir)
      .filter((f) => f.endsWith(".woff2"));
    expect(fontFiles.length).toBeGreaterThan(0);

    // Default Emerald Neo theme first-view Latin font bytes (plus-jakarta-sans latin subset)
    const defaultLatinFonts = fontFiles.filter(
      (f) => f.includes("plus-jakarta-sans") && f.includes("latin") && !f.includes("ext"),
    );
    expect(defaultLatinFonts.length).toBeGreaterThan(0);
    const totalLatinBytes = defaultLatinFonts.reduce(
      (sum, f) => sum + fs.statSync(path.join(assetsDir, f)).size,
      0,
    );
    expect(totalLatinBytes).toBeLessThanOrEqual(120 * 1024);

    // CSP invariant (`font-src 'self'`): Vite must NEVER base64-inline .woff2 subsets into CSS
    const cssFiles = fs
      .readdirSync(assetsDir)
      .filter((f) => f.endsWith(".css"));
    expect(cssFiles.length).toBeGreaterThan(0);
    for (const cssFile of cssFiles) {
      const builtCss = fs.readFileSync(path.join(assetsDir, cssFile), "utf8");
      expect(
        builtCss,
        `Built CSS ${cssFile} must not inline data: font URIs (violates CSP font-src 'self')`,
      ).not.toMatch(/data:(?:font\/|application\/font)/i);
    }
  });
});
