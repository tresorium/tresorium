import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["@tresorium/source"],
  },
  ssr: {
    resolve: {
      conditions: ["@tresorium/source"],
    },
  },
  test: {
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [
      "tests/m*/**/*.test.ts",
      "tests/rls/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
    ],
    exclude: [
      ...configDefaults.exclude,
      "**/*.test.mjs",
      "**/*.spec.ts",
      "**/*.e2e.ts",
    ],
  },
});
