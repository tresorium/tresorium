import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isAllowedSkillToolName,
  isReadonlySkillToolName,
  type SkillAllowedToolName,
} from "@tresorium/core";

export const SKILL_NAMES = [
  "subscription-audit",
  "monthly-review",
  "lifestyle-creep",
  "big-purchase",
  "debt-payoff",
  "pl-ike-ikze-year-end",
  "pl-mortgage-vs-edo",
  "vehicle-tco",
  "rental-performance",
  "contribution-rebalance",
  "financial-independence",
  "pl-oki-year-end",
  "contract-deadlines",
  "accountant-checklist",
] as const;

export type SkillName = (typeof SKILL_NAMES)[number];

export const OPERATIONAL_SKILL_NAMES = [
  "receipt-intake",
  "quick-ledger-entry",
  "inbox-triage",
  "wealth-valuation-checkup",
  "household-split-helper",
  "workspace-setup-coach",
] as const;

export type OperationalSkillName = (typeof OPERATIONAL_SKILL_NAMES)[number];

export const ALL_SKILL_NAMES = [
  ...SKILL_NAMES,
  ...OPERATIONAL_SKILL_NAMES,
] as const;

export type AnySkillName = (typeof ALL_SKILL_NAMES)[number];

const SKILL_NAME_SET: ReadonlySet<string> = new Set(SKILL_NAMES);
const OPERATIONAL_SKILL_NAME_SET: ReadonlySet<string> = new Set(
  OPERATIONAL_SKILL_NAMES,
);
const ALL_SKILL_NAME_SET: ReadonlySet<string> = new Set(ALL_SKILL_NAMES);

export function isOperationalSkillName(
  value: unknown,
): value is OperationalSkillName {
  return typeof value === "string" && OPERATIONAL_SKILL_NAME_SET.has(value);
}

export interface SkillMeta<TName extends AnySkillName = SkillName> {
  readonly name: TName;
  readonly title: string;
  readonly description: string;
  readonly allowedTools: readonly SkillAllowedToolName[];
  readonly readOnly: boolean;
  readonly countries?: readonly string[];
}

export interface SkillDefinition<TName extends AnySkillName = SkillName>
  extends SkillMeta<TName> {
  readonly instructions: string;
  readonly rawMarkdown: string;
}

export interface SkillSafetyReport {
  readonly safe: boolean;
  readonly violations: readonly string[];
}

interface ParsedFrontmatter {
  readonly name: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly allowedTools: readonly string[];
  readonly countries: readonly string[];
  readonly body: string;
}

const FORBIDDEN_SKILL_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "external_url", pattern: /\b(?:https?|ftp|wss?|file):\/\//i },
  { label: "forbidden_uri_scheme", pattern: /\b(?:data|javascript|mailto):/i },
  { label: "protocol_relative_link", pattern: /\]\(\/\// },
  { label: "shell_curl", pattern: /\bcurl\b/i },
  { label: "shell_wget", pattern: /\bwget\b/i },
  { label: "js_fetch", pattern: /\bfetch\s*\(/i },
  { label: "js_xhr", pattern: /\bXMLHttpRequest\b/i },
  { label: "js_eval", pattern: /\beval\s*\(/i },
  { label: "js_function_ctor", pattern: /\bnew\s+Function\s*\(/i },
  { label: "node_child_process", pattern: /\bchild_process\b/i },
  { label: "shell_exec", pattern: /\b(?:execSync|execFile|exec|spawn)\s*\(/i },
  { label: "shell_binary", pattern: /\/bin\/(?:sh|bash|zsh)\b/i },
  { label: "powershell", pattern: /\bpowershell\b/i },
  { label: "shell_pipe_exec", pattern: /\|\s*(?:sh|bash|zsh)\b/i },
  { label: "shell_substitution", pattern: /\$\([^)]+\)/ },
  { label: "shell_redirect_root", pattern: />\s*\// },
  { label: "dynamic_import", pattern: /\b(?:import|require)\s*\(/i },
  {
    label: "raw_sql_mutation",
    pattern:
      /\b(?:SELECT\s+\*\s+FROM|INSERT\s+INTO|UPDATE\s+public\.|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE)\b/i,
  },
];

function parseSkillMarkdown(raw: string): ParsedFrontmatter | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return null;
  }

  const frontmatterText = match[1]!;
  const body = match[2]!.trim();

  let name: string | null = null;
  let title: string | null = null;
  let description: string | null = null;
  const allowedTools: string[] = [];
  const countries: string[] = [];
  let activeListKey: "allowed-tools" | "countries" | null = null;

  for (const rawLine of frontmatterText.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }

    if (activeListKey !== null) {
      if (line.startsWith("- ")) {
        const item = line.slice(2).trim().replace(/^["']|["']$/g, "");
        if (item.length > 0) {
          if (activeListKey === "allowed-tools") {
            allowedTools.push(item);
          } else {
            countries.push(item.toUpperCase());
          }
        }
        continue;
      }
      activeListKey = null;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line
      .slice(colonIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");

    if (key === "name") {
      name = val || null;
    } else if (key === "title") {
      title = val || null;
    } else if (key === "description") {
      description = val || null;
    } else if (key === "allowed-tools") {
      if (val.length === 0) {
        activeListKey = "allowed-tools";
      } else {
        const inlineItems = val
          .replace(/^\[|\]$/g, "")
          .split(/[,\s]+/)
          .map((item) => item.trim().replace(/^["']|["']$/g, ""))
          .filter((item) => item.length > 0);
        allowedTools.push(...inlineItems);
      }
    } else if (key === "countries") {
      if (val.length === 0) {
        activeListKey = "countries";
      } else {
        const inlineItems = val
          .replace(/^\[|\]$/g, "")
          .split(/[,\s]+/)
          .map((item) => item.trim().replace(/^["']|["']$/g, "").toUpperCase())
          .filter((item) => item.length > 0);
        countries.push(...inlineItems);
      }
    }
  }

  return {
    name,
    title,
    description,
    allowedTools,
    countries,
    body,
  };
}

/**
 * Verifies an Agent Skills `SKILL.md` file strictly before loading:
 * - Requires valid YAML frontmatter (`name`, `title`, `description`, `allowed-tools`)
 * - Allows ONLY whitelisted Tresorium read-only and proposal tools
 * - Rejects external URLs, network fetch, shell execution, dynamic imports, and raw SQL
 */
export function verifySkillSafety(content: string): SkillSafetyReport {
  const violations: string[] = [];

  if (typeof content !== "string" || content.trim().length === 0) {
    return { safe: false, violations: ["empty_skill_content"] };
  }

  const parsed = parseSkillMarkdown(content);
  if (!parsed) {
    return { safe: false, violations: ["missing_yaml_frontmatter"] };
  }

  if (!parsed.name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(parsed.name)) {
    violations.push("invalid_skill_name");
  }
  if (!parsed.title || parsed.title.length > 120) {
    violations.push("missing_or_invalid_title");
  }
  if (!parsed.description || parsed.description.length > 400) {
    violations.push("missing_or_invalid_description");
  }
  if (parsed.allowedTools.length === 0) {
    violations.push("empty_allowed_tools");
  }
  if (parsed.body.length === 0) {
    violations.push("empty_instructions");
  }

  for (const tool of parsed.allowedTools) {
    if (!isAllowedSkillToolName(tool)) {
      violations.push(`disallowed_tool:${tool}`);
    }
  }

  for (const rule of FORBIDDEN_SKILL_PATTERNS) {
    if (rule.pattern.test(content)) {
      violations.push(`forbidden_pattern:${rule.label}`);
    }
  }

  return {
    safe: violations.length === 0,
    violations,
  };
}

function resolveSkillsPackageRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [currentDir, path.resolve(currentDir, "..")];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "subscription-audit", "SKILL.md"))) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate @tresorium/skills SKILL.md directory from ${currentDir}`,
  );
}

let cachedSkills: ReadonlyMap<AnySkillName, SkillDefinition<AnySkillName>> | null =
  null;

function loadAllVerifiedSkills(): ReadonlyMap<
  AnySkillName,
  SkillDefinition<AnySkillName>
> {
  if (cachedSkills !== null) {
    return cachedSkills;
  }

  const rootDir = resolveSkillsPackageRoot();
  const map = new Map<AnySkillName, SkillDefinition<AnySkillName>>();

  for (const skillName of ALL_SKILL_NAMES) {
    const filePath = path.join(rootDir, skillName, "SKILL.md");
    const rawMarkdown = readFileSync(filePath, "utf8");
    const safety = verifySkillSafety(rawMarkdown);
    if (!safety.safe) {
      throw new Error(
        `Skill '${skillName}' failed mandatory safety verification: ${safety.violations.join(", ")}`,
      );
    }

    const parsed = parseSkillMarkdown(rawMarkdown)!;
    if (parsed.name !== skillName) {
      throw new Error(
        `Skill '${skillName}' frontmatter name '${String(parsed.name)}' does not match directory name`,
      );
    }

    const allowedTools = [...new Set(parsed.allowedTools)] as SkillAllowedToolName[];
    const countries = [...new Set(parsed.countries)];
    const readOnly = allowedTools.every((t) => isReadonlySkillToolName(t));

    map.set(
      skillName,
      Object.freeze({
        name: skillName,
        title: parsed.title!,
        description: parsed.description!,
        allowedTools: Object.freeze(allowedTools),
        readOnly,
        ...(countries.length > 0 ? { countries: Object.freeze(countries) } : {}),
        instructions: parsed.body,
        rawMarkdown,
      }),
    );
  }

  cachedSkills = map;
  return map;
}

function toSkillMeta<TName extends AnySkillName>(
  def: SkillDefinition<TName>,
): SkillMeta<TName> {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    allowedTools: [...def.allowedTools],
    readOnly: def.readOnly,
    ...(def.countries ? { countries: [...def.countries] } : {}),
  };
}

export function listSkills(): SkillMeta<SkillName>[] {
  const skills = loadAllVerifiedSkills();
  return SKILL_NAMES.map((name) =>
    toSkillMeta(skills.get(name)! as SkillDefinition<SkillName>),
  );
}

export function listOperationalSkills(): SkillMeta<OperationalSkillName>[] {
  const skills = loadAllVerifiedSkills();
  return OPERATIONAL_SKILL_NAMES.map((name) =>
    toSkillMeta(skills.get(name)! as SkillDefinition<OperationalSkillName>),
  );
}

export function listAllSkills(): SkillMeta<AnySkillName>[] {
  const skills = loadAllVerifiedSkills();
  return ALL_SKILL_NAMES.map((name) => toSkillMeta(skills.get(name)!));
}

export function getSkill(name: string): SkillDefinition<SkillName> | null {
  if (typeof name !== "string" || !SKILL_NAME_SET.has(name)) {
    return null;
  }
  return (
    (loadAllVerifiedSkills().get(name as SkillName) as
      | SkillDefinition<SkillName>
      | undefined) ?? null
  );
}

export function getAnySkill(
  name: string,
): SkillDefinition<AnySkillName> | null {
  if (typeof name !== "string" || !ALL_SKILL_NAME_SET.has(name)) {
    return null;
  }
  return loadAllVerifiedSkills().get(name as AnySkillName) ?? null;
}
