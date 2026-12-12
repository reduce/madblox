# madblox skills

madblox's own agent skills for working on Roblox games with a coding agent
(Claude Code, Codex, and similar tools). Each skill is a single `SKILL.md`
file with YAML frontmatter (`name` matching its directory, one-line
`description`) plus When to use / Inputs / Procedure / Safety & limits /
Verification / Failure modes sections. All text here is original madblox
work under the MIT licence — see [`../LICENSE`](../LICENSE) and
[`../NOTICE.md`](../NOTICE.md) for attribution and licence notes.

## Index

| Skill | Use it when |
|---|---|
| [`madblox-studio-loop`](madblox-studio-loop/SKILL.md) | Driving Roblox Studio through the official Studio MCP server: connect, target one `studio_id`, inspect, edit scripts, save (never publish). |
| [`madblox-rojo-project`](madblox-rojo-project/SKILL.md) | Working in a Rokit-pinned Rojo/Wally/StyLua project: template scaffold (`devkit-template/`, via PR #10), `rojo syncback` onboarding, headless build/format/typecheck gates. |
| [`madblox-playtest-debug`](madblox-playtest-debug/SKILL.md) | Proving runtime behaviour: playtest → console/screenshot evidence → diagnose → minimal fix → re-test the same recipe, within a bounded iteration budget. |
| [`madblox-luau-quality`](madblox-luau-quality/SKILL.md) | Writing/reviewing Luau: StyLua formatting, `--!strict` typing, `luau-lsp analyze` with a Rojo sourcemap — and the limits of standalone analysis. |

Skills reference each other by name (for example, `madblox-playtest-debug`
hands fixes to `madblox-rojo-project` or `madblox-studio-loop`). Companion
agent loops live in [`../loops/`](../loops/) (`dev-loop`,
`playtest-fix-loop`, `ci-gate-loop`) and helper scripts in
[`../tools/`](../tools/); see those directories for the loop definitions.

## How agents load them

Skills follow the common `SKILL.md` convention (YAML frontmatter + Markdown
body) used by Claude Code, Codex, and other agent clients:

- **Claude Code:** copy or symlink this `skills/` directory (or a single
  skill folder) into your Claude skills location — typically
  `~/.claude/skills/` for user skills, or `.claude/skills/` in a project —
  keeping the `skills/<name>/SKILL.md` layout intact.
- **Codex and other clients:** copy/symlink into the client's documented
  skills directory (typically `~/.codex/skills/` for Codex) with the same
  `skills/<name>/SKILL.md` layout. Client versions differ; follow your
  client's docs if its skills path has moved.
- **No install:** an agent can also just read a `SKILL.md` file directly
  when a task matches its description. Point the agent at the file and the
  frontmatter `description` tells it when the skill applies.

Verify a skill loaded by checking that the agent can name the skill and its
trigger conditions — not merely that the files exist on disk.

## Licence

MIT (see [`../LICENSE`](../LICENSE)). Inspiration sources and the
reference-only projects we drew no text or code from are credited in
[`../NOTICE.md`](../NOTICE.md).
