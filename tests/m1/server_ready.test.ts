import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAuthRuntime } from "../../apps/api/src/auth.js";
import { buildServer, createPgPool } from "../../apps/api/src/server.js";
import { createKeyring } from "../../apps/api/src/vault.js";

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("Tresorium API server readiness and static SPA", () => {
  it("returns 200 on GET /health/ready when database check passes", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: {
        query: async () => ({ rows: [{ "?column?": 1 }] }),
      },
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: "ready",
        database: "ok",
      });
    } finally {
      await app.close();
    }
  });

  it("returns 503 on GET /health/ready when database check fails", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      pool: {
        query: async () => {
          throw new Error("connection refused");
        },
      },
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: "not_ready",
        database: "unreachable",
      });
    } finally {
      await app.close();
    }
  });

  it("returns 503 on GET /health/ready when database is not configured", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      databaseUrl: "",
    });

    try {
      const response = await app.inject({
        method: "GET",
        url: "/health/ready",
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: "not_ready",
        database: "not_configured",
      });
    } finally {
      await app.close();
    }
  });

  it("fails fast when explicit *_FILE env vars point to missing or empty files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-sec-"));
    const emptyFile = path.join(tmpDir, "empty_secret");
    const missingFile = path.join(tmpDir, "does_not_exist");
    await fs.writeFile(emptyFile, "   \n", "utf8");

    try {
      await withEnv(
        {
          DATABASE_URL: undefined,
          DATABASE_URL_FILE: missingFile,
          PGHOST: undefined,
          PGPASSWORD: undefined,
          POSTGRES_PASSWORD_FILE: undefined,
          PGPASSWORD_FILE: undefined,
        },
        async () => {
          await expect(
            buildServer({ logger: false, staticDir: false }),
          ).rejects.toThrow(/DATABASE_URL_FILE/);
        },
      );

      await withEnv(
        {
          DATABASE_URL: undefined,
          DATABASE_URL_FILE: emptyFile,
          PGHOST: undefined,
          PGPASSWORD: undefined,
          POSTGRES_PASSWORD_FILE: undefined,
          PGPASSWORD_FILE: undefined,
        },
        async () => {
          await expect(
            buildServer({ logger: false, staticDir: false }),
          ).rejects.toThrow(/DATABASE_URL_FILE/);
        },
      );

      await withEnv(
        {
          DATABASE_URL: undefined,
          DATABASE_URL_FILE: undefined,
          PGHOST: "127.0.0.1",
          PGPASSWORD: undefined,
          POSTGRES_PASSWORD_FILE: missingFile,
          PGPASSWORD_FILE: undefined,
        },
        async () => {
          await expect(
            buildServer({ logger: false, staticDir: false }),
          ).rejects.toThrow(/POSTGRES_PASSWORD_FILE/);
        },
      );

      await withEnv(
        {
          DATABASE_URL: undefined,
          DATABASE_URL_FILE: undefined,
          PGHOST: "127.0.0.1",
          PGPASSWORD: undefined,
          POSTGRES_PASSWORD_FILE: undefined,
          PGPASSWORD_FILE: emptyFile,
        },
        async () => {
          await expect(
            buildServer({ logger: false, staticDir: false }),
          ).rejects.toThrow(/PGPASSWORD_FILE/);
        },
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("attaches an error listener to owned pg.Pool so idle backend errors do not crash the process", async () => {
    let ownedPool: ReturnType<typeof createPgPool> | undefined;
    const app = await buildServer({
      logger: false,
      staticDir: false,
      databaseUrl: "postgresql://127.0.0.1:5432/tresorium",
      poolFactory: (config) => {
        ownedPool = createPgPool(config);
        return ownedPool;
      },
    });

    try {
      expect(ownedPool).toBeDefined();
      expect(ownedPool?.listenerCount("error")).toBeGreaterThan(0);
      expect(() => {
        ownedPool?.emit(
          "error",
          new Error("terminating connection due to administrator command"),
        );
      }).not.toThrow();
    } finally {
      await app.close();
    }
  });

  it("serves static SPA index.html and returns 404 JSON for unknown API routes", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-spa-"));
    await fs.writeFile(
      path.join(tmpDir, "index.html"),
      "<!doctype html><html><body>Tresorium SPA</body></html>",
      "utf8",
    );

    const app = await buildServer({
      logger: false,
      staticDir: tmpDir,
      databaseUrl: "",
    });

    try {
      const rootRes = await app.inject({ method: "GET", url: "/" });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.body).toContain("Tresorium SPA");

      const spaRouteRes = await app.inject({ method: "GET", url: "/accounts" });
      expect(spaRouteRes.statusCode).toBe(200);
      expect(spaRouteRes.body).toContain("Tresorium SPA");

      const missingApiRes = await app.inject({
        method: "GET",
        url: "/api/does-not-exist",
      });
      expect(missingApiRes.statusCode).toBe(404);
      expect(missingApiRes.json()).toEqual({ error: "Not Found" });
    } finally {
      await app.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not allow empty PGPASSWORD='' to shadow POSTGRES_PASSWORD_FILE and closes ownedPool if buildServer fails", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tresorium-pgpw-"));
    const pwFile = path.join(tmpDir, "pg_password");
    await fs.writeFile(pwFile, "file-secret-pw\n", "utf8");

    try {
      let seenPassword: unknown;
      await withEnv(
        {
          DATABASE_URL: undefined,
          DATABASE_URL_FILE: undefined,
          PGHOST: "127.0.0.1",
          PGPASSWORD: "",
          POSTGRES_PASSWORD_FILE: pwFile,
          PGPASSWORD_FILE: undefined,
        },
        async () => {
          const app = await buildServer({
            logger: false,
            staticDir: false,
            authOptions: false,
            poolFactory: (config) => {
              seenPassword = config.password;
              return createPgPool(config);
            },
          });
          await app.close();
        },
      );
      expect(seenPassword).toBe("file-secret-pw");

      // Startup failure after ownedPool creation must still call ownedPool.end()
      let ended = false;
      await expect(
        buildServer({
          logger: false,
          staticDir: false,
          databaseUrl: "postgresql://127.0.0.1:5432/tresorium",
          poolFactory: (config) => {
            const p = createPgPool(config);
            const origEnd = p.end.bind(p);
            p.end = async () => {
              ended = true;
              return origEnd();
            };
            return p;
          },
          // Force createAuthRuntime to throw with invalid baseURL
          authOptions: {
            baseURL: "not-a-valid-url",
          },
        }),
      ).rejects.toThrow();
      expect(ended).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("trusts both localhost and 127.0.0.1 in default loopback mode when TRESORIUM_BASE_URL is empty, while keeping explicit baseURL strict", async () => {
    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
    const dummyPool = createPgPool({
      connectionString: "postgresql://127.0.0.1:5432/tresorium",
    });

    try {
      await withEnv(
        {
          PORT: "3000",
          BETTER_AUTH_URL: undefined,
          TRESORIUM_BASE_URL: "",
          TRESORIUM_TRUSTED_ORIGINS: "",
          TRESORIUM_RP_ID: "",
        },
        async () => {
          const loopbackAuth = createAuthRuntime({
            authPool: dummyPool,
            keyring,
            secret: "a".repeat(64),
          });
          try {
            expect(loopbackAuth.trustedOrigins.has("http://localhost:3000")).toBe(
              true,
            );
            expect(loopbackAuth.trustedOrigins.has("http://127.0.0.1:3000")).toBe(
              true,
            );
            expect(loopbackAuth.rpID).toBe("localhost");
          } finally {
            await loopbackAuth.close();
          }
        },
      );

      await withEnv(
        {
          PORT: "3000",
          BETTER_AUTH_URL: undefined,
          TRESORIUM_BASE_URL: "https://finance.example.com",
          TRESORIUM_TRUSTED_ORIGINS: "",
          TRESORIUM_RP_ID: "",
        },
        async () => {
          const explicitAuth = createAuthRuntime({
            authPool: dummyPool,
            keyring,
            secret: "a".repeat(64),
          });
          try {
            expect([...explicitAuth.trustedOrigins]).toEqual([
              "https://finance.example.com",
            ]);
            expect(explicitAuth.trustedOrigins.has("http://127.0.0.1:3000")).toBe(
              false,
            );
            expect(explicitAuth.rpID).toBe("finance.example.com");
          } finally {
            await explicitAuth.close();
          }
        },
      );
    } finally {
      await dummyPool.end();
    }
  });
});
