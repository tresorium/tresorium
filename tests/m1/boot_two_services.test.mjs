import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createComposeHarness } from "../compose.mjs";

test("boot_two_services: defines only app and postgres, serves /health/ready, and preserves Postgres data across restart", async () => {
  const harness = await createComposeHarness();
  const marker = `marker-${crypto.randomBytes(8).toString("hex")}`;

  try {
    await fs.access(path.join(harness.repoRoot, "package.json"));

    const services = await harness.services();
    assert.deepEqual([...services].sort(), ["app", "postgres"]);

    const composeConfig = await harness.configJson();
    assert.equal(
      composeConfig.services.postgres.ports?.length ?? 0,
      0,
      "PostgreSQL service must not publish host ports",
    );

    await harness.up({ build: true, wait: true });

    const { stdout: uidOutput } = await harness.compose([
      "exec",
      "-T",
      "app",
      "id",
      "-u",
    ]);
    assert.notEqual(
      uidOutput.trim(),
      "0",
      "App container must run as a non-root user",
    );

    await harness.compose([
      "exec",
      "-T",
      "app",
      "test",
      "-w",
      "/var/lib/tresorium/documents",
    ]);

    for (const roPath of ["/app", "/app/api", "/app/web/dist"]) {
      await harness.compose([
        "exec",
        "-T",
        "app",
        "sh",
        "-c",
        `test ! -w "${roPath}"`,
      ]);
    }

    const ready = await harness.waitForReady();
    assert.equal(ready.status, 200);
    const readyBody = await ready.json();
    assert.equal(readyBody.status, "ready");
    assert.equal(readyBody.database, "ok");

    const spaRes = await fetch(`${harness.baseUrl}/`);
    assert.equal(spaRes.status, 200);
    const spaHtml = await spaRes.text();
    assert.match(spaHtml, /Tresorium/i);

    const manifestRes = await fetch(`${harness.baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifestBody = await manifestRes.json();
    assert.equal(manifestBody.name, "Tresorium");

    // Unauthenticated API access must fail closed with 401
    const unauthOpenApiRes = await fetch(`${harness.baseUrl}/api/v1/openapi.json`);
    assert.equal(unauthOpenApiRes.status, 401);

    const maxMigrationVersion = await harness.psql(
      `SELECT MAX(version)::text FROM public.schema_migrations;`,
    );
    assert.equal(Number(maxMigrationVersion), 60);

    await harness.psql(
      `CREATE TABLE IF NOT EXISTS _tresorium_boot_marker (id TEXT PRIMARY KEY);
       INSERT INTO _tresorium_boot_marker (id) VALUES ('${marker}') ON CONFLICT DO NOTHING;`,
    );

    await harness.down({ volumes: false });
    await harness.up({ build: false, wait: true });

    const readyAfterRestart = await harness.waitForReady();
    assert.equal(readyAfterRestart.status, 200);
    const readyAfterRestartBody = await readyAfterRestart.json();
    assert.equal(readyAfterRestartBody.status, "ready");
    assert.equal(readyAfterRestartBody.database, "ok");

    const persisted = await harness.psql(
      `SELECT id FROM _tresorium_boot_marker WHERE id = '${marker}';`,
    );
    assert.equal(persisted, marker);
  } finally {
    await harness.cleanup();
  }
});
