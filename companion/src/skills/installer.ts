import { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, readdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Diagnostic } from "../diagnostics";
import { bundledSkillsDir, discoverSkills, type LoadedSkill } from "./discovery";

/**
 * Bundled-pack installer (issue #5): explicit API, headless-testable.
 *
 * Copies (default) or links (mode:"link") the bundled madblox MIT
 * skills into a CLI agent's skills directory:
 *   - Claude Code: `<home>/.claude/skills/<name>/SKILL.md`
 *   - Codex:       `<home>/.codex/skills/<name>/SKILL.md`  (GUESS —
 *     Codex skills-dir conventions are unverified on this machine;
 *     see companion/skills/README.md. The path is one constant to fix.)
 *
 * Idempotent: a destination identical to the source is reported as
 * skipped-identical. A divergent user file is NEVER overwritten
 * unless `overwrite: true` is passed explicitly — it is reported as
 * a conflict instead. Only skills passed in (or discovered from the
 * bundled dir by `installBundledPack`) are installed; external
 * user-configured packs are routing-only and are not copied here.
 */

export type CliSkillTargetId = "claude" | "codex";

export interface CliSkillTarget {
  id: CliSkillTargetId;
  /** Skills directory for this CLI, e.g. `<home>/.claude/skills`. */
  dir: string;
}

export const CLAUDE_SKILLS_DIRNAME = ".claude/skills";
export const CODEX_SKILLS_DIRNAME = ".codex/skills"; // GUESS, unverified — see README

export function cliSkillTargets(homeDir: string = homedir()): CliSkillTarget[] {
  return [
    { id: "claude", dir: join(homeDir, CLAUDE_SKILLS_DIRNAME) },
    { id: "codex", dir: join(homeDir, CODEX_SKILLS_DIRNAME) },
  ];
}

export interface InstallOptions {
  /** Skills to install. Defaults to the bundled pack's skills. */
  skills?: LoadedSkill[];
  /** Home dir override (tests pass a temp dir; env HOME also honoured via homeDir param). */
  homeDir?: string;
  /** Targets to install into. Defaults to both Claude Code and Codex. */
  targets?: CliSkillTarget[];
  /** "copy" (default, portable) or "link" (symlink the skill dir). */
  mode?: "copy" | "link";
  /** Explicitly overwrite divergent user files. Default false. */
  overwrite?: boolean;
}

export type InstallOutcome = "installed" | "updated" | "skipped-identical" | "conflict";

export interface InstalledSkillRecord {
  target: CliSkillTargetId;
  skill: string;
  destDir: string;
  outcome: InstallOutcome;
}

export interface InstallResult {
  records: InstalledSkillRecord[];
  diagnostics: Diagnostic[];
}

const SKILL_CONFLICT = "SKILL_INSTALL_CONFLICT";

function skillMdContent(dir: string): string | null {
  try {
    const body = readFileSync(join(dir, "SKILL.md"), "utf8");
    return body;
  } catch {
    return null;
  }
}

function installOne(skill: LoadedSkill, target: CliSkillTarget, opts: { mode: "copy" | "link"; overwrite: boolean }): InstalledSkillRecord {
  const destDir = join(target.dir, skill.dirName);
  const destFile = join(destDir, "SKILL.md");
  const sourceContent = skillMdContent(skill.dir);
  const destContent = existsSync(destFile) ? skillMdContent(destDir) : null;
  const existed = existsSync(destDir);

  if (existed && destContent !== null && sourceContent !== null && destContent === sourceContent) {
    return { target: target.id, skill: skill.name, destDir, outcome: "skipped-identical" };
  }
  if (existed && !opts.overwrite) {
    // A symlink to the very same source dir counts as identical.
    if (opts.mode === "link") {
      try {
        if (readlinkSync(destDir) === skill.dir) {
          return { target: target.id, skill: skill.name, destDir, outcome: "skipped-identical" };
        }
      } catch { /* not a symlink */ }
    }
    return { target: target.id, skill: skill.name, destDir, outcome: "conflict" };
  }

  mkdirSync(target.dir, { recursive: true });
  if (opts.mode === "link") {
    if (existed) cpSync(destDir, destDir + ".bak", { recursive: true, force: true });
    symlinkSync(skill.dir, destDir, "dir");
  } else {
    mkdirSync(destDir, { recursive: true });
    // Copy every regular file in the skill dir (SKILL.md today; any
    // supporting files tomorrow), preserving relative layout.
    for (const entry of readdirSync(skill.dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      cpSync(join(skill.dir, entry.name), join(destDir, entry.name), { force: true });
    }
  }
  return { target: target.id, skill: skill.name, destDir, outcome: existed ? "updated" : "installed" };
}

/** Install the given skills into both CLI skills dirs (idempotent). */
export function installSkills(options: InstallOptions = {}): InstallResult {
  const homeDir = options.homeDir ?? process.env.HOME ?? homedir();
  const targets = options.targets ?? cliSkillTargets(homeDir);
  const skills = options.skills ?? discoverSkills([{ dir: bundledSkillsDir(), origin: "bundled" }]).skills;
  const mode = options.mode ?? "copy";
  const overwrite = options.overwrite ?? false;
  const records: InstalledSkillRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const target of targets) {
    for (const skill of skills) {
      let record: InstalledSkillRecord;
      try {
        record = installOne(skill, target, { mode, overwrite });
      } catch (error) {
        diagnostics.push({
          code: SKILL_CONFLICT, severity: "error",
          message: `Installing skill "${skill.name}" into ${target.dir} failed: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Check the destination is writable; the divergent or partial file was left for you to inspect.",
          path: target.dir,
        });
        continue;
      }
      records.push(record);
      if (record.outcome === "conflict") {
        diagnostics.push({
          code: SKILL_CONFLICT, severity: "warn",
          message: `Skill "${skill.name}" already exists at ${record.destDir} with different content; left untouched.`,
          hint: "Your file differs from the bundled madblox skill. Delete it and re-run to install the bundled copy, or pass overwrite:true explicitly to replace it.",
          path: record.destDir,
        });
      }
    }
  }
  if (skills.length === 0 && diagnostics.length === 0) {
    diagnostics.push({
      code: "SKILLS_DIR_MISSING", severity: "warn",
      message: `No skills found to install (bundled dir: ${bundledSkillsDir()}).`,
      hint: "Check the bundled skills pack ships with the companion (companion/skills/).",
      path: bundledSkillsDir(),
    });
  }
  return { records, diagnostics };
}

/** Convenience: install exactly the bundled madblox MIT pack. */
export function installBundledPack(options: Omit<InstallOptions, "skills"> & { bundledDir?: string } = {}): InstallResult {
  const bundledDir = options.bundledDir ?? bundledSkillsDir();
  const discovered = discoverSkills([{ dir: bundledDir, origin: "bundled" }]);
  const installed = installSkills({ ...options, skills: discovered.skills });
  return { records: installed.records, diagnostics: [...discovered.diagnostics, ...installed.diagnostics] };
}
