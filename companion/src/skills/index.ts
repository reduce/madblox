import type { Diagnostic } from "../diagnostics";
import { discoverDefaultSkills, type LoadedSkill } from "./discovery";
import { formatSelectedSkills, selectSkills, type RouteOptions, type ScoredSkill } from "./router";

export * from "./discovery";
export * from "./router";
export * from "./installer";

export interface RoutedSkills {
  selected: ScoredSkill[];
  selectedNames: string[];
  /** Provider-context text for selected skills ("" when none). */
  skillsText: string;
  diagnostics: Diagnostic[];
}

/**
 * One-call routing for a chat turn: discover (when no catalog is
 * supplied), select the fewest relevant skills for the prompt, and
 * render their bodies as injection text. Discovery diagnostics pass
 * through; a missing/broken pack degrades to no skills, never a throw.
 */
export function routeSkillsForPrompt(
  prompt: string,
  catalog?: LoadedSkill[],
  options: RouteOptions & { diagnostics?: Diagnostic[] } = {},
): RoutedSkills {
  const diagnostics: Diagnostic[] = [...(options.diagnostics ?? [])];
  let skills = catalog;
  if (!skills) {
    const discovered = discoverDefaultSkills();
    skills = discovered.skills;
    diagnostics.push(...discovered.diagnostics);
  }
  const selected = selectSkills(skills, prompt, options);
  return {
    selected,
    selectedNames: selected.map((s) => s.skill.name),
    skillsText: formatSelectedSkills(selected),
    diagnostics,
  };
}
