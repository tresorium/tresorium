import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  evaluateEmergencyVaultReviewForScope,
  saveVaultItem,
} from "../../apps/api/src/emergency.js";
import { validateEmergencyBundleImportJson } from "../../apps/api/src/restore.js";
import { exportAll, EXPORT_EXCLUDED_TABLES } from "../../apps/api/src/export.js";
import { buildServer } from "../../apps/api/src/server.js";
import { createKeyring, type KekKeyring, seal } from "../../apps/api/src/vault.js";
import {
  ApiErrorSchema,
  EmergencyVaultItemResponseSchema,
  EmergencyVaultListResponseSchema,
} from "../../packages/contracts/src/http.js";
import {
  EMERGENCY_SECTIONS,
  RELEASED_MODULES,
  VAULT_SECRET_DETECTION_LIMITATION_NOTE,
  ValidationError,
  type VaultItem,
  validateVaultItem,
} from "../../packages/core/src/index.js";
import {
  getExpectedMigrationVersions,
  migrate,
  withScope,
} from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const ORIGIN = "http://localhost:3490";
const RP_ID = "localhost";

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

const VALID_BASE_ITEM: VaultItem = {
  section: "banks",
  label: "mBank joint checking",
  contact: "Branch helpline +48 42 630 08 00",
  instruction: "Present death certificate and account agreement at branch",
  last4: "0042",
  location: "Home binder shelf 2",
  publicAddress: null,
};

// Strictly synthetic non-production test secrets
const FORBIDDEN_SYNTHETIC_CASES: ReadonlyArray<{
  readonly name: string;
  readonly payload: Record<string, unknown>;
  readonly secretSnippet: string;
}> = [
  {
    name: "password in instruction",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Bank password: Synthetic-Not-Real-Pass!99",
    },
    secretSnippet: "Synthetic-Not-Real-Pass!99",
  },
  {
    name: "Polish haslo with zero-width obfuscation",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Has\u200Bło do konta: TestHaslo9876",
    },
    secretSnippet: "TestHaslo9876",
  },
  {
    name: "bank login in contact",
    payload: {
      ...VALID_BASE_ITEM,
      contact: "Bank login: 99887766",
    },
    secretSnippet: "99887766",
  },
  {
    name: "PIN in instruction",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Card PIN 4829 for ATM access",
    },
    secretSnippet: "4829",
  },
  {
    name: "fullwidth Unicode PIN",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Kod PIN: ４８２９",
    },
    secretSnippet: "4829",
  },
  {
    name: "full card PAN (16 digits)",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Card 4532-0151-1283-0366 kept in wallet",
    },
    secretSnippet: "4532-0151-1283-0366",
  },
  {
    name: "card CVV",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Use security code CVV 739",
    },
    secretSnippet: "739",
  },
  {
    name: "recovery codes",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "Recovery codes: ABCD-1234-EFGH-5678",
    },
    secretSnippet: "ABCD-1234-EFGH-5678",
  },
  {
    name: "2FA TOTP secret URI",
    payload: {
      ...VALID_BASE_ITEM,
      instruction:
        "otpauth://totp/Bank:user?secret=JBSWY3DPEHPK3PXP&issuer=Bank",
    },
    secretSnippet: "JBSWY3DPEHPK3PXP",
  },
  {
    name: "2FA labeled secret",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "2FA secret: JBSWY3DPEHPK3PXP",
    },
    secretSnippet: "JBSWY3DPEHPK3PXP",
  },
  {
    name: "API token (Tresorium PAT)",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "trs_pat_syntheticToken1234567890abcdef",
    },
    secretSnippet: "trs_pat_syntheticToken1234567890abcdef",
  },
  {
    name: "API token (GitHub / Stripe / Bearer)",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: `api_key=${["sk", "live", "synthetic00000000000000000000"].join("_")}`,
    },
    secretSnippet: ["sk", "live", "synthetic00000000000000000000"].join("_"),
  },
  {
    name: "crypto WIF private key",
    payload: {
      ...VALID_BASE_ITEM,
      section: "crypto",
      publicAddress: "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
    },
    secretSnippet: "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ",
  },
  {
    name: "age private key",
    payload: {
      ...VALID_BASE_ITEM,
      instruction:
        "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ",
    },
    secretSnippet: "AGE-SECRET-KEY-1",
  },
  {
    name: "PEM private key",
    payload: {
      ...VALID_BASE_ITEM,
      instruction: "-----BEGIN PRIVATE KEY----- MIIEvAIBADANBg",
    },
    secretSnippet: "MIIEvAIBADANBg",
  },
  {
    name: "12-word BIP-39 seed phrase",
    payload: {
      ...VALID_BASE_ITEM,
      section: "crypto",
      instruction:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    },
    secretSnippet: "abandon abandon",
  },
  {
    name: "unknown top-level field",
    payload: {
      ...VALID_BASE_ITEM,
      rawNotes: "Arbitrary unstructured note",
    },
    secretSnippet: "Arbitrary unstructured note",
  },
  {
    name: "forbidden key name (password)",
    payload: {
      ...VALID_BASE_ITEM,
      password: "not-allowed-field-value",
    },
    secretSnippet: "not-allowed-field-value",
  },
  {
    name: "invalid unvalidated crypto public address",
    payload: {
      ...VALID_BASE_ITEM,
      section: "crypto",
      publicAddress: "not-a-valid-blockchain-address",
    },
    secretSnippet: "not-a-valid-blockchain-address",
  },
];

describe("M3v2-50 · Emergency Vault controlled fields & secret blocking", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let appPool: TestPgPool;
  let keyring: KekKeyring;

  beforeAll(async () => {
    db = await createTestDatabase();
    const { appliedVersions } = await migrate({
      connectionString: db.connectionString,
    });
    expect(appliedVersions).toEqual(await getExpectedMigrationVersions());
    expect(appliedVersions).toContain(56);

    adminPool = db.createPool(db.connectionString);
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

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await db?.cleanup();
  }, 60_000);

  async function signUp(
    app: Awaited<ReturnType<typeof buildServer>>,
    label: string,
  ) {
    const email = `${label}-${crypto.randomUUID().slice(0, 8)}@tresorium.test`;
    const password = `StrongPass-${crypto.randomUUID().slice(0, 8)}!1`;
    const jar = new CookieJar();

    const signUpRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
      },
      payload: {
        name: `User ${label}`,
        email,
        password,
      },
    });
    expect(signUpRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(signUpRes.headers));

    const body = signUpRes.json() as { user: { id: string } };
    const userId = body.user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: {
        origin: ORIGIN,
        cookie: jar.header(),
      },
    });
    expect(csrfRes.statusCode).toBe(200);
    jar.absorb(extractSetCookies(csrfRes.headers));
    const { csrfToken } = csrfRes.json() as { csrfToken: string };

    const wsRes = await adminPool.query<{ id: string }>(
      `SELECT id FROM public.workspaces WHERE personal_owner_user_id = $1::uuid`,
      [userId],
    );
    const workspaceId = wsRes.rows[0]!.id;

    const scopesRes = await adminPool.query<{
      id: string;
      visibility: "private" | "shared";
      owner_user_id: string;
    }>(
      `SELECT id, visibility, owner_user_id
       FROM public.scopes
       WHERE workspace_id = $1::uuid`,
      [workspaceId],
    );
    const privateScope = scopesRes.rows.find(
      (r) => r.visibility === "private" && r.owner_user_id === userId,
    )!;
    const sharedScope = scopesRes.rows.find((r) => r.visibility === "shared")!;

    return {
      userId,
      workspaceId,
      email,
      password,
      jar,
      csrfToken,
      privateScope: {
        workspace_id: workspaceId,
        scope_id: privateScope.id,
        owner_user_id: privateScope.owner_user_id,
        visibility: "private" as const,
      },
      sharedScope: {
        workspace_id: workspaceId,
        scope_id: sharedScope.id,
        owner_user_id: sharedScope.owner_user_id,
        visibility: "shared" as const,
      },
    };
  }

  it("validates closed §7.2 sections, allows last4 and network-validated publicAddress, and rejects every forbidden secret or unknown field with 422", () => {
    expect(RELEASED_MODULES.has("emergency_vault")).toBe(true);
    expect(EMERGENCY_SECTIONS).toEqual([
      "banks",
      "brokers",
      "bonds",
      "crypto",
      "metals",
      "real_estate",
      "vehicles",
      "loans",
      "policies",
      "business",
      "instructions",
    ]);
    expect(VAULT_SECRET_DETECTION_LIMITATION_NOTE.length).toBeGreaterThan(40);

    // Valid bank item with 4-digit last4 allowed
    const bankItem = validateVaultItem(VALID_BASE_ITEM);
    expect(bankItem).toEqual(VALID_BASE_ITEM);

    // Valid crypto item with network-validated Ethereum and Bitcoin public addresses
    const ethItem = validateVaultItem({
      section: "crypto",
      label: "Hardware wallet ETH",
      contact: null,
      instruction: "Hardware device stored in safe",
      last4: null,
      location: "Home safe",
      publicAddress: "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
    });
    expect(ethItem.publicAddress).toBe(
      "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
    );

    const btcItem = validateVaultItem({
      section: "crypto",
      label: "Cold storage BTC",
      contact: null,
      instruction: "Metal backup plate in bank deposit box",
      last4: null,
      location: "Deposit box",
      publicAddress: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    });
    expect(btcItem.publicAddress).toBe(
      "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    );

    // Rejects unknown section and descriptions > 240 chars
    expect(() =>
      validateVaultItem({ ...VALID_BASE_ITEM, section: "passwords" }),
    ).toThrow(ValidationError);
    expect(() =>
      validateVaultItem({
        ...VALID_BASE_ITEM,
        instruction: "x".repeat(241),
      }),
    ).toThrow(ValidationError);
    expect(() =>
      validateVaultItem({ ...VALID_BASE_ITEM, last4: "12345" }),
    ).toThrow(ValidationError);

    for (const tc of FORBIDDEN_SYNTHETIC_CASES) {
      let caught: unknown;
      try {
        validateVaultItem(tc.payload);
      } catch (err) {
        caught = err;
      }
      expect(caught, `Case should fail validation: ${tc.name}`).toBeInstanceOf(
        ValidationError,
      );
      const err = caught as ValidationError;
      expect(err.statusCode).toBe(422);
      // Never echo rejected secret back in error message or serialized details
      expect(err.message).not.toContain(tc.secretSnippet);
      expect(JSON.stringify(err.details ?? {})).not.toContain(tc.secretSnippet);
    }
  });

  it("blocks forbidden vault fields with 422 and 0 writes on POST/PATCH/export, enforces session-only & opt-in, isolates private rows (404), and excludes envelopes from ZIP", async () => {
    const app = await buildServer({
      logger: false,
      staticDir: false,
      verifyMigrations: false,
      scopePool: appPool,
      keyring,
      authOptions: {
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        rpID: RP_ID,
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
      },
      rateLimit: false,
    });

    try {
      const ownerA = await signUp(app, "vault-owner-a");
      const partnerB = await signUp(app, "vault-partner-b");

      // Add partner B as member of owner A's workspace with own private scope
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'member', 'active')`,
        [ownerA.workspaceId, partnerB.userId],
      );
      const bPrivScopeRow = await adminPool.query<{ id: string }>(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'private')
         RETURNING id`,
        [ownerA.workspaceId, partnerB.userId],
      );
      const partnerBPrivateScope = {
        workspace_id: ownerA.workspaceId,
        scope_id: bPrivScopeRow.rows[0]!.id,
        owner_user_id: partnerB.userId,
        visibility: "private" as const,
      };

      // 1. Default OFF (opt-in): GET /emergency/items -> 403 MODULE_DISABLED
      const disabledRes = await app.inject({
        method: "GET",
        url: "/api/v1/emergency/items",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(disabledRes.statusCode).toBe(403);
      expect(ApiErrorSchema.parse(disabledRes.json()).code).toBe(
        "MODULE_DISABLED",
      );

      // Enable emergency_vault module
      const enableRes = await app.inject({
        method: "PUT",
        url: "/api/v1/modules",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "enable-emergency-vault-1",
          "content-type": "application/json",
        },
        payload: { enabledModules: ["emergency_vault"] },
      });
      expect(enableRes.statusCode).toBe(200);

      // 2. Session-only check: PAT is rejected with 403 on GET & POST
      const patCreateRes = await app.inject({
        method: "POST",
        url: "/api/security/tokens",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          name: "Test PAT",
          scopes: ["read:finance", "write:transactions"],
          expiresInDays: 7,
        },
      });
      expect(patCreateRes.statusCode).toBe(201);
      const patToken = (patCreateRes.json() as { token: string }).token;

      const patGetRes = await app.inject({
        method: "GET",
        url: "/api/v1/emergency/items",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(patGetRes.statusCode).toBe(403);

      const patPostRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/items",
        headers: {
          authorization: `Bearer ${patToken}`,
          "idempotency-key": "pat-post-vault-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          ...VALID_BASE_ITEM,
        },
      });
      expect(patPostRes.statusCode).toBe(403);

      // 3. Every forbidden secret / unknown field -> 422 AND 0 writes in DB
      for (let i = 0; i < FORBIDDEN_SYNTHETIC_CASES.length; i++) {
        const tc = FORBIDDEN_SYNTHETIC_CASES[i]!;
        const badRes = await app.inject({
          method: "POST",
          url: "/api/v1/emergency/items",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "idempotency-key": `bad-vault-post-${i}`,
            "content-type": "application/json",
          },
          payload: {
            visibility: "private",
            ...tc.payload,
          },
        });
        expect(badRes.statusCode, `POST 422 expected for ${tc.name}`).toBe(422);
      }

      const writesAfterBadPosts = await adminPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM public.emergency_items
         WHERE workspace_id = $1::uuid`,
        [ownerA.workspaceId],
      );
      const writes = Number(writesAfterBadPosts.rows[0]!.cnt);
      expect(writes).toBe(0);

      // 4. Valid POST persists sealed envelope (no plaintext stored in ciphertext)
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/items",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "good-vault-post-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          ...VALID_BASE_ITEM,
          reviewOn: "2026-01-15",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = EmergencyVaultItemResponseSchema.parse(createRes.json());
      expect(created.item.last4).toBe("0042");
      expect(created.item.section).toBe("banks");
      expect(created.item.reviewOn).toBe("2026-01-15");

      // Confirm DB row is AES-GCM encrypted (no plaintext leakage in ciphertext)
      const dbRow = await adminPool.query<{
        ciphertext: Buffer;
        nonce: Buffer;
        tag: Buffer;
      }>(
        `SELECT ciphertext, nonce, tag
         FROM public.emergency_items
         WHERE id = $1::uuid`,
        [created.item.id],
      );
      expect(dbRow.rows).toHaveLength(1);
      expect(dbRow.rows[0]!.nonce.byteLength).toBe(12);
      expect(dbRow.rows[0]!.tag.byteLength).toBe(16);
      expect(dbRow.rows[0]!.ciphertext.toString("utf8")).not.toContain(
        VALID_BASE_ITEM.label,
      );

      // C1 regression: idempotency_keys.response_body MUST NOT store decrypted vault fields on POST or PATCH
      const postIdempRes = await adminPool.query<{ body_text: string }>(
        `SELECT response_body::text AS body_text
         FROM public.idempotency_keys
         WHERE workspace_id = $1::uuid
           AND idempotency_key = 'good-vault-post-1'`,
        [ownerA.workspaceId],
      );
      expect(postIdempRes.rows).toHaveLength(1);
      const postStoredText = postIdempRes.rows[0]!.body_text;
      expect(postStoredText).toContain("__sealedVaultReplayV1");
      expect(postStoredText).not.toContain(VALID_BASE_ITEM.label);
      expect(postStoredText).not.toContain(VALID_BASE_ITEM.contact!);
      expect(postStoredText).not.toContain(VALID_BASE_ITEM.instruction!);
      expect(postStoredText).not.toContain(VALID_BASE_ITEM.location!);
      expect(postStoredText).not.toContain("0042");

      // Idempotent replay on POST decrypts & returns exact created item
      const replayPostRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/items",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "good-vault-post-1",
          "content-type": "application/json",
        },
        payload: {
          visibility: "private",
          ...VALID_BASE_ITEM,
          reviewOn: "2026-01-15",
        },
      });
      expect(replayPostRes.statusCode).toBe(201);
      expect(replayPostRes.headers["idempotency-replayed"]).toBe("true");
      expect(
        EmergencyVaultItemResponseSchema.parse(replayPostRes.json()).item.label,
      ).toBe(VALID_BASE_ITEM.label);

      // Valid PATCH also encrypts idempotency_keys.response_body
      const goodPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/emergency/items/${created.item.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "good-vault-patch-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: created.item.revision,
          location: "Updated Binder Shelf 9",
        },
      });
      expect(goodPatchRes.statusCode).toBe(200);
      const patched = EmergencyVaultItemResponseSchema.parse(goodPatchRes.json());
      expect(patched.item.revision).toBe("2");
      expect(patched.item.location).toBe("Updated Binder Shelf 9");

      const patchIdempRes = await adminPool.query<{ body_text: string }>(
        `SELECT response_body::text AS body_text
         FROM public.idempotency_keys
         WHERE workspace_id = $1::uuid
           AND idempotency_key = 'good-vault-patch-1'`,
        [ownerA.workspaceId],
      );
      expect(patchIdempRes.rows).toHaveLength(1);
      expect(patchIdempRes.rows[0]!.body_text).toContain("__sealedVaultReplayV1");
      expect(patchIdempRes.rows[0]!.body_text).not.toContain("Updated Binder Shelf 9");
      expect(patchIdempRes.rows[0]!.body_text).not.toContain(VALID_BASE_ITEM.label);

      // Replay of PATCH decrypts & returns exact patched item
      const replayPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/emergency/items/${created.item.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "good-vault-patch-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: created.item.revision,
          location: "Updated Binder Shelf 9",
        },
      });
      expect(replayPatchRes.statusCode).toBe(200);
      expect(replayPatchRes.headers["idempotency-replayed"]).toBe("true");
      expect(
        EmergencyVaultItemResponseSchema.parse(replayPatchRes.json()).item.location,
      ).toBe("Updated Binder Shelf 9");

      // I3 regression: structured secret bypasses (mixed-script, U+2060 word joiner,
      // PL recovery/backup/login/PIN, spaced TOTP secret, project-scoped API token)
      const i3Bypasses = [
        "p\u0430ssword: MixedScriptSecret1!",
        "h\u0430s\u0142o: TajneHaslo123!",
        "pass\u2060word: WordJoinerSecret1!",
        "kody odzyskiwania: ABCD-1234",
        "kod zapasowy: 998877",
        "login do banku: jan.kowalski99",
        "PIN do karty: 4321",
        "nr klienta: 88776655",
        "TOTP secret JBSWY3DPEHPK3PXP",
        "sk-proj-abc123def456ghi789jkl012",
        "TOTP secret JBSW Y3DP EHPK 3PXP",
        "sekret 2FA: JBSW Y3DP EHPK 3PXP",
        "klucz 2FA JBSW Y3DP EHPK 3PXP",
        "bank login jan12345",
        "bank login reset-12345",
        "bank login reset.12345",
        "login do banku jankowalski",
        "login do banku jankowalski (konto osobiste)",
        "nr klienta 12345678",
        "numer klienta 1234 5678",
        "customer number 98765432",
        "PIN: 12 34",
        "PIN do karty 12 34",
        "card PIN 12-34",
      ];
      for (let i = 0; i < i3Bypasses.length; i += 1) {
        const bypass = i3Bypasses[i]!;
        const postBypassRes = await app.inject({
          method: "POST",
          url: "/api/v1/emergency/items",
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "idempotency-key": `i3-bypass-post-${i}`,
            "content-type": "application/json",
          },
          payload: {
            visibility: "private",
            ...VALID_BASE_ITEM,
            instruction: bypass,
          },
        });
        expect(postBypassRes.statusCode, `POST bypass #${i}`).toBe(422);

        const patchBypassRes = await app.inject({
          method: "PATCH",
          url: `/api/v1/emergency/items/${created.item.id}`,
          headers: {
            origin: ORIGIN,
            cookie: ownerA.jar.header(),
            "x-csrf-token": ownerA.csrfToken,
            "idempotency-key": `i3-bypass-patch-${i}`,
            "content-type": "application/json",
          },
          payload: {
            expectedRevision: patched.item.revision,
            instruction: bypass,
          },
        });
        expect(patchBypassRes.statusCode, `PATCH bypass #${i}`).toBe(422);

        expect(
          () =>
            validateEmergencyBundleImportJson(
              JSON.stringify({
                version: "emergency-vault.v1",
                items: [{ ...VALID_BASE_ITEM, instruction: bypass }],
              }),
            ),
          `Import bypass #${i}`,
        ).toThrow();
      }

      // I3 positive prose regression: benign EN & PL instructions mentioning login/2FA/PIN without
      // actual credentials MUST remain allowed by validateVaultItem & validateEmergencyBundleImportJson
      const benignProse = [
        "Do not share your bank login with anyone.",
        "Bank login reset instructions are in the binder.",
        "Login do banku znajdziesz w sejfie.",
        "Bank login details are kept in the home folder.",
        "Login do banku nie jest zapisany w Tresorium.",
        "2FA secret is stored in physical safe",
        "PIN is never stored in Tresorium",
      ];
      for (const prose of benignProse) {
        expect(() =>
          validateVaultItem({ ...VALID_BASE_ITEM, instruction: prose }),
        ).not.toThrow();
        expect(() =>
          validateEmergencyBundleImportJson(
            JSON.stringify({
              version: "emergency-vault.v1",
              items: [{ ...VALID_BASE_ITEM, instruction: prose }],
            }),
          ),
        ).not.toThrow();
      }

      // 5. Forbidden PATCH -> 422 and revision stays 2
      const badPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/emergency/items/${created.item.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "bad-vault-patch-1",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: patched.item.revision,
          instruction: "Bank password: DoNotSaveThisSecret123",
        },
      });
      expect(badPatchRes.statusCode).toBe(422);

      const revCheck = await adminPool.query<{ revision: string }>(
        `SELECT revision::text AS revision
         FROM public.emergency_items
         WHERE id = $1::uuid`,
        [created.item.id],
      );
      expect(revCheck.rows[0]!.revision).toBe("2");

      // I9 regression:
      // 1) Enabling emergency_vault schedules review for BOTH private and shared scopes
      const schedulesRes = await adminPool.query<{ schedule_key: string }>(
        `SELECT schedule_key
         FROM public.job_schedules
         WHERE workspace_id = $1::uuid
           AND kind = 'emergency_vault.review'
           AND enabled = true`,
        [ownerA.workspaceId],
      );
      const schedKeys = schedulesRes.rows.map((r) => r.schedule_key);
      expect(schedKeys).toContain(`emergency_vault_review_24h:${ownerA.userId}`);
      expect(schedKeys).toContain("emergency_vault_review_24h:shared");

      // 2) Account edit (revision bump without changing created_at/archived_at) triggers wealth_changed
      // AND observable review evaluation distinguishes review_due vs review_evaluate
      const editAccRes = await adminPool.query<{ id: string }>(
        `INSERT INTO public.accounts (
           workspace_id, scope_id, owner_user_id, visibility,
           name, kind, currency, opening_balance_minor, opening_balance_on,
           created_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'private',
           'Existing Checking Account', 'checking', 'PLN', 0, '2025-01-01',
           now() - interval '30 days'
         )
         RETURNING id`,
        [
          ownerA.privateScope.workspace_id,
          ownerA.privateScope.scope_id,
          ownerA.privateScope.owner_user_id,
        ],
      );
      // Set vault item's review_on to future and sync its wealth watermark to current baseline -> needsReview === false!
      const cleanPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/emergency/items/${created.item.id}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "i9-clean-baseline-patch",
          "content-type": "application/json",
        },
        payload: {
          expectedRevision: "2",
          reviewOn: "2099-12-31",
        },
      });
      expect(cleanPatchRes.statusCode).toBe(200);
      const cleanEval = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          evaluateEmergencyVaultReviewForScope(tx, ownerA.privateScope, {
            auditDb: auditPool,
          }),
        { pool: appPool },
      );
      expect(cleanEval.needsReview).toBe(false);
      expect(cleanEval.reasons).toEqual([]);

      // Now edit the existing account (bumps revision, does NOT change created_at or archived_at!)
      await adminPool.query(
        `UPDATE public.accounts
         SET name = 'Renamed Existing Checking Account', revision = revision + 1
         WHERE id = $1::uuid`,
        [editAccRes.rows[0]!.id],
      );
      const editedEval = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        (tx) =>
          evaluateEmergencyVaultReviewForScope(tx, ownerA.privateScope, {
            auditDb: auditPool,
          }),
        { pool: appPool },
      );
      expect(editedEval.needsReview).toBe(true);
      expect(editedEval.reasons).toContain("wealth_changed");

      // Verify observable distinction in audit_events: review_evaluate (not due) vs review_due (due)
      const reviewAuditRes = await adminPool.query<{
        action: string;
        workspace_id: string | null;
        scope_id: string | null;
      }>(
        `SELECT action, workspace_id, scope_id
         FROM public.audit_events
         WHERE action IN ('emergency_vault.review_evaluate', 'emergency_vault.review_due')
           AND workspace_id = $1::uuid
         ORDER BY created_at ASC`,
        [ownerA.workspaceId],
      );
      expect(reviewAuditRes.rows.map((r) => r.action)).toEqual([
        "emergency_vault.review_evaluate",
        "emergency_vault.review_due",
      ]);
      expect(reviewAuditRes.rows[0]!.scope_id).toBe(ownerA.privateScope.scope_id);
      expect(reviewAuditRes.rows[1]!.scope_id).toBe(ownerA.privateScope.scope_id);

      // 6. Direct saveVaultItem for Partner B's private item -> Owner A sees 0 & PATCH returns 404
      const partnerBItemId = await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: partnerB.userId,
          role: "member",
        },
        (tx) =>
          saveVaultItem(
            tx,
            partnerBPrivateScope,
            {
              section: "brokers",
              label: "Partner B private brokerage",
              contact: "Support desk",
              instruction: "Contact estate department",
              last4: "9876",
              location: null,
              publicAddress: null,
            },
            { keyring },
          ),
        { pool: appPool },
      );

      const ownerGetRes = await app.inject({
        method: "GET",
        url: "/api/v1/emergency/items",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(ownerGetRes.statusCode).toBe(200);
      const ownerList = EmergencyVaultListResponseSchema.parse(
        ownerGetRes.json(),
      );
      expect(ownerList.items.map((x) => x.id)).toEqual([created.item.id]);
      expect(
        ownerList.items.some((x) => x.id === partnerBItemId),
      ).toBe(false);
      expect(ownerList.review.needsReview).toBe(true);
      expect(ownerList.secretDetectionLimitationNote.length).toBeGreaterThan(
        40,
      );

      // Owner A trying to PATCH Partner B's private item -> 404
      const foreignPatchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/emergency/items/${partnerBItemId}`,
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "idempotency-key": "foreign-private-patch-1",
          "content-type": "application/json",
        },
        payload: {
          label: "Attempted hijack",
        },
      });
      expect(foreignPatchRes.statusCode).toBe(404);

      // 7. Standard ZIP export excludes emergency_items and sensitive_export_grants
      expect(EXPORT_EXCLUDED_TABLES["public.emergency_items"]).toBeTruthy();
      expect(
        EXPORT_EXCLUDED_TABLES["public.sensitive_export_grants"],
      ).toBeTruthy();

      const zipChunks: Uint8Array[] = [];
      for await (const chunk of exportAll(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        { view: "all", pool: appPool, bootstrapDb: bootstrapPool, keyring },
      )) {
        zipChunks.push(chunk);
      }
      const zipBuf = Buffer.concat(zipChunks);
      expect(zipBuf.includes("emergency_items.csv")).toBe(false);
      expect(zipBuf.includes("sensitive_export_grants.csv")).toBe(false);
      expect(zipBuf.includes("mBank joint checking")).toBe(false);

      // 8. Defense-in-depth: even if a sealed DB envelope contains a forbidden secret, read/export fails with 422
      const poisonedId = crypto.randomUUID();
      await withScope(
        {
          workspace_id: ownerA.workspaceId,
          user_id: ownerA.userId,
          role: "owner",
        },
        async (tx) => {
          const env = await seal(
            tx,
            ownerA.privateScope,
            poisonedId,
            new TextEncoder().encode(
              JSON.stringify({
                v: 1,
                item: {
                  ...VALID_BASE_ITEM,
                  instruction: "Bank password: TamperedDbSecret999",
                },
              }),
            ),
            { keyring },
          );
          await tx.client.query(
            `INSERT INTO public.emergency_items (
               id, workspace_id, scope_id, owner_user_id, visibility,
               section, key_id, dek_version, nonce, tag, ciphertext
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'private', 'banks', $5::uuid, $6::integer, $7::bytea, $8::bytea, $9::bytea)`,
            [
              poisonedId,
              ownerA.privateScope.workspace_id,
              ownerA.privateScope.scope_id,
              ownerA.privateScope.owner_user_id,
              env.keyId,
              env.version,
              Buffer.from(env.nonce),
              Buffer.from(env.tag),
              Buffer.from(env.ciphertext),
            ],
          );
        },
        { pool: appPool },
      );

      const poisonedReadRes = await app.inject({
        method: "GET",
        url: "/api/v1/emergency/items",
        headers: { cookie: ownerA.jar.header() },
      });
      expect(poisonedReadRes.statusCode).toBe(422);

      // Poisoned envelope is ALSO rejected on POST /emergency/export with 422 and zero HTML leaked
      const poisonedReauth = await app.inject({
        method: "POST",
        url: "/api/security/reauthenticate",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          password: ownerA.password,
          exportGrant: {
            purpose: "emergency_export",
            params: {
              view: "mine",
              amounts: "none",
              locations: false,
              addresses: false,
              ids: [poisonedId],
            },
          },
        },
      });
      expect(poisonedReauth.statusCode).toBe(200);
      const poisonedGrantNonce = (
        poisonedReauth.json() as { exportGrant: { nonce: string } }
      ).exportGrant.nonce;
      const poisonedExportRes = await app.inject({
        method: "POST",
        url: "/api/v1/emergency/export",
        headers: {
          origin: ORIGIN,
          cookie: ownerA.jar.header(),
          "x-csrf-token": ownerA.csrfToken,
          "content-type": "application/json",
        },
        payload: {
          view: "mine",
          amounts: "none",
          locations: false,
          addresses: false,
          ids: [poisonedId],
          grantNonce: poisonedGrantNonce,
        },
      });
      expect(poisonedExportRes.statusCode).toBe(422);
      expect(poisonedExportRes.body).not.toContain("TamperedDbSecret999");
    } finally {
      await app.close();
    }
  }, 60_000);
});
