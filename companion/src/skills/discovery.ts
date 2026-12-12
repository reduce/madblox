import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Diagnostic } from "../diagnostics";

/**
 * Skills discovery/loading (issue #5).
 *
 * A skill is a directory containing `SKILL.md` with YAML frontmatter
 * (`name`, one-line `description`, optional `keywords` trigger list).
 * Discovery reads (in precedence order):
 *   1. the bundled pack shipped inside the companion (`companion/skills/`),
 *   2. madblox's own repo pack (`<repo>/skills/`), when running from a
 *      checkout — byte-identical copies of the bundled pack are deduped,
 *   3. user-configured external dirs from `MADBLOX_SKILLS_DIR`
 *      (path-list separated by the platform delimiter). External packs
 *      are reference/routing-only here: they are loaded for routing but
 *      are never copied by the bundled-pack installer.
 *
 * Malformed skills never crash discovery: they yield a diagnostic and
 * are skipped. A missing pack directory likewise yields a diagnostic.
 */

export const SKILLS_DIR_ENV = "MADBLOX_SKILLS_DIR";
export const SKILLS_DIR_MISSING = "SKILLS_DIR_MISSING";
export const SKILL_FRONTMATTER_INVALID = "SKILL_FRONTMATTER_INVALID";
export const SKILL_NAME_MISMATCH = "SKILL_NAME_MISMATCH";
export const SKILL_DUPLICATE = "SKILL_DUPLICATE";

export type SkillOrigin = "bundled" | "repo" | "external" | "custom";

export interface LoadedSkill {
  name: string;
  description: string;
  /** Explicit trigger words from frontmatter `keywords`, if any. */
  keywords: string[];
  /** Directory name on disk (conventionally equals `name`). */
  dirName: string;
  /** Absolute path of the SKILL.md file. */
  path: string;
  /** Absolute path of the skill directory. */
  dir: string;
  origin: SkillOrigin;
  /** Markdown body after the frontmatter. */
  body: string;
}

export interface SkillSourceDir {
  dir: string;
  origin: SkillOrigin;
}

export interface DiscoveryResult {
  skills: LoadedSkill[];
  diagnostics: Diagnostic[];
}

function diag(code: string, severity: Diagnostic["severity"], message: string, hint: string, path?: string): Diagnostic {
  return path ? { code, severity, message, hint, path } : { code, severity, message, hint };
}

function unquote(value: string): string {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).trim();
  }
  return v;
}

/**
 * Parse the small YAML subset used by SKILL.md frontmatter: flat
 * `key: value` lines, quoted values, `>`/`|` block scalars, and inline
 * or block `keywords` lists. Full YAML is deliberately not supported;
 * anything outside the subset is ignored rather than fatal.
 */
export function parseFrontmatter(content: string): Record<string, string> | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const fields: Record<string, string> = {};
  let i = 1;
  let closed = false;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "---" || line.trim() === "...") { closed = true; break; }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) { i += 1; continue; }
    const key = (m[1] ?? "").toLowerCase();
    const raw = m[2] ?? "";
    const value = raw.trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const parts: string[] = [];
      i += 1;
      while (i < lines.length && (/^\s+\S/.test(lines[i] ?? "") || (lines[i] ?? "").trim() === "")) {
        if ((lines[i] ?? "").trim() !== "") parts.push((lines[i] ?? "").trim());
        i += 1;
      }
      fields[key] = parts.join(value.startsWith(">") ? " " : "\n");
      continue;
    }
    if (value.startsWith("[") && value.endsWith("]")) {
      fields[key] = value.slice(1, -1);
      i += 1;
      continue;
    }
    if (value === "") {
      // Possibly a block list (`keywords:\n  - door\n  - touch`).
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length && /^\s*-\s+\S/.test(lines[j] ?? "")) {
        items.push(unquote((lines[j] ?? "").replace(/^\s*-\s*/, "")));
        j += 1;
      }
      fields[key] = items.length > 0 ? items.join(", ") : "";
      i = items.length > 0 ? j : i + 1;
      continue;
    }
    fields[key] = unquote(value);
    i += 1;
  }
  return closed ? fields : null;
}

export interface ParseSkillResult {
  skill?: LoadedSkill;
  diagnostics: Diagnostic[];
}

/** Parse one SKILL.md content. Malformed input -> diagnostic, no throw. */
export function parseSkillFile(
  content: string,
  source: { path: string; dirName: string; origin: SkillOrigin },
): ParseSkillResult {
  const diagnostics: Diagnostic[] = [];
  const fields = parseFrontmatter(content);
  if (!fields) {
    diagnostics.push(diag(SKILL_FRONTMATTER_INVALID, "warn",
      `Skill at ${source.path} has no valid YAML frontmatter block; skipped.`,
      "Start SKILL.md with a `---` frontmatter block containing `name` and `description`, closed by `---`.", source.path));
    return { diagnostics };
  }
  const name = (fields.name ?? "").trim();
  const description = (fields.description ?? "").trim();
  if (!name || !description) {
    const missing = !name ? "name" : "description";
    diagnostics.push(diag(SKILL_FRONTMATTER_INVALID, "warn",
      `Skill at ${source.path} is missing frontmatter \`${missing}\`; skipped.`,
      "Every SKILL.md needs a non-empty `name` and `description` in its frontmatter.", source.path));
    return { diagnostics };
  }
  if (name !== source.dirName) {
    diagnostics.push(diag(SKILL_NAME_MISMATCH, "warn",
      `Skill name "${name}" does not match its directory "${source.dirName}" (convention: name == directory). Loading under the frontmatter name.`,
      "Rename the directory or the frontmatter `name` so they match.", source.path));
  }
  const keywordsRaw = fields.keywords ?? fields.triggers ?? "";
  const keywords = keywordsRaw.split(/[,\s]+/).map((k) => k.trim().toLowerCase()).filter(Boolean);
  const firstClose = content.indexOf("\n---", 3);
  const body = firstClose >= 0 ? content.slice(firstClose + 4).replace(/^\s*\n/, "") : "";
  const fileDir = source.path.includes("/") || source.path.includes("\\") ? dirname(source.path) : source.dirName;
  return {
    skill: { name, description, keywords, dirName: source.dirName, path: source.path, dir: fileDir, origin: source.origin, body },
    diagnostics,
  };
}

/** Discover skills under each source dir (`<dir>/<name>/SKILL.md`). */
export function discoverSkills(sources: SkillSourceDir[]): DiscoveryResult {
  const skills: LoadedSkill[] = [];
  const diagnostics: Diagnostic[] = [];
  const byName = new Map<string, LoadedSkill>();
  for (const source of sources) {
    let entries: string[] = [];
    try {
      if (!existsSync(source.dir) || !statSync(source.dir).isDirectory()) {
        diagnostics.push(diag(SKILLS_DIR_MISSING, "warn",
          `Skills directory not found: ${source.dir} (${source.origin}); skipping it.`,
          "Check the path, or run the bundled-pack installer to create the pack. Discovery continues with the remaining directories.", source.dir));
        continue;
      }
      entries = readdirSync(source.dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch (error) {
      diagnostics.push(diag(SKILLS_DIR_MISSING, "warn",
        `Could not read skills directory ${source.dir}: ${error instanceof Error ? error.message : String(error)}`,
        "Check the path and permissions. Discovery continues with the remaining directories.", source.dir));
      continue;
    }
    for (const dirName of entries) {
      const path = join(source.dir, dirName, "SKILL.md");
      if (!existsSync(path)) continue;
      let content: string;
      try { content = readFileSync(path, "utf8"); } catch (error) {
        diagnostics.push(diag(SKILL_FRONTMATTER_INVALID, "warn",
          `Could not read skill file ${path}: ${error instanceof Error ? error.message : String(error)}; skipped.`,
          "Check the file exists and is readable.", path));
        continue;
      }
      const parsed = parseSkillFile(content, { path, dirName, origin: source.origin });
      diagnostics.push(...parsed.diagnostics);
      if (!parsed.skill) continue;
      const existing = byName.get(parsed.skill.name);
      if (existing) {
        if (existing.body === parsed.skill.body && existing.description === parsed.skill.description) {
          continue; // identical copy of the same skill (bundled vs repo) — dedupe silently
        }
        diagnostics.push(diag(SKILL_DUPLICATE, "warn",
          `Duplicate skill "${parsed.skill.name}" at ${path} differs from ${existing.path}; keeping the first.`,
          "Rename one skill or remove the conflicting copy; earlier sources take precedence.", path));
        continue;
      }
      byName.set(parsed.skill.name, parsed.skill);
      skills.push(parsed.skill);
    }
  }
  return { skills, diagnostics };
}

function hereDir(): string {
  // CommonJS build: __dirname is dist/src/skills (src/skills under ts-node).
  return __dirname;
}

/** `<companion>/skills/` (bundled pack), resolved from this module. */
export function bundledSkillsDir(): string {
  const here = hereDir();
  const candidates = [
    join(here, "..", "..", "..", "skills"),        // dist/src/skills -> companion/skills
    join(here, "..", "..", "skills"),              // src/skills -> companion/skills
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0] ?? join(here, "..", "..", "..", "skills");
}

/** `<repo>/skills/` (madblox's own pack), when running from a checkout. */
export function repoSkillsDir(): string | null {
  const here = hereDir();
  const candidates = [
    join(here, "..", "..", "..", "..", "skills"),  // dist/src/skills -> repo/skills
    join(here, "..", "..", "..", "skills"),        // src/skills -> repo/skills
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/** User-configured external skill dirs from MADBLOX_SKILLS_DIR. */
export function externalSkillDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[SKILLS_DIR_ENV]?.trim();
  if (!raw) return [];
  const delimiter = process.platform === "win32" ? ";" : ":";
  return raw.split(delimiter).map((s) => s.trim()).filter(Boolean);
}

/**
 * Default discovery: bundled pack first, then the repo pack (dev
 * checkouts), then user-configured external packs (routing only).
 */
export function discoverDefaultSkills(env: NodeJS.ProcessEnv = process.env): DiscoveryResult {
  const sources: SkillSourceDir[] = [{ dir: bundledSkillsDir(), origin: "bundled" }];
  const repo = repoSkillsDir();
  if (repo) sources.push({ dir: repo, origin: "repo" });
  for (const dir of externalSkillDirs(env)) sources.push({ dir, origin: "external" });
  return discoverSkills(sources);
}

export function skillDirsForTest(overrides: { bundledDir?: string; repoDir?: string | null; externalDirs?: string[] } = {}): SkillSourceDir[] {
  const sources: SkillSourceDir[] = [{ dir: overrides.bundledDir ?? bundledSkillsDir(), origin: "bundled" }];
  const repo = overrides.repoDir !== undefined ? overrides.repoDir : repoSkillsDir();
  if (repo) sources.push({ dir: repo, origin: "repo" });
  for (const dir of overrides.externalDirs ?? []) sources.push({ dir, origin: "external" });
  return sources;
}
