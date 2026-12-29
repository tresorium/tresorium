import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  closeAuditPool,
  verifyAuditChain,
} from "../../apps/api/src/audit.js";
import { closeBootstrapPool } from "../../apps/api/src/bootstrap.js";
import {
  closeJobsPool,
  createJobRuntime,
  registerJobHandler,
  runJobWithResult,
  unregisterJobHandler,
} from "../../apps/api/src/jobs.js";
import {
  COUNTRY_PACKS_SYNC_MACRO_JOB_KIND,
  createMacroSyncJobHandler,
  enqueueMacroSync,
  readMacroSeriesFromDb,
  recordAuditedScopedMacroOverride,
  syncMacroSeriesToDb,
} from "../../apps/api/src/macro.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import { ForbiddenError } from "../../packages/core/src/types.js";
import type {
  Ctx,
  MacroProvider,
  Observation,
  Scope,
} from "../../packages/core/src/ports.js";
import {
  applyScopedMacroOverrides,
  createScopedMacroOverride,
  extractGusCpiCsvUrl,
  loadVerifiedRepoMacroSnapshot,
  type MacroFetch,
  NBP_INTEREST_RATES_XML_URL,
  parseGusCpiCsv,
  parseNbpReferenceXml,
  PlGusCpiProvider,
  PlNbpReferenceProvider,
  plGusCpiProvider,
  plNbpReferenceProvider,
  selectReferenceRate,
  selectYearOnYear,
} from "../../packages/country-packs/pl/macro.js";
import {
  plCountryPack,
  registerPlCountryPack,
} from "../../packages/country-packs/pl/index.js";
import { getPack } from "../../packages/country-packs/src/index.js";
import { migrate } from "../../packages/db/src/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PL_DATA_DIR = path.resolve(__dirname, "../../packages/country-packs/pl/data");

const CP1250_MAP: Readonly<Record<string, number>> = {
  Ą: 0xa5,
  ą: 0xb9,
  Ć: 0xc6,
  ć: 0xe6,
  Ę: 0xca,
  ę: 0xea,
  Ł: 0xa3,
  ł: 0xb3,
  Ń: 0xd1,
  ń: 0xf1,
  Ó: 0xd3,
  ó: 0xf3,
  Ś: 0x8c,
  ś: 0x9c,
  Ź: 0x8f,
  ź: 0x9f,
  Ż: 0xaf,
  ż: 0xbf,
};

function encodeWindows1250(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const mapped = CP1250_MAP[ch];
    if (mapped !== undefined) {
      out[i] = mapped;
    } else {
      const code = ch.charCodeAt(0);
      if (code > 0x7f) {
        throw new Error(`Unsupported CP1250 char in test helper: ${ch}`);
      }
      out[i] = code;
    }
  }
  return out;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

const SAMPLE_GUS_HTML = `<!doctype html>
<html lang="pl">
<body>
  <div class="box">
    <p>Pod tabelą dostępne są dane w formacie .xlsx i .csv</p>
    <a onClick="ga('send', 'event', 'Pobranie CSV');" href="/download/gfx/portalinformacyjny/pl/defaultstronaopisowa/4741/1/1/miesieczne_wskazniki_cen_towarow_i_uslug_konsumpcyjnych_od_1982_roku__102026_2.csv" title="Miesięczne wskaźniki cen towarów i usług konsumpcyjnych od 1982 r. Tablica w formacie CSV">
      Miesięczne wskaźniki cen towarów i usług konsumpcyjnych od 1982 r. Tablica w formacie CSV
    </a>
  </div>
</body>
</html>`;

const SAMPLE_GUS_CSV_TEXT = [
  "Nazwa zmiennej;Jednostka terytorialna;Sposób prezentacji;Rok;Miesiąc;Wartość;Flaga;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Grudzień poprzedniego roku = 100;2026;4;102,7;;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Poprzedni miesiąc = 100;2026;4;101,0;;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2026;4;103,2;;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Mazowieckie;Analogiczny miesiąc poprzedniego roku = 100;2026;4;109,9;;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2026;5;103,1;;;",
  "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2026;12;;;;",
].join("\r\n");

const SAMPLE_NBP_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<stopy_procentowe data_publikacji="2026-03-05">
  <tabela id="stoproc" naglowek="Stopa procentowa:" header="NBP base rates:">
    <pozycja id="ref" nazwa="Stopa referencyjna" oprocentowanie="3,75" trend="spadek" obowiazuje_od="2026-03-05" />
    <pozycja id="lom" nazwa="Stopa lombardowa" oprocentowanie="4,25" trend="spadek" obowiazuje_od="2026-03-05" />
  </tabela>
</stopy_procentowe>`;

describe("M3-13 · CPI GUS i stopy NBP (select_year_on_year)", () => {
  it("selects YoY index 103,2 over monthly 101,0 (yoyBps === 320n), handles deflation, blocks missing period/publishedAt, and enforces anti-lookahead", () => {
    const bytes = encodeWindows1250(SAMPLE_GUS_CSV_TEXT);
    const observations = parseGusCpiCsv(bytes, {
      publishedAtByPeriod: new Map([
        ["2026-04", "2026-05-15"],
        ["2026-05", "2026-06-15"],
      ]),
    });

    // Annual index 103,2 (Polska, Analogiczny miesiąc poprzedniego roku = 100) -> 320n; monthly 101,0 ignored!
    const apr = selectYearOnYear(observations, "2026-04", "2026-05-15");
    const yoyBps = apr.valueBps;
    expect(yoyBps).toBe(320n);
    expect(apr.kind).toBe("cpi_yoy");
    expect(apr.period).toBe("2026-04");
    expect(apr.publishedAt).toBe("2026-05-15");
    expect(apr.effectiveFrom).toBe("2026-04-01");
    expect(apr.value).toEqual({ n: 320n, d: 10000n });
    expect(apr.source).toBe("gus:cpi");
    expect(apr.revision).toBe(1);

    // Later publication is INVISIBLE before publishedAt!
    expect(() =>
      selectYearOnYear(observations, "2026-05", "2026-06-14"),
    ).toThrow(/MISSING_MACRO/);
    try {
      selectYearOnYear(observations, "2026-05", "2026-06-14");
    } catch (err: unknown) {
      expect((err as { code?: string }).code).toBe("MISSING_MACRO");
    }
    expect(selectYearOnYear(observations, "2026-05", "2026-06-15").valueBps).toBe(
      310n,
    );

    // Missing period -> MISSING_MACRO
    try {
      selectYearOnYear(observations, "2027-01", "2027-02-20");
      expect.unreachable("Expected MISSING_MACRO for absent period");
    } catch (err: unknown) {
      expect((err as { code?: string }).code).toBe("MISSING_MACRO");
    }

    // Deflation support (index 99,5 -> -50n bps)
    const deflationCsv = [
      "Nazwa zmiennej;Jednostka terytorialna;Sposób prezentacji;Rok;Miesiąc;Wartość;Flaga;;",
      "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2025;4;99,5;;;",
    ].join("\r\n");
    const defObs = parseGusCpiCsv(encodeWindows1250(deflationCsv), {
      publishedAtByPeriod: new Map([["2025-04", "2025-05-15"]]),
    });
    const defApr = selectYearOnYear(defObs, "2025-04", "2025-05-15");
    expect(defApr.valueBps).toBe(-50n);
    expect(defApr.value).toEqual({ n: -50n, d: 10000n });

    // Missing confirmed publishedAt blocks selection!
    const unconfirmedCsv = [
      "Nazwa zmiennej;Jednostka terytorialna;Sposób prezentacji;Rok;Miesiąc;Wartość;Flaga;;",
      "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2026;12;103,8;;;",
    ].join("\r\n");
    const unconfirmedObs = parseGusCpiCsv(encodeWindows1250(unconfirmedCsv), {
      publishedAtByPeriod: new Map(),
    });
    expect(unconfirmedObs).toEqual([]);
    expect(() =>
      selectYearOnYear(unconfirmedObs, "2026-12", "2027-01-20"),
    ).toThrow(/MISSING_MACRO/);

    // Direct Observation object lacking publishedAt is also strictly blocked
    const undatedDirect: Observation = {
      kind: "cpi_yoy",
      period: "2026-12",
      publishedAt: "",
      effectiveFrom: "2026-12-01",
      value: { n: 380n, d: 10000n },
      valueBps: 380n,
      source: "gus:cpi",
      revision: 1,
    };
    expect(() =>
      selectYearOnYear([undatedDirect], "2026-12", "2027-01-20"),
    ).toThrow(/MISSING_PUBLISHED_AT|publishedAt/i);
  });

  it("discovers GUS CSV links strictly on stat.gov.pl / *.stat.gov.pl and rejects off-domain, non-HTTPS, or javascript links", () => {
    const resolved = extractGusCpiCsvUrl(
      SAMPLE_GUS_HTML,
      "https://stat.gov.pl/obszary-tematyczne/ceny-handel/wskazniki-cen/wskazniki-cen-towarow-i-uslug-konsumpcyjnych-pot-inflacja-/miesieczne-wskazniki-cen-towarow-i-uslug-konsumpcyjnych-od-1982-roku/",
    );
    expect(resolved).toBe(
      "https://stat.gov.pl/download/gfx/portalinformacyjny/pl/defaultstronaopisowa/4741/1/1/miesieczne_wskazniki_cen_towarow_i_uslug_konsumpcyjnych_od_1982_roku__102026_2.csv",
    );

    const subdomainResolved = extractGusCpiCsvUrl(
      `<a href="https://publikacje.new.stat.gov.pl/sites/default/files/2026-11/miesieczne_wskazniki_cen_towarow_i_uslug_konsumpcyjnych_od_1982_roku.csv">CSV</a>`,
      "https://publikacje.new.stat.gov.pl/portal-publikacje/test",
    );
    expect(subdomainResolved).toMatch(
      /^https:\/\/publikacje\.new\.stat\.gov\.pl\/.*\.csv$/,
    );

    const maliciousHtmls = [
      `<a href="https://evil.example/cpi.csv">CSV</a>`,
      `<a href="https://stat.gov.pl.evil.example/cpi.csv">CSV</a>`,
      `<a href="http://stat.gov.pl/download/cpi.csv">CSV</a>`,
      `<a href="https://stat.gov.pl@evil.example/cpi.csv">CSV</a>`,
      `<a href="javascript:alert(1)" title="Tablica w formacie CSV">CSV</a>`,
    ];
    for (const badHtml of maliciousHtmls) {
      try {
        extractGusCpiCsvUrl(badHtml);
        expect.unreachable(`Expected rejection for HTML: ${badHtml}`);
      } catch (err: unknown) {
        expect((err as { code?: string }).code).toBe("INVALID_MACRO_SOURCE");
      }
    }
  });

  it("verifies repo snapshot SHA-256 checksums against sources.json and produces identical fallback results on fetch or header error", async () => {
    const snapshot = loadVerifiedRepoMacroSnapshot();
    expect(snapshot.sources.datasets.cpi.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.sources.datasets.reference.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.cpiObservations.length).toBeGreaterThanOrEqual(80);
    expect(snapshot.referenceObservations.length).toBeGreaterThanOrEqual(22);

    // Verify dynamic SHA-256 against disk files
    const actualCpiHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(PL_DATA_DIR, "cpi.csv")))
      .digest("hex");
    const actualRefHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(PL_DATA_DIR, "reference.csv")))
      .digest("hex");
    expect(actualCpiHash).toBe(snapshot.sources.datasets.cpi.sha256);
    expect(actualRefHash).toBe(snapshot.sources.datasets.reference.sha256);

    // Check repo CPI revisions (preliminary vs final Jan 2026) and anti-lookahead
    const repoProvider = new PlGusCpiProvider({ preferRepoOnly: true });
    const repoResult = await repoProvider.run("2026-06-15");
    expect(selectYearOnYear(repoResult, "2026-04", "2026-06-15").valueBps).toBe(
      320n,
    );
    expect(selectYearOnYear(repoResult, "2026-01", "2026-03-01").valueBps).toBe(
      220n,
    );
    expect(selectYearOnYear(repoResult, "2026-01", "2026-03-13").valueBps).toBe(
      210n,
    );

    // 1. Fetch failure -> identical result from verified repo + provenance
    const failingFetch: MacroFetch = async () => {
      throw new Error("ECONNREFUSED upstream");
    };
    const fallbackOnFetchErr = new PlGusCpiProvider({ fetchImpl: failingFetch });
    const fetchErrOutcome = await fallbackOnFetchErr.runWithProvenance("2026-06-15");
    expect(fetchErrOutcome.observations).toEqual(repoResult);
    expect(fetchErrOutcome.provenance.origin).toBe("repo_snapshot");
    expect(fetchErrOutcome.provenance.fallbackUsed).toBe(true);
    expect(fetchErrOutcome.provenance.fallbackReason).toMatch(/ECONNREFUSED/i);
    expect(fetchErrOutcome.provenance.repoSha256).toBe(actualCpiHash);

    // 2. Header-change failure -> identical result from verified repo + provenance
    const driftedHeaderCsv = [
      "Nazwa;Kraj;Prezentacja;Rok;Miesiąc;Wartość;;",
      "Wskaźnik cen towarów i usług konsumpcyjnych;Polska;Analogiczny miesiąc poprzedniego roku = 100;2026;4;199,9;;;",
    ].join("\r\n");
    const headerDriftFetch: MacroFetch = async (url) => {
      if (url.endsWith(".csv")) {
        return { status: 200, bytes: encodeWindows1250(driftedHeaderCsv) };
      }
      return { status: 200, bytes: encodeUtf8(SAMPLE_GUS_HTML) };
    };
    const fallbackOnDrift = new PlGusCpiProvider({ fetchImpl: headerDriftFetch });
    const driftOutcome = await fallbackOnDrift.runWithProvenance("2026-06-15");
    expect(driftOutcome.observations).toEqual(repoResult);
    expect(driftOutcome.provenance.origin).toBe("repo_snapshot");
    expect(driftOutcome.provenance.fallbackUsed).toBe(true);
    expect(driftOutcome.provenance.fallbackReason).toMatch(/header/i);

    // 3. Malicious off-domain CSV link in HTML -> rejected immediately without fetching off-domain URL
    let fetchedEvilUrl = false;
    const evilLinkFetch: MacroFetch = async (url) => {
      if (url.includes("evil.example")) {
        fetchedEvilUrl = true;
      }
      return {
        status: 200,
        bytes: encodeUtf8(`<a href="https://evil.example/cpi.csv">CSV</a>`),
      };
    };
    const guardedProvider = new PlGusCpiProvider({ fetchImpl: evilLinkFetch });
    await expect(guardedProvider.run("2026-06-15")).rejects.toMatchObject({
      code: "INVALID_MACRO_SOURCE",
    });
    expect(fetchedEvilUrl).toBe(false);

    // 4. Live CP1250 GUS CSV via mocked fetch + M2 readGrid
    const liveGusFetch: MacroFetch = async (url) => {
      if (url.endsWith(".csv")) {
        return { status: 200, bytes: encodeWindows1250(SAMPLE_GUS_CSV_TEXT) };
      }
      return { status: 200, bytes: encodeUtf8(SAMPLE_GUS_HTML) };
    };
    const liveProvider = new PlGusCpiProvider({ fetchImpl: liveGusFetch });
    const liveOutcome = await liveProvider.runWithProvenance("2026-05-15");
    expect(liveOutcome.provenance.origin).toBe("live");
    expect(liveOutcome.provenance.fallbackUsed).toBe(false);
    expect(selectYearOnYear(liveOutcome.observations, "2026-04", "2026-05-15").valueBps).toBe(
      320n,
    );
  });

  it("parses NBP XML (<pozycja id=\"ref\" oprocentowanie=\"3,75\" obowiazuje_od=\"2026-03-05\" />), rejects XXE, merges RPP history, and registers MacroProviders on plCountryPack", async () => {
    const nbpObs = parseNbpReferenceXml(SAMPLE_NBP_XML);
    expect(nbpObs.kind).toBe("nbp_ref_rate");
    expect(nbpObs.valueBps).toBe(375n);
    expect(nbpObs.value).toEqual({ n: 375n, d: 10000n });
    expect(nbpObs.effectiveFrom).toBe("2026-03-05");
    expect(nbpObs.publishedAt).toBe("2026-03-05");
    expect(nbpObs.source).toBe("nbp:ref");

    // XXE / DOCTYPE injection is strictly rejected
    const xxeXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE stopy_procentowe [ <!ENTITY secret SYSTEM "file:///etc/passwd"> ]>
<stopy_procentowe data_publikacji="2026-03-05"><tabela id="stoproc"><pozycja id="ref" oprocentowanie="3,75" obowiazuje_od="2026-03-05" /></tabela></stopy_procentowe>`;
    expect(() => parseNbpReferenceXml(xxeXml)).toThrow(/DOCTYPE|ENTITY/i);

    // Live NBP XML merged with RPP history without fabricating missing dates
    const newerNbpXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<stopy_procentowe data_publikacji="2026-05-07">
  <tabela id="stoproc">
    <pozycja id="ref" oprocentowanie="3,50" obowiazuje_od="2026-05-07" />
  </tabela>
</stopy_procentowe>`;
    const nbpLiveProvider = new PlNbpReferenceProvider({
      fetchImpl: async (url) => {
        expect(url).toBe(NBP_INTEREST_RATES_XML_URL);
        return { status: 200, bytes: encodeUtf8(newerNbpXml) };
      },
    });
    const beforeCut = await nbpLiveProvider.run("2026-05-06");
    expect(selectReferenceRate(beforeCut, "2026-05-06").valueBps).toBe(375n);
    const onCut = await nbpLiveProvider.run("2026-05-07");
    expect(selectReferenceRate(onCut, "2026-05-07").valueBps).toBe(350n);
    // RPP history check: 2022 peak 6.75%, 2023-10-05 5.75%, 2025-12-04 4.00%
    expect(selectReferenceRate(onCut, "2022-09-08").valueBps).toBe(675n);
    expect(selectReferenceRate(onCut, "2023-10-05").valueBps).toBe(575n);
    expect(selectReferenceRate(onCut, "2025-12-04").valueBps).toBe(400n);

    // Fallback on NBP HTTP error -> matches repo snapshot identically
    const nbpFallbackProvider = new PlNbpReferenceProvider({
      fetchImpl: async () => ({ status: 503, bytes: new Uint8Array() }),
    });
    const nbpRepoOnly = new PlNbpReferenceProvider({ preferRepoOnly: true });
    const nbpFallbackRes = await nbpFallbackProvider.runWithProvenance("2026-03-05");
    const nbpRepoRes = await nbpRepoOnly.run("2026-03-05");
    expect(nbpFallbackRes.observations).toEqual(nbpRepoRes);
    expect(nbpFallbackRes.provenance.fallbackUsed).toBe(true);
    expect(nbpFallbackRes.provenance.origin).toBe("repo_snapshot");

    // Verify plCountryPack.macroDataProviders contract (MacroProvider = Extension<Day, Promise<Observation[]>>)
    registerPlCountryPack();
    const pack = getPack("pl");
    expect(pack).toBeDefined();
    expect(plCountryPack.macroDataProviders).toHaveLength(2);
    const providers: readonly MacroProvider[] = [
      plGusCpiProvider,
      plNbpReferenceProvider,
    ];
    expect(pack?.macroDataProviders.map((p) => p.id)).toEqual(
      providers.map((p) => p.id),
    );
  });

  it("isolates manual macro overrides strictly to the target scope with zero bleed into other scopes", () => {
    const base = loadVerifiedRepoMacroSnapshot().cpiObservations;
    const scopeA = {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      scopeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    };
    const scopeB = {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      scopeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };

    const overrideA = createScopedMacroOverride({
      workspaceId: scopeA.workspaceId,
      scopeId: scopeA.scopeId,
      kind: "cpi_yoy",
      period: "2026-04",
      publishedAt: "2026-05-16",
      effectiveFrom: "2026-04-01",
      valueBps: 335n,
      reason: "Manual provisional correction in scope A",
      actorUserId: "99999999-9999-4999-8999-999999999999",
      revision: 1,
      createdAt: "2026-05-16T10:00:00.000Z",
    });

    const viewA = applyScopedMacroOverrides(base, [overrideA], scopeA, "2026-05-16");
    const viewB = applyScopedMacroOverrides(base, [overrideA], scopeB, "2026-05-16");

    // Scope A sees overridden 335n; Scope B and base still see official 320n
    expect(selectYearOnYear(viewA, "2026-04", "2026-05-16").valueBps).toBe(335n);
    expect(selectYearOnYear(viewB, "2026-04", "2026-05-16").valueBps).toBe(320n);
    expect(selectYearOnYear(base, "2026-04", "2026-05-16").valueBps).toBe(320n);

    // Override future publishedAt is still hidden before effective publication date
    expect(selectYearOnYear(applyScopedMacroOverrides(base, [overrideA], scopeA, "2026-05-15"), "2026-04", "2026-05-15").valueBps).toBe(
      320n,
    );
  });

  it("loads verified repo snapshot from compiled dist/pl/macro.js without ENOENT", async () => {
    const distMacroPath = path.resolve(
      __dirname,
      "../../packages/country-packs/dist/pl/macro.js",
    );
    expect(fs.existsSync(distMacroPath)).toBe(true);

    const distMod = (await import(
      /* @vite-ignore */ pathToFileURL(distMacroPath).href
    )) as {
      loadVerifiedRepoMacroSnapshot: () => {
        dataDir: string;
        cpiSha256: string;
        referenceSha256: string;
        cpiObservations: readonly Observation[];
        referenceObservations: readonly Observation[];
      };
    };

    const distSnapshot = distMod.loadVerifiedRepoMacroSnapshot();
    expect(distSnapshot.dataDir).toBe(
      path.resolve(__dirname, "../../packages/country-packs/dist/pl/data"),
    );
    expect(distSnapshot.cpiObservations.length).toBeGreaterThan(70);
    expect(distSnapshot.referenceObservations.length).toBeGreaterThan(15);
    expect(distSnapshot.cpiSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(distSnapshot.referenceSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("M3-13 · PostgreSQL macro_series, M2-04 enqueue, and audited scope-only override integration", () => {
  let db: TestDatabase;
  let adminPool: TestPgPool;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let keyring: ReturnType<typeof createKeyring>;

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const workerUrl = await db.createRestrictedLoginUrl(["tresorium_worker"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    workerPool = db.createPool(workerUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });
  }, 60_000);

  afterAll(async () => {
    await closeJobsPool();
    await closeBootstrapPool();
    await closeAuditPool();
    await db?.cleanup();
  });

  it("syncs verified macro observations into public.macro_series via M2-04 enqueue, enforces anti-lookahead, and records audited scope-only override without mutating shared macro_series", async () => {
    // Seed user, workspace (with country_packs enabled), membership, and two scopes
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'Macro Owner', 'macro-owner@tresorium.test', true)
       RETURNING id`,
      [crypto.randomUUID()],
    );
    const userId = userRes.rows[0]!.id;

    const wsRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.workspaces (kind, base_currency, timezone, country, enabled_modules)
       VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', '["country_packs"]'::jsonb)
       RETURNING id`,
    );
    const workspaceId = wsRes.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'owner', 'active')`,
      [workspaceId, userId],
    );

    const sharedScopeRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'shared')
       RETURNING id`,
      [workspaceId, userId],
    );
    const privScopeRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       RETURNING id`,
      [workspaceId, userId],
    );

    const ctx: Ctx = { workspace_id: workspaceId, user_id: userId, role: "owner" };
    const scopeShared: Scope = {
      workspace_id: workspaceId,
      scope_id: sharedScopeRes.rows[0]!.id,
      owner_user_id: userId,
      visibility: "shared",
    };
    const scopePriv: Scope = {
      workspace_id: workspaceId,
      scope_id: privScopeRes.rows[0]!.id,
      owner_user_id: userId,
      visibility: "private",
    };

    const mockGusProvider = new PlGusCpiProvider({
      fetchImpl: async (url) => {
        if (url.endsWith(".csv")) {
          return { status: 200, bytes: encodeWindows1250(SAMPLE_GUS_CSV_TEXT) };
        }
        return { status: 200, bytes: encodeUtf8(SAMPLE_GUS_HTML) };
      },
    });
    const mockNbpProvider = new PlNbpReferenceProvider({
      fetchImpl: async () => ({ status: 200, bytes: encodeUtf8(SAMPLE_NBP_XML) }),
    });

    const jobRuntime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      autoStart: false,
    });

    const unreg = registerJobHandler(
      COUNTRY_PACKS_SYNC_MACRO_JOB_KIND,
      createMacroSyncJobHandler({
        cpiProvider: mockGusProvider,
        nbpProvider: mockNbpProvider,
        asOf: "2026-06-15",
      }),
    );

    try {
      const enq = await enqueueMacroSync(
        ctx,
        { asOf: "2026-06-15" },
        { pool: appPool, scope: scopeShared, runtime: jobRuntime },
      );
      expect(enq.enqueued).toBe(true);
      expect(enq.jobId).toBeTruthy();

      const runRes = await runJobWithResult(enq.jobId!, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(runRes.outcome).toBe("completed");
      expect(runRes.effectApplied).toBe(true);

      // App role reads public.macro_series with anti-lookahead
      const visibleMay = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-05-15",
      });
      expect(selectYearOnYear(visibleMay, "2026-04", "2026-05-15").valueBps).toBe(
        320n,
      );
      expect(() =>
        selectYearOnYear(visibleMay, "2026-05", "2026-05-15"),
      ).toThrow(/MISSING_MACRO/);

      const visibleJune = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-06-15",
      });
      expect(selectYearOnYear(visibleJune, "2026-05", "2026-06-15").valueBps).toBe(
        310n,
      );

      // Superseding an observation in public.macro_series creates revision 2 cleanly
      await syncMacroSeriesToDb(workerPool, [
        {
          kind: "cpi_yoy",
          period: "2026-04",
          publishedAt: "2026-05-18",
          effectiveFrom: "2026-04-01",
          value: { n: 325n, d: 10000n },
          valueBps: 325n,
          source: "gus:cpi",
          revision: 1,
        },
      ]);
      const revisedRows = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-05-18",
      });
      expect(selectYearOnYear(revisedRows, "2026-04", "2026-05-18").valueBps).toBe(
        325n,
      );

      // Point-in-time anti-lookahead across DB revisions: asOf 2026-05-17 still sees rev 1 (320n)
      const beforeRev2Rows = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-05-17",
      });
      expect(
        selectYearOnYear(beforeRev2Rows, "2026-04", "2026-05-17").valueBps,
      ).toBe(320n);

      // Idempotent re-sync of unchanged revision skips cleanly without creating rev 3
      const idempotentSync = await syncMacroSeriesToDb(workerPool, [
        {
          kind: "cpi_yoy",
          period: "2026-04",
          publishedAt: "2026-05-18",
          effectiveFrom: "2026-04-01",
          value: { n: 325n, d: 10000n },
          valueBps: 325n,
          source: "gus:cpi",
          revision: 1,
        },
      ]);
      expect(idempotentSync).toEqual({
        insertedCount: 0,
        supersededCount: 0,
        skippedCount: 1,
      });

      // tresorium_app role is strictly read-only on public.macro_series (42501)
      await expect(
        appPool.query(
          `INSERT INTO public.macro_series (
             country, series_kind, period, published_at, effective_from,
             value_n, value_d, value_bps, source
           ) VALUES ('PL', 'cpi_yoy', '2026-09', '2026-10-15T00:00:00.000Z', '2026-09-01', 350, 10000, 350, 'evil:app')`,
        ),
      ).rejects.toMatchObject({ code: "42501" });

      // Disabled country_packs module refuses enqueueMacroSync with 0 jobs and 0 fetches
      const disabledWs = await adminPool.query<{ id: string }>(
        `INSERT INTO public.workspaces (kind, base_currency, timezone, country, enabled_modules)
         VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', '[]'::jsonb)
         RETURNING id`,
      );
      const disabledWsId = disabledWs.rows[0]!.id;
      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'owner', 'active')`,
        [disabledWsId, userId],
      );
      const disabledScopeRow = await adminPool.query<{ id: string }>(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1::uuid, $2::uuid, 'shared')
         RETURNING id`,
        [disabledWsId, userId],
      );
      const disabledRes = await enqueueMacroSync(
        { workspace_id: disabledWsId, user_id: userId, role: "owner" },
        { asOf: "2026-06-15" },
        {
          pool: appPool,
          scope: {
            workspace_id: disabledWsId,
            scope_id: disabledScopeRow.rows[0]!.id,
            owner_user_id: userId,
            visibility: "shared",
          },
          runtime: jobRuntime,
        },
      );
      expect(disabledRes).toEqual({
        enqueued: false,
        reason: "module_disabled",
        jobId: null,
      });

      // Scoped manual override records an audited event ONLY for scopePriv and leaves public.macro_series & scopeShared untouched
      const auditedOverride = await recordAuditedScopedMacroOverride({
        ctx,
        pool: appPool,
        actorUserId: userId,
        scope: scopePriv,
        kind: "cpi_yoy",
        period: "2026-04",
        publishedAt: "2026-05-19",
        effectiveFrom: "2026-04-01",
        valueBps: 345n,
        reason: "Scope-isolated provisional adjustment",
        auditDb: auditPool,
        auditEnabled: true,
        ip: "127.0.0.1",
        userAgent: "vitest",
      });

      const sharedView = applyScopedMacroOverrides(
        revisedRows,
        [auditedOverride],
        { workspaceId, scopeId: scopeShared.scope_id },
        "2026-05-19",
      );
      const privView = applyScopedMacroOverrides(
        revisedRows,
        [auditedOverride],
        { workspaceId, scopeId: scopePriv.scope_id },
        "2026-05-19",
      );

      expect(selectYearOnYear(sharedView, "2026-04", "2026-05-19").valueBps).toBe(
        325n,
      );
      expect(selectYearOnYear(privView, "2026-04", "2026-05-19").valueBps).toBe(
        345n,
      );

      // Verify shared public.macro_series was NOT mutated by scoped override
      const dbAfter = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-05-19",
      });
      expect(selectYearOnYear(dbAfter, "2026-04", "2026-05-19").valueBps).toBe(
        325n,
      );

      // Verify audit_events logged MACRO_SCOPE_OVERRIDE strictly for scopePriv
      const auditCheck = await auditPool.query<{
        action: string;
        scope_id: string | null;
        result: string;
      }>(
        `SELECT action, scope_id::text, result
         FROM public.audit_events
         WHERE action = $1`,
        [AUDIT_ACTIONS.MACRO_SCOPE_OVERRIDE],
      );
      expect(auditCheck.rows).toHaveLength(1);
      expect(auditCheck.rows[0]?.scope_id).toBe(scopePriv.scope_id);
      expect(auditCheck.rows[0]?.result).toBe("success");
      const chain = await verifyAuditChain({ db: auditPool, keyring });
      expect(chain.ok).toBe(true);
    } finally {
      unreg();
      unregisterJobHandler(COUNTRY_PACKS_SYNC_MACRO_JOB_KIND);
    }
  }, 60_000);

  it("avoids superseding unchanged periods on new GUS filename, preserves revision order [rev2, rev1], commits macro sync atomically, and enforces override auth/scope", async () => {
    const ownerRes = await adminPool.query<{ id: string }>(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'Macro Owner 2', 'macro-owner2@tresorium.test', true)
       RETURNING id`,
      [crypto.randomUUID()],
    );
    const ownerId = ownerRes.rows[0]!.id;

    const viewerRes = await adminPool.query<{ id: string }>(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'Macro Viewer', 'macro-viewer@tresorium.test', true)
       RETURNING id`,
      [crypto.randomUUID()],
    );
    const viewerId = viewerRes.rows[0]!.id;

    const outsiderRes = await adminPool.query<{ id: string }>(
      `INSERT INTO auth."user" (id, name, email, "emailVerified")
       VALUES ($1::uuid, 'Macro Outsider', 'macro-outsider@tresorium.test', true)
       RETURNING id`,
      [crypto.randomUUID()],
    );
    const outsiderId = outsiderRes.rows[0]!.id;

    const ws1Res = await adminPool.query<{ id: string }>(
      `INSERT INTO public.workspaces (kind, base_currency, timezone, country, enabled_modules)
       VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', '["country_packs"]'::jsonb)
       RETURNING id`,
    );
    const ws1Id = ws1Res.rows[0]!.id;

    const ws2Res = await adminPool.query<{ id: string }>(
      `INSERT INTO public.workspaces (kind, base_currency, timezone, country, enabled_modules)
       VALUES ('household', 'PLN', 'Europe/Warsaw', 'PL', '["country_packs"]'::jsonb)
       RETURNING id`,
    );
    const ws2Id = ws2Res.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO public.memberships (workspace_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'owner', 'active'),
              ($1::uuid, $3::uuid, 'viewer', 'active'),
              ($4::uuid, $5::uuid, 'owner', 'active')`,
      [ws1Id, ownerId, viewerId, ws2Id, outsiderId],
    );

    const ws1SharedRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'shared')
       RETURNING id`,
      [ws1Id, ownerId],
    );
    const ws2PrivRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
       VALUES ($1::uuid, $2::uuid, 'private')
       RETURNING id`,
      [ws2Id, outsiderId],
    );

    const ownerCtx: Ctx = { workspace_id: ws1Id, user_id: ownerId, role: "owner" };
    const viewerCtx: Ctx = { workspace_id: ws1Id, user_id: viewerId, role: "viewer" };
    const ws1Shared: Scope = {
      workspace_id: ws1Id,
      scope_id: ws1SharedRes.rows[0]!.id,
      owner_user_id: ownerId,
      visibility: "shared",
    };
    const foreignScope: Scope = {
      workspace_id: ws2Id,
      scope_id: ws2PrivRes.rows[0]!.id,
      owner_user_id: outsiderId,
      visibility: "private",
    };

    // 1. Re-syncing unchanged observation with a new GUS CSV URL & SHA-256 creates 0 new revisions
    const stableSync1 = await syncMacroSeriesToDb(workerPool, [
      {
        kind: "cpi_yoy",
        period: "2026-07",
        publishedAt: "2026-08-14",
        effectiveFrom: "2026-07-01",
        value: { n: 300n, d: 10000n },
        valueBps: 300n,
        source: "gus:cpi",
        sourceUrl: "https://stat.gov.pl/download/cpi__102026.csv",
        revision: 1,
      },
    ], { sourceSha256: "a".repeat(64) });
    expect(stableSync1).toEqual({
      insertedCount: 1,
      supersededCount: 0,
      skippedCount: 0,
    });

    const stableSync2 = await syncMacroSeriesToDb(workerPool, [
      {
        kind: "cpi_yoy",
        period: "2026-07",
        publishedAt: "2026-08-14",
        effectiveFrom: "2026-07-01",
        value: { n: 300n, d: 10000n },
        valueBps: 300n,
        source: "gus:cpi",
        sourceUrl: "https://stat.gov.pl/download/cpi__112026.csv",
        revision: 1,
      },
    ], { sourceSha256: "b".repeat(64) });
    expect(stableSync2).toEqual({
      insertedCount: 0,
      supersededCount: 0,
      skippedCount: 1,
    });

    // 2. Out-of-order [rev2, rev1] sorts cleanly and later stale rev1 cannot overwrite rev2
    const rev2Obs: Observation = {
      kind: "cpi_yoy",
      period: "2026-08",
      publishedAt: "2026-09-15",
      effectiveFrom: "2026-08-01",
      value: { n: 340n, d: 10000n },
      valueBps: 340n,
      source: "gus:cpi",
      revision: 2,
    };
    const rev1Obs: Observation = {
      kind: "cpi_yoy",
      period: "2026-08",
      publishedAt: "2026-09-01",
      effectiveFrom: "2026-08-01",
      value: { n: 335n, d: 10000n },
      valueBps: 335n,
      source: "gus:cpi",
      revision: 1,
    };
    const orderedSync = await syncMacroSeriesToDb(workerPool, [rev2Obs, rev1Obs]);
    expect(orderedSync).toEqual({
      insertedCount: 2,
      supersededCount: 1,
      skippedCount: 0,
    });

    const staleAttempt = await syncMacroSeriesToDb(workerPool, [
      { ...rev1Obs, value: { n: 333n, d: 10000n }, valueBps: 333n },
    ]);
    expect(staleAttempt).toEqual({
      insertedCount: 0,
      supersededCount: 0,
      skippedCount: 1,
    });

    const augCurrent = await readMacroSeriesFromDb(appPool, {
      country: "PL",
      seriesKind: "cpi_yoy",
      asOf: "2026-09-15",
    });
    expect(selectYearOnYear(augCurrent, "2026-08", "2026-09-15").valueBps).toBe(
      340n,
    );

    // 3. Job handler commits macro_series ONLY inside commit() (disabling mid-flight writes 0 rows & 0 success audits)
    const auditSyncBeforeRes = await auditPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.MACRO_SERIES_SYNC],
    );
    const syncAuditBefore = Number(auditSyncBeforeRes.rows[0]!.cnt);

    const jobRuntime = createJobRuntime({
      pool: workerPool,
      bootstrapDb: bootstrapPool,
      autoStart: false,
    });

    let preparedFetchCount = 0;
    const midFlightProvider: MacroProvider = {
      id: "pl-test-midflight-cpi",
      version: "1.0.0",
      run: async () => {
        preparedFetchCount += 1;
        return [
          {
            kind: "cpi_yoy",
            period: "2026-10",
            publishedAt: "2026-11-13",
            effectiveFrom: "2026-10-01",
            value: { n: 350n, d: 10000n },
            valueBps: 350n,
            source: "gus:cpi",
            revision: 1,
          },
        ];
      },
    };

    const unregMid = registerJobHandler(
      COUNTRY_PACKS_SYNC_MACRO_JOB_KIND,
      createMacroSyncJobHandler({
        providers: [midFlightProvider],
        asOf: "2026-11-15",
        auditDb: auditPool,
      }),
    );

    try {
      const enqMid = await enqueueMacroSync(
        ownerCtx,
        { asOf: "2026-11-15", effectWindow: "2026-11-15:midflight" },
        { pool: appPool, scope: ws1Shared, runtime: jobRuntime },
      );
      expect(enqMid.enqueued).toBe(true);

      const cancelledRun = await runJobWithResult(enqMid.jobId!, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
        onBeforeCommit: async () => {
          // Disable module strictly between prepare() and atomic commit()
          await adminPool.query(
            `UPDATE public.workspaces SET enabled_modules = '[]'::jsonb WHERE id = $1::uuid`,
            [ws1Id],
          );
        },
      });
      expect(cancelledRun.outcome).toBe("cancelled");
      expect(cancelledRun.effectApplied).toBe(false);
      expect(preparedFetchCount).toBe(1);

      // Assert 0 rows inserted for 2026-10 and 0 success audit events emitted
      const octRows = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-11-15",
      });
      expect(octRows.some((r) => r.period === "2026-10")).toBe(false);

      const auditSyncAfterCancelRes = await auditPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
        [AUDIT_ACTIONS.MACRO_SERIES_SYNC],
      );
      expect(Number(auditSyncAfterCancelRes.rows[0]!.cnt)).toBe(syncAuditBefore);

      // Re-enable module and run cleanly -> commit() inserts + emits audited success
      await adminPool.query(
        `UPDATE public.workspaces SET enabled_modules = '["country_packs"]'::jsonb WHERE id = $1::uuid`,
        [ws1Id],
      );
      const enqOk = await enqueueMacroSync(
        ownerCtx,
        { asOf: "2026-11-15", effectWindow: "2026-11-15:ok" },
        { pool: appPool, scope: ws1Shared, runtime: jobRuntime },
      );
      const okRun = await runJobWithResult(enqOk.jobId!, {
        pool: workerPool,
        bootstrapDb: bootstrapPool,
      });
      expect(okRun.outcome).toBe("completed");
      expect(okRun.effectApplied).toBe(true);

      const octRowsAfter = await readMacroSeriesFromDb(appPool, {
        country: "PL",
        seriesKind: "cpi_yoy",
        asOf: "2026-11-15",
      });
      expect(
        selectYearOnYear(octRowsAfter, "2026-10", "2026-11-15").valueBps,
      ).toBe(350n);

      const auditSyncAfterOkRes = await auditPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
        [AUDIT_ACTIONS.MACRO_SERIES_SYNC],
      );
      expect(Number(auditSyncAfterOkRes.rows[0]!.cnt)).toBe(
        syncAuditBefore + 1,
      );
    } finally {
      unregMid();
      unregisterJobHandler(COUNTRY_PACKS_SYNC_MACRO_JOB_KIND);
    }

    // 4. recordAuditedScopedMacroOverride rejects viewer (403) and foreign scope (403) with ZERO audit events
    const overrideAuditBeforeRes = await auditPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.MACRO_SCOPE_OVERRIDE],
    );
    const overrideAuditBefore = Number(overrideAuditBeforeRes.rows[0]!.cnt);

    await expect(
      recordAuditedScopedMacroOverride({
        ctx: viewerCtx,
        pool: appPool,
        actorUserId: viewerId,
        scope: ws1Shared,
        kind: "cpi_yoy",
        period: "2026-07",
        publishedAt: "2026-08-15",
        effectiveFrom: "2026-07-01",
        valueBps: 399n,
        reason: "Viewer forbidden test",
        auditDb: auditPool,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ForbiddenError && err.statusCode === 403,
    );

    await expect(
      recordAuditedScopedMacroOverride({
        ctx: ownerCtx,
        pool: appPool,
        actorUserId: ownerId,
        scope: foreignScope,
        kind: "cpi_yoy",
        period: "2026-07",
        publishedAt: "2026-08-15",
        effectiveFrom: "2026-07-01",
        valueBps: 399n,
        reason: "Foreign scope forbidden test",
        auditDb: auditPool,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ForbiddenError && err.statusCode === 403,
    );

    const overrideAuditAfterForbiddenRes = await auditPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.MACRO_SCOPE_OVERRIDE],
    );
    expect(Number(overrideAuditAfterForbiddenRes.rows[0]!.cnt)).toBe(
      overrideAuditBefore,
    );

    const allowedOverride = await recordAuditedScopedMacroOverride({
      ctx: ownerCtx,
      pool: appPool,
      actorUserId: ownerId,
      scope: ws1Shared,
      kind: "cpi_yoy",
      period: "2026-07",
      publishedAt: "2026-08-15",
      effectiveFrom: "2026-07-01",
      valueBps: 315n,
      reason: "Authorized owner override on visible shared scope",
      auditDb: auditPool,
    });
    expect(allowedOverride.valueBps).toBe(315n);

    const overrideAuditAfterSuccessRes = await auditPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.MACRO_SCOPE_OVERRIDE],
    );
    expect(Number(overrideAuditAfterSuccessRes.rows[0]!.cnt)).toBe(
      overrideAuditBefore + 1,
    );
  }, 60_000);
});
