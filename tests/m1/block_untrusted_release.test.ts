import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const RELEASE_MODULE_PATH = path.join(REPO_ROOT, "tests/release.mjs");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");

interface PlatformSbomSummary {
  platform: string;
  format: string;
  digest: string;
  componentCount: number;
}

interface ReleaseTrustInput {
  imageRef: string;
  expectedDigest: string;
  signedDigest: string | null;
  signatureVerified: boolean;
  cosignVersion: string;
  trivyVersion: string;
  oidcIssuer: string | null;
  workflowIdentity: string | null;
  sbomPresent: boolean;
  sbomFormat: string | null;
  sbomDigest: string | null;
  sbomComponentCount: number;
  sboms?: PlatformSbomSummary[];
  unresolvedHighCritical: number;
  sourceRevision: string | null;
  sourceUrl: string | null;
  expectedRepository?: string;
}

interface ReleaseTrustOptions {
  expectedRepository?: string;
}

interface ReleaseTrustDecision {
  allowed: boolean;
  reasons: string[];
}

interface WorkflowAuditResult {
  filename: string;
  triggers: string[];
  hasPullRequestTrigger: boolean;
  usesPullRequestTarget: boolean;
  isTagOnlyRelease: boolean;
  hasExplicitTopLevelPermissions: boolean;
  writePermissions: string[];
  topLevelWritePermissions: string[];
  jobWritePermissions: string[];
  unpinnedActions: string[];
  unpinnedImages: string[];
  errors: string[];
}

interface ComposeAuditResult {
  services: string[];
  hasRedis: boolean;
  hasExternalHostingCall: boolean;
  unpinnedImages: string[];
  usesDockerSecrets: boolean;
  usesInternalNetwork: boolean;
  errors: string[];
}

interface DockerfileAuditResult {
  baseImages: string[];
  unpinnedImages: string[];
  errors: string[];
}

interface RepoAuditResult {
  ok: boolean;
  errors: string[];
  workflows: WorkflowAuditResult[];
  compose: ComposeAuditResult;
  dockerfile: DockerfileAuditResult;
}

interface SarifEvaluationResult {
  ok: boolean;
  fileCount: number;
  errorCount: number;
  errors: string[];
}

interface ReleaseGateModule {
  TRUSTED_OIDC_ISSUER: string;
  DEFAULT_EXPECTED_REPOSITORY: string;
  REQUIRED_TRIVY_VERSION: string;
  REQUIRED_COSIGN_VERSION: string;
  REQUIRED_PLATFORMS: readonly string[];
  validateReleaseTag: (tag: string) => boolean;
  evaluateReleaseTrust: (
    input: ReleaseTrustInput,
    options?: ReleaseTrustOptions,
  ) => ReleaseTrustDecision;
  evaluateSarifDocument: (doc: unknown, filename?: string) => SarifEvaluationResult;
  evaluateSarifDirectory: (dirPath: string) => SarifEvaluationResult;
  countTrivyHighCritical: (reports: unknown[]) => number;
  parseCosignVerificationOutput: (
    verifyEntries: unknown,
    bundleDoc?: unknown,
  ) => {
    signatureVerified: boolean;
    signedDigest: string | null;
    oidcIssuer: string | null;
    workflowIdentity: string | null;
  };
  auditWorkflowSecurity: (
    workflowYaml: string,
    filename?: string,
  ) => WorkflowAuditResult;
  auditComposeIsolation: (composeYaml: string) => ComposeAuditResult;
  auditDockerfileDigests: (dockerfileContent: string) => DockerfileAuditResult;
  auditRepositorySupplyChain: (repoRoot: string) => RepoAuditResult;
}

async function loadReleaseGate(): Promise<ReleaseGateModule> {
  if (!fs.existsSync(RELEASE_MODULE_PATH)) {
    throw new Error(`Missing release gate module: ${RELEASE_MODULE_PATH}`);
  }
  const mod = (await import(
    pathToFileURL(RELEASE_MODULE_PATH).href
  )) as ReleaseGateModule;
  return mod;
}

function makeTrustedReleaseInput(
  overrides: Partial<ReleaseTrustInput> = {},
): ReleaseTrustInput {
  const digest =
    "sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f";
  return {
    imageRef: `ghcr.io/tresorium/tresorium@${digest}`,
    expectedDigest: digest,
    signedDigest: digest,
    signatureVerified: true,
    cosignVersion: "3.1.6",
    trivyVersion: "0.77.0",
    oidcIssuer: "https://token.actions.githubusercontent.com",
    workflowIdentity:
      "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
    sbomPresent: true,
    sbomFormat: "cyclonedx",
    sbomDigest: digest,
    sbomComponentCount: 284,
    sboms: [
      {
        platform: "linux/amd64",
        format: "cyclonedx",
        digest,
        componentCount: 142,
      },
      {
        platform: "linux/arm64",
        format: "cyclonedx",
        digest,
        componentCount: 142,
      },
    ],
    unresolvedHighCritical: 0,
    sourceRevision: "a090c441234567890abcdef1234567890abcdef1",
    sourceUrl:
      "https://github.com/tresorium/tresorium/archive/refs/tags/v0.1.0.tar.gz",
    ...overrides,
  };
}

describe("M1-21 block_untrusted_release", () => {
  describe("release trust policy gate (Cosign 3.1.6 OIDC, digest, multi-arch SBOM, Trivy 0.77.0)", () => {
    it("allows a fully verified tagged release with matching digest, OIDC signature, multi-arch CycloneDX SBOMs, zero High/Critical CVEs, and corresponding source", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();
      const decision = evaluateReleaseTrust(makeTrustedReleaseInput());

      expect(decision.allowed).toBe(true);
      expect(decision.reasons).toEqual([]);
    });

    it("blocks an unsigned image", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();
      const { allowed, reasons } = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          signatureVerified: false,
          signedDigest: null,
        }),
      );

      expect(allowed).toBe(false);
      expect(reasons.join(" ")).toMatch(/signature|unsigned/i);
    });

    it("blocks an altered image digest (signature digest mismatch, SBOM digest mismatch, and tag-only digest)", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();
      const alteredDigest =
        "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

      const sigMismatch = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          signedDigest: alteredDigest,
        }),
      );
      expect(sigMismatch.allowed).toBe(false);
      expect(sigMismatch.reasons.join(" ")).toMatch(/digest/i);

      const sbomMismatch = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sbomDigest: alteredDigest,
        }),
      );
      expect(sbomMismatch.allowed).toBe(false);
      expect(sbomMismatch.reasons.join(" ")).toMatch(/sbom.*digest|digest/i);

      const tagOnlyDigest = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          expectedDigest: "v0.1.0",
          signedDigest: "v0.1.0",
          sbomDigest: "v0.1.0",
        }),
      );
      expect(tagOnlyDigest.allowed).toBe(false);
    });

    it("blocks a release with missing, empty, or single-architecture-only SBOM", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();
      const missingSbom = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sbomPresent: false,
          sbomDigest: null,
          sbomComponentCount: 0,
          sboms: [],
        }),
      );
      expect(missingSbom.allowed).toBe(false);
      expect(missingSbom.reasons.join(" ")).toMatch(/sbom/i);

      const emptySbom = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sbomPresent: true,
          sbomComponentCount: 0,
        }),
      );
      expect(emptySbom.allowed).toBe(false);

      const amd64OnlySbom = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sboms: [
            {
              platform: "linux/amd64",
              format: "cyclonedx",
              digest:
                "sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f",
              componentCount: 142,
            },
          ],
        }),
      );
      expect(amd64OnlySbom.allowed).toBe(false);
      expect(amd64OnlySbom.reasons.join(" ")).toMatch(/linux\/arm64/i);
    });

    it("blocks untrusted OIDC issuer, attacker GitHub forks, non-tag / wrong workflow identities, and arbitrary source URLs", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();
      const digest =
        "sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f";

      const badIssuer = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          oidcIssuer: "https://untrusted.issuer.example",
        }),
      );
      expect(badIssuer.allowed).toBe(false);
      expect(badIssuer.reasons.join(" ")).toMatch(/issuer/i);

      const attackerFork = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          expectedRepository: "attacker/tresorium",
          imageRef: `ghcr.io/attacker/tresorium@${digest}`,
          workflowIdentity:
            "https://github.com/attacker/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
          sourceUrl:
            "https://github.com/attacker/tresorium/archive/refs/tags/v0.1.0.tar.gz",
        }),
      );
      expect(attackerFork.allowed).toBe(false);
      expect(attackerFork.reasons.join(" ")).toMatch(/tresorium\/tresorium|repository|workflow/i);

      const evilSourceUrl = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sourceUrl: "https://evil.example/src.tar.gz",
        }),
      );
      expect(evilSourceUrl.allowed).toBe(false);
      expect(evilSourceUrl.reasons.join(" ")).toMatch(/source/i);

      const mismatchedTagSourceUrl = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          sourceUrl:
            "https://github.com/tresorium/tresorium/archive/refs/tags/v9.9.9.tar.gz",
        }),
      );
      expect(mismatchedTagSourceUrl.allowed).toBe(false);
      expect(mismatchedTagSourceUrl.reasons.join(" ")).toMatch(/source|tag/i);

      const explicitForkAllowed = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          imageRef: `ghcr.io/myorg/tresorium-fork@${digest}`,
          workflowIdentity:
            "https://github.com/myorg/tresorium-fork/.github/workflows/release.yml@refs/tags/v0.1.0",
          sourceUrl:
            "https://github.com/myorg/tresorium-fork/archive/refs/tags/v0.1.0.tar.gz",
        }),
        { expectedRepository: "myorg/tresorium-fork" },
      );
      expect(explicitForkAllowed.allowed).toBe(true);

      const branchRef = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          workflowIdentity:
            "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/heads/main",
        }),
      );
      expect(branchRef.allowed).toBe(false);
      expect(branchRef.reasons.join(" ")).toMatch(/workflow|tag/i);

      const wrongWorkflow = evaluateReleaseTrust(
        makeTrustedReleaseInput({
          workflowIdentity:
            "https://github.com/tresorium/tresorium/.github/workflows/verify.yml@refs/tags/v0.1.0",
        }),
      );
      expect(wrongWorkflow.allowed).toBe(false);
    });

    it("blocks unresolved High/Critical Trivy findings, wrong tool versions, or missing AGPL corresponding source", async () => {
      const { evaluateReleaseTrust } = await loadReleaseGate();

      const withHighCve = evaluateReleaseTrust(
        makeTrustedReleaseInput({ unresolvedHighCritical: 1 }),
      );
      expect(withHighCve.allowed).toBe(false);
      expect(withHighCve.reasons.join(" ")).toMatch(/high|critical|trivy/i);

      const wrongTrivy = evaluateReleaseTrust(
        makeTrustedReleaseInput({ trivyVersion: "0.50.0" }),
      );
      expect(wrongTrivy.allowed).toBe(false);

      const wrongCosign = evaluateReleaseTrust(
        makeTrustedReleaseInput({ cosignVersion: "2.4.0" }),
      );
      expect(wrongCosign.allowed).toBe(false);

      const missingSource = evaluateReleaseTrust(
        makeTrustedReleaseInput({ sourceRevision: null, sourceUrl: null }),
      );
      expect(missingSource.allowed).toBe(false);
      expect(missingSource.reasons.join(" ")).toMatch(/source/i);
    });

    it("validates exact semver release tags and parses real Trivy JSON and Cosign verify JSON outputs", async () => {
      const {
        validateReleaseTag,
        countTrivyHighCritical,
        parseCosignVerificationOutput,
      } = await loadReleaseGate();

      expect(validateReleaseTag("v0.1.0")).toBe(true);
      expect(validateReleaseTag("v1.2.3-rc.1")).toBe(true);
      expect(validateReleaseTag("v0.1.0.extra")).toBe(false);
      expect(validateReleaseTag("v0.1.0_bad")).toBe(false);
      expect(validateReleaseTag("0.1.0")).toBe(false);
      expect(validateReleaseTag("main")).toBe(false);

      expect(
        countTrivyHighCritical([
          {
            Results: [
              {
                Vulnerabilities: [
                  { VulnerabilityID: "CVE-2026-0001", Severity: "LOW" },
                  { VulnerabilityID: "CVE-2026-0002", Severity: "MEDIUM" },
                ],
              },
            ],
          },
        ]),
      ).toBe(0);

      expect(
        countTrivyHighCritical([
          {
            Results: [
              {
                Vulnerabilities: [
                  { VulnerabilityID: "CVE-2026-0003", Severity: "HIGH" },
                ],
              },
            ],
          },
          {
            Results: [
              {
                Vulnerabilities: [
                  { VulnerabilityID: "CVE-2026-0004", Severity: "CRITICAL" },
                ],
              },
            ],
          },
        ]),
      ).toBe(2);

      const digest =
        "sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f";
      const parsedCosign = parseCosignVerificationOutput([
        {
          critical: {
            identity: { "docker-reference": "ghcr.io/tresorium/tresorium" },
            image: { "docker-manifest-digest": digest },
            type: "https://sigstore.dev/cosign/sign/v1",
          },
          optional: {
            Issuer: "https://token.actions.githubusercontent.com",
            Subject:
              "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
          },
        },
      ]);
      expect(parsedCosign.signatureVerified).toBe(true);
      expect(parsedCosign.signedDigest).toBe(digest);
      expect(parsedCosign.oidcIssuer).toBe(
        "https://token.actions.githubusercontent.com",
      );
      expect(parsedCosign.workflowIdentity).toBe(
        "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
      );

      // Cosign v3 NewBundleFormat: verify output has empty optional; issuer & workflow SAN come from X.509 Fulcio cert in bundle
      const tmpCertDir = fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-fulcio-"));
      try {
        const cfgPath = path.join(tmpCertDir, "ext.cnf");
        const certDerPath = path.join(tmpCertDir, "cert.der");
        fs.writeFileSync(
          cfgPath,
          `[req]
distinguished_name = dn
x509_extensions = v3_ext
prompt = no
[dn]
CN = fulcio-test
[v3_ext]
subjectAltName = URI:https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0
1.3.6.1.4.1.57264.1.8 = ASN1:UTF8String:https://token.actions.githubusercontent.com
`,
        );
        await execFileAsync("openssl", [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:P-256",
          "-nodes",
          "-keyout",
          path.join(tmpCertDir, "key.pem"),
          "-out",
          certDerPath,
          "-outform",
          "DER",
          "-days",
          "1",
          "-config",
          cfgPath,
        ]);
        const rawBytes = fs.readFileSync(certDerPath).toString("base64");
        const bundleDoc = {
          verificationMaterial: { certificate: { rawBytes } },
          dsseEnvelope: {
            payload: Buffer.from(
              JSON.stringify({
                subject: [
                  {
                    name: "ghcr.io/tresorium/tresorium",
                    digest: { sha256: digest.slice("sha256:".length) },
                  },
                ],
              }),
            ).toString("base64"),
          },
        };
        const fromBundle = parseCosignVerificationOutput(
          [{ critical: { image: { "docker-manifest-digest": digest } }, optional: {} }],
          bundleDoc,
        );
        expect(fromBundle.signatureVerified).toBe(true);
        expect(fromBundle.signedDigest).toBe(digest);
        expect(fromBundle.oidcIssuer).toBe(
          "https://token.actions.githubusercontent.com",
        );
        expect(fromBundle.workflowIdentity).toBe(
          "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
        );

        // Digest mismatch between cosign verify output and bundle DSSE subject must fail closed
        const tampered = parseCosignVerificationOutput(
          [
            {
              critical: {
                image: {
                  "docker-manifest-digest":
                    "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                },
              },
              optional: {},
            },
          ],
          bundleDoc,
        );
        expect(tampered.signatureVerified).toBe(false);

        // Missing or malformed dsseEnvelope on a supplied bundle must fail closed even if X.509 cert is valid
        const missingDsse = parseCosignVerificationOutput(
          [{ critical: { image: { "docker-manifest-digest": digest } }, optional: {} }],
          { verificationMaterial: { certificate: { rawBytes } } },
        );
        expect(missingDsse.signatureVerified).toBe(false);
        expect(missingDsse.signedDigest).toBeNull();

        const malformedDsse = parseCosignVerificationOutput(
          [{ critical: { image: { "docker-manifest-digest": digest } }, optional: {} }],
          {
            verificationMaterial: { certificate: { rawBytes } },
            dsseEnvelope: { payload: "bm90LWpzb24=" }, // "not-json"
          },
        );
        expect(malformedDsse.signatureVerified).toBe(false);
        expect(malformedDsse.signedDigest).toBeNull();
      } finally {
        fs.rmSync(tmpCertDir, { recursive: true, force: true });
      }
    });

    it("enforces SARIF 2.1.0 error detection across result.level, tool.driver.rules, and tool.extensions[].rules", async () => {
      const { evaluateSarifDocument, evaluateSarifDirectory } =
        await loadReleaseGate();

      const driverRuleErrorSarif = {
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: {
                name: "CodeQL",
                rules: [
                  {
                    id: "js/sql-injection",
                    defaultConfiguration: { level: "error" },
                  },
                ],
              },
            },
            results: [
              {
                ruleId: "js/sql-injection",
                message: { text: "Unsanitized input flows into SQL query." },
              },
            ],
          },
        ],
      };
      const driverEval = evaluateSarifDocument(
        driverRuleErrorSarif,
        "driver.sarif",
      );
      expect(driverEval.ok).toBe(false);
      expect(driverEval.errorCount).toBe(1);

      const extensionRuleErrorSarif = {
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: { name: "CodeQL", rules: [] },
              extensions: [
                {
                  name: "codeql/javascript-queries",
                  rules: [
                    {
                      id: "js/prototype-polluting-assignment",
                      defaultConfiguration: { level: "error" },
                    },
                  ],
                },
              ],
            },
            results: [
              {
                ruleId: "js/prototype-polluting-assignment",
                message: { text: "Prototype pollution risk." },
              },
            ],
          },
        ],
      };
      const extEval = evaluateSarifDocument(
        extensionRuleErrorSarif,
        "ext.sarif",
      );
      expect(extEval.ok).toBe(false);
      expect(extEval.errorCount).toBe(1);

      const warningOnlySarif = {
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: {
                name: "CodeQL",
                rules: [
                  {
                    id: "js/unused-local",
                    defaultConfiguration: { level: "warning" },
                  },
                ],
              },
            },
            results: [
              {
                ruleId: "js/unused-local",
                message: { text: "Unused local variable." },
              },
            ],
          },
        ],
      };
      expect(evaluateSarifDocument(warningOnlySarif, "warn.sarif").ok).toBe(
        true,
      );

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-sarif-"));
      try {
        expect(evaluateSarifDirectory(tmpDir).ok).toBe(false);
        fs.writeFileSync(
          path.join(tmpDir, "js.sarif"),
          JSON.stringify(driverRuleErrorSarif),
        );
        expect(evaluateSarifDirectory(tmpDir).ok).toBe(false);
        fs.writeFileSync(
          path.join(tmpDir, "js.sarif"),
          JSON.stringify(warningOnlySarif),
        );
        expect(evaluateSarifDirectory(tmpDir).ok).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("enforces the trust gate via CLI (--verify and --build-and-verify from real tool outputs)", async () => {
      await loadReleaseGate();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tresorium-rel-"));
      try {
        const digest =
          "sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f";
        const goodPath = path.join(tmpDir, "trusted.json");
        const badPath = path.join(tmpDir, "unsigned.json");
        const attackerPath = path.join(tmpDir, "attacker-fork.json");
        fs.writeFileSync(
          goodPath,
          JSON.stringify(makeTrustedReleaseInput(), null, 2),
        );
        fs.writeFileSync(
          badPath,
          JSON.stringify(
            makeTrustedReleaseInput({ signatureVerified: false }),
            null,
            2,
          ),
        );
        fs.writeFileSync(
          attackerPath,
          JSON.stringify(
            makeTrustedReleaseInput({
              expectedRepository: "attacker/tresorium",
              imageRef: `ghcr.io/attacker/tresorium@${digest}`,
              workflowIdentity:
                "https://github.com/attacker/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
              sourceUrl:
                "https://github.com/attacker/tresorium/archive/refs/tags/v0.1.0.tar.gz",
            }),
            null,
            2,
          ),
        );

        const okRun = await execFileAsync(process.execPath, [
          RELEASE_MODULE_PATH,
          "--verify",
          goodPath,
        ]);
        expect(okRun.stdout).toMatch(/ALLOWED/i);

        let failedExitCode = 0;
        try {
          await execFileAsync(process.execPath, [
            RELEASE_MODULE_PATH,
            "--verify",
            badPath,
          ]);
        } catch (err) {
          failedExitCode = (err as { code?: number }).code ?? 1;
        }
        expect(failedExitCode).not.toBe(0);

        let attackerExitCode = 0;
        try {
          await execFileAsync(process.execPath, [
            RELEASE_MODULE_PATH,
            "--verify",
            attackerPath,
          ]);
        } catch (err) {
          attackerExitCode = (err as { code?: number }).code ?? 1;
        }
        expect(attackerExitCode).not.toBe(0);

        // End-to-end --build-and-verify from real Cosign/Trivy/SBOM files
        const cosignVerifyPath = path.join(tmpDir, "cosign-verify.json");
        const trivyAmd64Path = path.join(tmpDir, "trivy-amd64.json");
        const trivyArm64Path = path.join(tmpDir, "trivy-arm64.json");
        const sbomAmd64Path = path.join(tmpDir, "sbom-amd64.cdx.json");
        const sbomArm64Path = path.join(tmpDir, "sbom-arm64.cdx.json");
        const outManifestPath = path.join(tmpDir, "release-manifest.json");

        fs.writeFileSync(
          cosignVerifyPath,
          JSON.stringify([
            {
              critical: {
                identity: { "docker-reference": "ghcr.io/tresorium/tresorium" },
                image: { "docker-manifest-digest": digest },
              },
              optional: {
                Issuer: "https://token.actions.githubusercontent.com",
                Subject:
                  "https://github.com/tresorium/tresorium/.github/workflows/release.yml@refs/tags/v0.1.0",
              },
            },
          ]),
        );
        fs.writeFileSync(
          trivyAmd64Path,
          JSON.stringify({ Results: [{ Vulnerabilities: [] }] }),
        );
        fs.writeFileSync(
          trivyArm64Path,
          JSON.stringify({ Results: [{ Vulnerabilities: [] }] }),
        );
        fs.writeFileSync(
          sbomAmd64Path,
          JSON.stringify({
            bomFormat: "CycloneDX",
            components: [{ name: "node" }],
          }),
        );
        fs.writeFileSync(
          sbomArm64Path,
          JSON.stringify({
            bomFormat: "CycloneDX",
            components: [{ name: "node" }, { name: "re2" }],
          }),
        );

        const buildOk = await execFileAsync(process.execPath, [
          RELEASE_MODULE_PATH,
          "--build-and-verify",
          "--out",
          outManifestPath,
          "--image-ref",
          `ghcr.io/tresorium/tresorium@${digest}`,
          "--digest",
          digest,
          "--repo",
          "tresorium/tresorium",
          "--tag",
          "v0.1.0",
          "--commit",
          "a090c441234567890abcdef1234567890abcdef1",
          "--cosign-version",
          "3.1.6",
          "--trivy-version",
          "0.77.0",
          "--cosign-verify",
          cosignVerifyPath,
          "--trivy-report",
          trivyAmd64Path,
          "--trivy-report",
          trivyArm64Path,
          "--sbom",
          `linux/amd64=${sbomAmd64Path}`,
          "--sbom",
          `linux/arm64=${sbomArm64Path}`,
        ]);
        expect(buildOk.stdout).toMatch(/ALLOWED/i);
        const generated = JSON.parse(
          fs.readFileSync(outManifestPath, "utf8"),
        ) as ReleaseTrustInput;
        expect(generated.unresolvedHighCritical).toBe(0);
        expect(generated.sbomComponentCount).toBe(3);

        // Now inject a real HIGH CVE into Trivy JSON and verify CLI blocks
        fs.writeFileSync(
          trivyArm64Path,
          JSON.stringify({
            Results: [
              {
                Vulnerabilities: [
                  { VulnerabilityID: "CVE-2026-9999", Severity: "HIGH" },
                ],
              },
            ],
          }),
        );
        let buildBlockedCode = 0;
        try {
          await execFileAsync(process.execPath, [
            RELEASE_MODULE_PATH,
            "--build-and-verify",
            "--out",
            outManifestPath,
            "--image-ref",
            `ghcr.io/tresorium/tresorium@${digest}`,
            "--digest",
            digest,
            "--repo",
            "tresorium/tresorium",
            "--tag",
            "v0.1.0",
            "--commit",
            "a090c441234567890abcdef1234567890abcdef1",
            "--cosign-version",
            "3.1.6",
            "--trivy-version",
            "0.77.0",
            "--cosign-verify",
            cosignVerifyPath,
            "--trivy-report",
            trivyAmd64Path,
            "--trivy-report",
            trivyArm64Path,
            "--sbom",
            `linux/amd64=${sbomAmd64Path}`,
            "--sbom",
            `linux/arm64=${sbomArm64Path}`,
          ]);
        } catch (err) {
          buildBlockedCode = (err as { code?: number }).code ?? 1;
        }
        expect(buildBlockedCode).not.toBe(0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("fork-PR workflow permissions and YAML-AST SHA/digest pinning", () => {
    it("detects unsafe write permissions, missing permissions block, pull_request_target, multiline/shorthand docker images, container/env images, non-2-space indent, and flow syntax", async () => {
      const { auditWorkflowSecurity } = await loadReleaseGate();

      // 1. Missing top-level permissions on pull_request workflow
      const missingPerms = auditWorkflowSecurity(
        `
name: Missing Perms
on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`,
        "missing-perms.yml",
      );
      expect(missingPerms.hasExplicitTopLevelPermissions).toBe(false);
      expect(missingPerms.writePermissions.length).toBeGreaterThan(0);
      expect(missingPerms.errors.join(" ")).toMatch(/permissions/i);

      // 2. Multiline \-continued docker run + Docker Hub shorthand image + env image + job container
      const trickyImages = auditWorkflowSecurity(
        `
name: Tricky Images
on:
  pull_request: {}
permissions:
  contents: read
env:
  BASE_IMAGE: node:26.15.0-bookworm-slim
jobs:
  build:
    runs-on: ubuntu-latest
    container: node:26
    services:
      pg:
        image: postgres:18.7-alpine
    steps:
      - uses: actions/checkout@v4
      - run: |
          docker run --rm \\
            -v "$PWD:/repo:ro" \\
            ghcr.io/trufflesecurity/trufflehog:3.100.1 \\
            filesystem /repo
      - run: docker run --rm alpine:latest echo hi
      - run: docker pull redis:7-alpine
`,
        "tricky.yml",
      );
      expect(trickyImages.unpinnedActions).toContain("actions/checkout@v4");
      expect(trickyImages.unpinnedImages).toContain("node:26.15.0-bookworm-slim");
      expect(trickyImages.unpinnedImages).toContain("node:26");
      expect(trickyImages.unpinnedImages).toContain("postgres:18.7-alpine");
      expect(trickyImages.unpinnedImages).toContain(
        "ghcr.io/trufflesecurity/trufflehog:3.100.1",
      );
      expect(trickyImages.unpinnedImages).toContain("alpine:latest");
      expect(trickyImages.unpinnedImages).toContain("redis:7-alpine");

      // 3. 4-space indentation, flow permissions, and key-aligned sequence dashes
      const nonTwoSpace = auditWorkflowSecurity(
        `
name: Four Space
on:
    pull_request_target:
    pull_request:
permissions: { contents: read, security-events: write }
jobs:
    build:
        runs-on: ubuntu-latest
        permissions:
            packages: write
        steps:
            - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`,
        "four-space.yml",
      );
      expect(nonTwoSpace.hasPullRequestTrigger).toBe(true);
      expect(nonTwoSpace.usesPullRequestTarget).toBe(true);
      expect(nonTwoSpace.writePermissions).toContain(
        "top-level:security-events:write",
      );
      expect(nonTwoSpace.writePermissions).toContain("job:build:packages:write");

      // 4. Key-aligned branches under push must fail tag-only check
      const branchRelease = auditWorkflowSecurity(
        `
name: Bad Release
on:
  push:
    tags:
    - "v*"
    branches:
    - main
permissions:
  contents: read
jobs:
  rel:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`,
        "bad-release.yml",
      );
      expect(branchRelease.isTagOnlyRelease).toBe(false);

      // 5. `--` before docker image ref must still extract & flag unpinned image
      const doubleDashDocker = auditWorkflowSecurity(
        `
name: Double Dash Docker
on: pull_request
permissions:
  contents: read
jobs:
  run-img:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - run: docker run --rm -- alpine:latest echo hi
      - run: docker pull -- redis:7-alpine
`,
        "double-dash.yml",
      );
      expect(doubleDashDocker.unpinnedImages).toContain("alpine:latest");
      expect(doubleDashDocker.unpinnedImages).toContain("redis:7-alpine");

      // 6. Null, array, non-string/non-object, or unrecognized string `permissions:` must fail closed
      for (const [label, permBlock] of [
        ["null permissions", "permissions:"],
        ["array permissions", "permissions:\n  - read-all"],
        ["number permissions", "permissions: 123"],
        ["unrecognized string permissions", "permissions: all"],
      ] as const) {
        const badPerms = auditWorkflowSecurity(
          `
name: Bad Perms
on: pull_request
${permBlock}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`,
          `${label}.yml`,
        );
        expect(badPerms.hasExplicitTopLevelPermissions, label).toBe(false);
        expect(badPerms.errors.length, label).toBeGreaterThan(0);
        expect(badPerms.writePermissions.length, label).toBeGreaterThan(0);
      }

      const nullJobPerms = auditWorkflowSecurity(
        `
name: Null Job Perms
on: pull_request
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`,
        "null-job-perms.yml",
      );
      expect(nullJobPerms.errors.length).toBeGreaterThan(0);
      expect(nullJobPerms.jobWritePermissions.length).toBeGreaterThan(0);

      // 7. Empty image prefix `@sha256:<64hex>` must NOT pass digest pinning check
      const bareDigest =
        "@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f";
      const emptyPrefixWorkflow = auditWorkflowSecurity(
        `
name: Empty Prefix Image
on: pull_request
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    container: "${bareDigest}"
    steps:
      - uses: docker://${bareDigest}
      - run: docker run --rm ${bareDigest} echo hi
`,
        "empty-prefix.yml",
      );
      expect(emptyPrefixWorkflow.unpinnedImages).toContain(bareDigest);
      expect(emptyPrefixWorkflow.unpinnedImages).toContain(
        `docker://${bareDigest}`,
      );
    });

    it("grants zero write permissions in every pull_request workflow (verify.yml and rls.yml) and pins every action by 40-hex SHA and image by @sha256 digest", async () => {
      const { auditWorkflowSecurity } = await loadReleaseGate();
      const verifyPath = path.join(WORKFLOWS_DIR, "verify.yml");
      expect(fs.existsSync(verifyPath)).toBe(true);

      const workflowFiles = fs
        .readdirSync(WORKFLOWS_DIR)
        .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
        .sort();
      expect(workflowFiles).toContain("verify.yml");
      expect(workflowFiles).toContain("rls.yml");

      for (const file of workflowFiles) {
        const content = fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
        const audit = auditWorkflowSecurity(content, file);
        expect(audit.hasExplicitTopLevelPermissions).toBe(true);
        expect(audit.usesPullRequestTarget).toBe(false);
        expect(audit.unpinnedActions).toEqual([]);
        expect(audit.unpinnedImages).toEqual([]);

        if (audit.hasPullRequestTrigger) {
          const writePermissions = audit.writePermissions;
          expect(writePermissions).toEqual([]);
        }
      }
    });

    it("verifies .github/workflows/verify.yml scans clean checkout before pnpm install with --no-verification & exclusions, runs CodeQL SARIF gate, Trivy 0.77.0, OpenAPI drift, pnpm verify, pnpm test:rls, and Compose smoke", async () => {
      const verifyPath = path.join(WORKFLOWS_DIR, "verify.yml");
      expect(fs.existsSync(verifyPath)).toBe(true);
      const content = fs.readFileSync(verifyPath, "utf8");
      const parsed = parseYaml(content) as {
        jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
      };

      expect(content).toContain("pnpm install --frozen-lockfile");
      expect(content).toContain("pnpm audit");
      expect(content).toContain("--no-verification");
      expect(content).toContain("--exclude-paths");
      expect(content).toContain("github/codeql-action/init@");
      expect(content).toContain("github/codeql-action/analyze@");
      expect(content).toContain("tests/release.mjs --check-sarif");
      expect(content).toContain("v0.77.0");
      expect(content).toContain("HIGH,CRITICAL");
      expect(content).toContain("pnpm verify");
      expect(content).toContain("pnpm test:rls");
      expect(content).toContain("boot_two_services.test.mjs");
      expect(content).toContain("openapi.json");

      // TruffleHog secret scan must run BEFORE pnpm install in supply-chain-and-secrets
      const scSteps = parsed.jobs["supply-chain-and-secrets"]?.steps ?? [];
      const truffleIdx = scSteps.findIndex((s) =>
        (s.run ?? "").includes("trufflehog"),
      );
      const installIdx = scSteps.findIndex((s) =>
        (s.run ?? "").includes("pnpm install"),
      );
      expect(truffleIdx).toBeGreaterThanOrEqual(0);
      expect(installIdx).toBeGreaterThan(truffleIdx);
    });

    it("verifies .github/workflows/release.yml pushes untagged digest first, scans & generates multi-arch SBOMs, signs & verifies real Cosign/Trivy evidence BEFORE publishing tags or GitHub Release, enforces CodeQL SARIF gate, and runs native amd64 + arm64 Compose smoke", async () => {
      const { auditWorkflowSecurity } = await loadReleaseGate();
      const releasePath = path.join(WORKFLOWS_DIR, "release.yml");
      expect(fs.existsSync(releasePath)).toBe(true);
      const content = fs.readFileSync(releasePath, "utf8");
      const parsed = parseYaml(content) as {
        jobs: Record<
          string,
          {
            strategy?: {
              matrix?: { include?: Array<{ platform?: string; runner?: string }> };
            };
            steps?: Array<{
              id?: string;
              name?: string;
              uses?: string;
              with?: Record<string, unknown>;
              run?: string;
            }>;
          }
        >;
      };

      const audit = auditWorkflowSecurity(content, "release.yml");
      expect(audit.hasExplicitTopLevelPermissions).toBe(true);
      expect(audit.hasPullRequestTrigger).toBe(false);
      expect(audit.usesPullRequestTarget).toBe(false);
      expect(audit.isTagOnlyRelease).toBe(true);
      expect(audit.topLevelWritePermissions).toEqual([]);
      expect(audit.unpinnedActions).toEqual([]);
      expect(audit.unpinnedImages).toEqual([]);

      // Tag semver validation + CodeQL SARIF gate on release
      expect(content).toContain("tests/release.mjs --validate-tag");
      expect(content).toContain("tests/release.mjs --check-sarif");

      // Native amd64 + arm64 Compose smoke matrix (no QEMU Compose loop)
      const smokeJob = parsed.jobs["compose-smoke-multiarch"];
      expect(smokeJob).toBeDefined();
      const matrixEntries = smokeJob?.strategy?.matrix?.include ?? [];
      expect(matrixEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            platform: "linux/amd64",
            runner: "ubuntu-latest",
          }),
          expect.objectContaining({
            platform: "linux/arm64",
            runner: "ubuntu-24.04-arm",
          }),
        ]),
      );
      expect(content).not.toContain("DOCKER_DEFAULT_PLATFORM");

      // Build step must push untagged by digest ONLY (no tags: on build-push-action)
      const relSteps = parsed.jobs["build-scan-sign-release"]?.steps ?? [];
      const buildIdx = relSteps.findIndex((s) =>
        (s.uses ?? "").startsWith("docker/build-push-action@"),
      );
      expect(buildIdx).toBeGreaterThanOrEqual(0);
      const buildWith = relSteps[buildIdx]?.with ?? {};
      expect(buildWith.tags).toBeUndefined();
      expect(String(buildWith.outputs ?? "")).toContain("push-by-digest=true");

      // Strict step ordering: build (untagged digest) -> Trivy scans -> multi-arch SBOMs -> Cosign sign -> Cosign verify -> --build-and-verify gate -> imagetools tag publish -> GitHub Release
      const trivyScanIdx = relSteps.findIndex(
        (s) =>
          (s.run ?? "").includes("trivy image --platform linux/amd64") &&
          (s.run ?? "").includes("trivy image --platform linux/arm64"),
      );
      const sbomIdx = relSteps.findIndex(
        (s) =>
          (s.run ?? "").includes("--format cyclonedx") &&
          (s.run ?? "").includes("linux/amd64") &&
          (s.run ?? "").includes("linux/arm64"),
      );
      const signIdx = relSteps.findIndex((s) =>
        (s.run ?? "").includes("cosign sign"),
      );
      const verifyIdx = relSteps.findIndex((s) =>
        (s.run ?? "").includes("cosign verify"),
      );
      const gateIdx = relSteps.findIndex((s) =>
        (s.run ?? "").includes("tests/release.mjs --build-and-verify"),
      );
      const tagPublishIdx = relSteps.findIndex((s) =>
        (s.run ?? "").includes("docker buildx imagetools create"),
      );
      const ghReleaseIdx = relSteps.findIndex((s) =>
        (s.uses ?? "").startsWith("softprops/action-gh-release@"),
      );

      expect(trivyScanIdx).toBeGreaterThan(buildIdx);
      expect(sbomIdx).toBeGreaterThan(trivyScanIdx);
      expect(signIdx).toBeGreaterThan(sbomIdx);
      expect(verifyIdx).toBeGreaterThan(signIdx);
      expect(gateIdx).toBeGreaterThan(verifyIdx);
      expect(tagPublishIdx).toBeGreaterThan(gateIdx);
      expect(ghReleaseIdx).toBeGreaterThan(tagPublishIdx);

      // Cosign 3.1.6 CLI safety:
      // 1. Never combine --recursive with --bundle on cosign sign (would overwrite top-level index bundle with child manifest)
      // 2. Never pass --bundle to `cosign verify` (unsupported flag in Cosign 3.1.6)
      const signRun = relSteps[signIdx]?.run ?? "";
      const signLines = signRun
        .replace(/\\\r?\n/g, " ")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("cosign sign "));
      expect(signLines.length).toBeGreaterThanOrEqual(2);
      for (const line of signLines) {
        expect(line.includes("--recursive") && line.includes("--bundle")).toBe(
          false,
        );
      }
      expect(
        signLines.some(
          (l) =>
            l.includes("--bundle cosign-signature.bundle.json") &&
            !l.includes("--recursive"),
        ),
      ).toBe(true);
      expect(
        signLines.some(
          (l) => l.includes("--recursive") && !l.includes("--bundle"),
        ),
      ).toBe(true);

      const verifyRun = relSteps[verifyIdx]?.run ?? "";
      const verifyCommands = verifyRun
        .replace(/\\\r?\n/g, " ")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("cosign verify "));
      expect(verifyCommands.length).toBeGreaterThanOrEqual(1);
      for (const cmd of verifyCommands) {
        expect(cmd).not.toContain("--bundle");
      }

      // No self-asserted hardcoded pass flags in release.yml
      expect(content).not.toContain("signatureVerified: true");
      expect(content).not.toContain("unresolvedHighCritical: 0");

      expect(content).toContain("linux/amd64,linux/arm64");
      expect(content).toContain("v0.77.0");
      expect(content).toContain("v3.1.6");
      expect(content).toContain("id-token: write");
      expect(content).toContain("https://token.actions.githubusercontent.com");
      expect(content).toContain("release.yml@refs/tags/");
      expect(content).toContain("THIRD_PARTY_NOTICES.md");
    });
  });

  describe("supply-chain hygiene: Dependabot, Dockerfile/Compose digests, SECURITY.md, THIRD_PARTY_NOTICES.md", () => {
    it("configures Dependabot for npm, github-actions, and docker", () => {
      const dependabotPath = path.join(REPO_ROOT, ".github/dependabot.yml");
      expect(fs.existsSync(dependabotPath)).toBe(true);
      const content = fs.readFileSync(dependabotPath, "utf8");

      expect(content).toContain("version: 2");
      expect(content).toContain('package-ecosystem: "npm"');
      expect(content).toContain('package-ecosystem: "github-actions"');
      expect(content).toContain('package-ecosystem: "docker"');
    });

    it("pins all Dockerfile and compose.yaml images by @sha256 digest and enforces 2-service isolation without Redis or hosting calls", async () => {
      const { auditComposeIsolation, auditDockerfileDigests } =
        await loadReleaseGate();

      const dockerfileContent = fs.readFileSync(
        path.join(REPO_ROOT, "Dockerfile"),
        "utf8",
      );
      const dockerAudit = auditDockerfileDigests(dockerfileContent);
      expect(dockerAudit.baseImages.length).toBeGreaterThanOrEqual(2);
      expect(dockerAudit.unpinnedImages).toEqual([]);
      expect(dockerAudit.errors).toEqual([]);

      const composeContent = fs.readFileSync(
        path.join(REPO_ROOT, "compose.yaml"),
        "utf8",
      );
      const composeAudit = auditComposeIsolation(composeContent);
      expect([...composeAudit.services].sort()).toEqual(["app", "postgres"]);
      expect(composeAudit.hasRedis).toBe(false);
      expect(composeAudit.hasExternalHostingCall).toBe(false);
      expect(composeAudit.unpinnedImages).toEqual([]);
      expect(composeAudit.usesDockerSecrets).toBe(true);
      expect(composeAudit.usesInternalNetwork).toBe(true);
      expect(composeAudit.errors).toEqual([]);
    });

    it("documents private vulnerability reporting and Cosign OIDC verification in SECURITY.md", () => {
      const securityPath = path.join(REPO_ROOT, "SECURITY.md");
      expect(fs.existsSync(securityPath)).toBe(true);
      const content = fs.readFileSync(securityPath, "utf8");

      expect(content).toContain("security/advisories/new");
      expect(content).toContain("cosign verify");
      expect(content).toContain("https://token.actions.githubusercontent.com");
      expect(content).toContain("release.yml@refs/tags/");
    });

    it("documents AGPL-3.0-only, Trivy 0.77.0 (Apache-2.0), Cosign 3.1.6 (Apache-2.0), pinned age v1.4.0 (BSD-3-Clause), dependencies, and corresponding source in THIRD_PARTY_NOTICES.md", () => {
      const noticesPath = path.join(REPO_ROOT, "THIRD_PARTY_NOTICES.md");
      expect(fs.existsSync(noticesPath)).toBe(true);
      const content = fs.readFileSync(noticesPath, "utf8");

      expect(content).toContain("AGPL-3.0-only");
      expect(content).toContain("0.77.0");
      expect(content).toContain("3.1.6");
      expect(content).toContain("Apache-2.0");
      expect(content).toContain("node:26.15.1-alpine");
      expect(content).toContain("postgres:18.7-alpine");
      expect(content).toContain("FiloSottile/age");
      expect(content).toContain("v1.4.0");
      expect(content).toContain("BSD-3-Clause");
      expect(content).toContain("Copyright 2022 Filippo Valsorda");
      expect(content).toContain(
        "THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS",
      );
      expect(content).toContain(
        "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd",
      );
      expect(content).toContain(
        "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436",
      );
      expect(content).toMatch(/Corresponding Source/i);
      expect(content).toContain("https://github.com/tresorium/tresorium");
    });

    it("pins official age v1.4.0 binaries with Sigsum proof verification and exact Linux amd64/arm64 archive + binary SHA-256 checksums in Dockerfile and verify.yml", async () => {
      const amd64Sha =
        "63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd";
      const arm64Sha =
        "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436";
      const amd64BinSha =
        "6626cb0c408c915ed7a0142e07a372407b7026acc851ae9850bdfed17f5707af";
      const arm64BinSha =
        "e4421cf4609c8a83ed592883e4db33e52749652dd112278acadd86af89cbebec";

      const dockerfileContent = fs.readFileSync(
        path.join(REPO_ROOT, "Dockerfile"),
        "utf8",
      );
      expect(dockerfileContent).toContain("AGE_VERSION=v1.4.0");
      expect(dockerfileContent).toContain(amd64Sha);
      expect(dockerfileContent).toContain(arm64Sha);
      expect(dockerfileContent).toContain(amd64BinSha);
      expect(dockerfileContent).toContain(arm64BinSha);
      expect(dockerfileContent).toContain("verify-age-sigsum.mjs");
      expect(dockerfileContent).toContain("sha256sum -c -");
      expect(dockerfileContent).toContain("TRESORIUM_AGE_BIN=/usr/local/bin/age");

      const verifyContent = fs.readFileSync(
        path.join(WORKFLOWS_DIR, "verify.yml"),
        "utf8",
      );
      expect(verifyContent).toContain('AGE_VERSION="v1.4.0"');
      expect(verifyContent).toContain(amd64Sha);
      expect(verifyContent).toContain(arm64Sha);
      expect(verifyContent).toContain(amd64BinSha);
      expect(verifyContent).toContain(arm64BinSha);
      expect(verifyContent).toContain("scripts/verify-age-sigsum.mjs");
      expect(verifyContent).toContain("sha256sum -c -");
      expect(verifyContent).toContain("TRESORIUM_AGE_BIN=");

      // Cryptographic Sigsum v2 verifier tests (valid 2-of-3 passes; tampered archive, wrong key, or <2 witnesses fail closed)
      const sigsumMod = (await import(
        pathToFileURL(path.join(REPO_ROOT, "scripts/verify-age-sigsum.mjs")).href
      )) as {
        verifyAgeSigsumProof: (
          archiveBytes: Buffer,
          proofText: string,
          options?: {
            submitterSshKeys?: readonly string[];
            policy?: {
              name: string;
              logs: ReadonlyArray<{ name: string; pubKeyHex: string }>;
              witnesses: ReadonlyArray<{ name: string; pubKeyHex: string }>;
              quorumThreshold: number;
            };
          },
        ) => { ok: boolean; verifiedWitnesses: string[] };
      };

      const makeEd25519 = () => {
        const kp = crypto.generateKeyPairSync("ed25519");
        const spki = kp.publicKey.export({ format: "der", type: "spki" });
        const raw32 = Buffer.from(spki.subarray(spki.length - 32));
        return { privateKey: kp.privateKey, raw32 };
      };
      const toSshLine = (raw32: Buffer) => {
        const typeBuf = Buffer.from("ssh-ed25519", "utf8");
        const lenType = Buffer.alloc(4);
        lenType.writeUInt32BE(typeBuf.length, 0);
        const lenKey = Buffer.alloc(4);
        lenKey.writeUInt32BE(32, 0);
        const blob = Buffer.concat([lenType, typeBuf, lenKey, raw32]);
        return `ssh-ed25519 ${blob.toString("base64")}`;
      };
      const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest();

      const submitter = makeEd25519();
      const logKp = makeEd25519();
      const w1 = makeEd25519();
      const w2 = makeEd25519();
      const w3 = makeEd25519();

      const archive = Buffer.from("official-age-v1.4.0-test-tarball-bytes");
      const checksum = sha256(sha256(archive));
      const leafMsg = Buffer.concat([
        Buffer.from("sigsum.org/v1/tree-leaf", "utf8"),
        Buffer.from([0x00]),
        checksum,
      ]);
      const leafSig = crypto.sign(null, leafMsg, submitter.privateKey);
      const leafKeyHash = sha256(submitter.raw32);
      const leafBinary = Buffer.concat([checksum, leafSig, leafKeyHash]);
      const rootHash = sha256(Buffer.concat([Buffer.from([0x00]), leafBinary]));

      const logKeyHashHex = sha256(logKp.raw32).toString("hex");
      const checkpoint = `sigsum.org/v1/tree/${logKeyHashHex}\n1\n${rootHash.toString("base64")}\n`;
      const treeSig = crypto.sign(
        null,
        Buffer.from(checkpoint, "utf8"),
        logKp.privateKey,
      );
      const ts = "1796171834";
      const cosign = (w: { privateKey: crypto.KeyObject; raw32: Buffer }) => {
        const sig = crypto.sign(
          null,
          Buffer.from(`cosignature/v1\ntime ${ts}\n${checkpoint}`, "utf8"),
          w.privateKey,
        );
        return `cosignature=${sha256(w.raw32).toString("hex")} ${ts} ${sig.toString("hex")}`;
      };

      const validProof = [
        "version=2",
        `log=${logKeyHashHex}`,
        `leaf=${leafKeyHash.toString("hex")} ${leafSig.toString("hex")}`,
        "",
        "size=1",
        `root_hash=${rootHash.toString("hex")}`,
        `signature=${treeSig.toString("hex")}`,
        cosign(w1),
        cosign(w2),
      ].join("\n");

      const policy = {
        name: "test-2-of-3",
        logs: [{ name: "log-1", pubKeyHex: logKp.raw32.toString("hex") }],
        witnesses: [
          { name: "w1", pubKeyHex: w1.raw32.toString("hex") },
          { name: "w2", pubKeyHex: w2.raw32.toString("hex") },
          { name: "w3", pubKeyHex: w3.raw32.toString("hex") },
        ],
        quorumThreshold: 2,
      };
      const opts = { submitterSshKeys: [toSshLine(submitter.raw32)], policy };

      const verified = sigsumMod.verifyAgeSigsumProof(archive, validProof, opts);
      expect(verified.ok).toBe(true);
      expect(verified.verifiedWitnesses).toEqual(["w1", "w2"]);

      // Tampered archive must fail closed
      const tamperedArchive = Buffer.from(archive);
      tamperedArchive[0] = tamperedArchive[0]! ^ 0xff;
      expect(() =>
        sigsumMod.verifyAgeSigsumProof(tamperedArchive, validProof, opts),
      ).toThrow(/signature/i);

      // Insufficient witness quorum (1 of 3) must fail closed
      const oneWitnessProof = validProof
        .split("\n")
        .slice(0, -1)
        .join("\n");
      expect(() =>
        sigsumMod.verifyAgeSigsumProof(archive, oneWitnessProof, opts),
      ).toThrow(/quorum/i);

      // Untrusted submitter key must fail closed
      const otherSubmitter = makeEd25519();
      expect(() =>
        sigsumMod.verifyAgeSigsumProof(archive, validProof, {
          submitterSshKeys: [toSshLine(otherSubmitter.raw32)],
          policy,
        }),
      ).toThrow(/untrusted submitter/i);
    });

    it("passes full repository supply-chain audit via CLI (node tests/release.mjs --audit-repo)", async () => {
      const { auditRepositorySupplyChain } = await loadReleaseGate();
      const repoAudit = auditRepositorySupplyChain(REPO_ROOT);
      expect(repoAudit.errors).toEqual([]);
      expect(repoAudit.ok).toBe(true);

      const cliRun = await execFileAsync(process.execPath, [
        RELEASE_MODULE_PATH,
        "--audit-repo",
        REPO_ROOT,
      ]);
      expect(cliRun.stdout).toMatch(/REPO AUDIT PASSED/i);
    });
  });
});
