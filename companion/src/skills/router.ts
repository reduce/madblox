import type { LoadedSkill } from "./discovery";

/**
 * Skills router (issue #5): metadata + keyword scoring, no LLM call.
 *
 * Each skill is scored against the prompt from its frontmatter only
 * (name tokens, explicit `keywords`, description tokens) — bodies are
 * loaded into provider context only for the selected few, never all.
 * Scoring is deterministic: distinct prompt tokens, weighted by field.
 * Ties break by skill name so results are stable across runs.
 */

export interface ScoredSkill {
  skill: LoadedSkill;
  score: number;
  /** Prompt tokens that matched, for explainability/tests. */
  matchedTokens: string[];
}

export interface RouteOptions {
  /** Max skills to select. Default 2 (fewest that covers a task). */
  maxSkills?: number;
  /** Minimum score to select. Default 1. */
  minScore?: number;
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "with", "my",
  "me", "i", "you", "it", "is", "are", "be", "when", "this", "that", "want",
  "make", "please", "help", "using", "use", "used", "from", "into", "how",
]);

export function tokenize(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  const out: string[] = [];
  for (const token of tokens) {
    if (token.length < 3 || STOPWORDS.has(token)) continue;
    out.push(token);
    // Also index hyphenated parts ("playtest-debug" -> "playtest", "debug").
    if (token.includes("-")) {
      for (const part of token.split("-")) {
        if (part.length >= 3 && !STOPWORDS.has(part)) out.push(part);
      }
    }
  }
  return out;
}

function skillTokens(skill: LoadedSkill): { name: Set<string>; keywords: Set<string>; description: Set<string> } {
  return {
    name: new Set(tokenize(skill.name)),
    keywords: new Set(skill.keywords.map((k) => k.toLowerCase())),
    description: new Set(tokenize(skill.description)),
  };
}

export function scoreSkill(skill: LoadedSkill, promptTokens: Set<string>): ScoredSkill {
  const fields = skillTokens(skill);
  let score = 0;
  const matched: string[] = [];
  for (const token of promptTokens) {
    let weight = 0;
    if (fields.name.has(token)) weight += 5;
    if (fields.keywords.has(token)) weight += 4;
    if (fields.description.has(token)) weight += 1;
    // Exact skill-name mention in the prompt is the strongest signal.
    if (token === skill.name.toLowerCase()) weight += 20;
    if (weight > 0) {
      score += weight;
      matched.push(token);
    }
  }
  return { skill, score, matchedTokens: matched.sort() };
}

/** Select the fewest relevant skills for a prompt (usually 0-2). */
export function selectSkills(skills: LoadedSkill[], prompt: string, options: RouteOptions = {}): ScoredSkill[] {
  const maxSkills = options.maxSkills ?? 2;
  const minScore = options.minScore ?? 1;
  if (maxSkills <= 0 || prompt.trim() === "") return [];
  const promptTokens = new Set(tokenize(prompt));
  if (promptTokens.size === 0) return [];
  return skills
    .map((skill) => scoreSkill(skill, promptTokens))
    .filter((s) => s.score >= minScore)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, maxSkills);
}

/**
 * Render selected skills as provider context text. Full bodies are
 * included only for selected skills — this is the injection payload
 * for both the API provider (system message) and spawn-CLI providers
 * (JSON payload `skillsText` field; see providers.ts).
 */
export function formatSelectedSkills(selected: ScoredSkill[]): string {
  if (selected.length === 0) return "";
  const blocks = selected.map(({ skill }) =>
    `### Skill: ${skill.name}\n${skill.description}\n\n${skill.body.trim()}`);
  return [
    "Relevant madblox skills were selected for this task by the skills router.",
    "Apply the selected skill(s) below; ignore skills not shown.",
    "",
    ...blocks,
  ].join("\n");
}
