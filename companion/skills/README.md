# companion bundled skills pack (issue #5)

The skills in this directory are the madblox companion's **bundled pack**:
verbatim copies of madblox's own MIT skill pack from the repo-root
[`../../skills/`](../../skills/) (`madblox-luau-quality`,
`madblox-playtest-debug`, `madblox-rojo-project`, `madblox-studio-loop`).
They ship inside the companion so a fresh user gets Roblox-correct agent
behaviour with no manual setup:

- **Discovery/loading** (`src/skills/discovery.ts`) reads this bundled dir
  first, then the repo pack when running from a checkout (identical copies
  dedupe silently), then user-configured external dirs. Every
  `<name>/SKILL.md` frontmatter (`name`/`description`, optional `keywords`)
  is parsed defensively: missing/malformed frontmatter yields a
  `SKILL_FRONTMATTER_INVALID` diagnostic and the skill is skipped, never a
  crash. A missing pack dir yields `SKILLS_DIR_MISSING`.
- **Router** (`src/skills/router.ts`) selects the fewest relevant skills
  per prompt (default max 2) by deterministic metadata + keyword scoring
  — skill-name tokens and explicit `keywords` weigh most, description
  tokens less, an exact skill-name mention most of all. No LLM call.
  Bodies load only for selected skills.
- **Injection** (`src/chatTurn.ts` → `src/providers.ts`): when a chat
  turn supplies `availableSkills`, selected bodies ride in
  `ProviderTurnInput.skillsText`. The OpenAI-compatible API provider
  appends it to the system message. Spawn-CLI providers (Claude Code /
  Codex) receive it as the `skillsText`/`skills` fields of the JSON turn
  payload — the system-prompt-style injection mechanism for that seam.
  **GUESS (unverified):** no live CLI turn has confirmed either the
  payload field is consumed as system context by a real CLI, or that
  natively-installed skills (next bullet) are auto-discovered by it.
- **Installer** (`src/skills/installer.ts`, explicit API — no automatic
  install runs on startup): `installBundledPack({ homeDir })` copies the
  bundled pack into `~/.claude/skills/` (Claude Code) and
  `~/.codex/skills/` (Codex). It is idempotent (identical destinations
  are skipped) and never overwrites a divergent user file — that is
  reported as a `SKILL_INSTALL_CONFLICT` diagnostic unless
  `overwrite: true` is passed explicitly. `homeDir` is overridable so
  tests use a temp HOME. **GUESS (unverified):** the Codex skills dir
  (`~/.codex/skills`) follows the repo `skills/README.md` convention;
  Codex's actual skills-dir convention was not verified on this machine
  (no Codex install exercised). The Claude Code path follows the same
  convention. Both are single constants (`installer.ts`) to fix if a
  client moves its dir.

## Licence discipline

Only madblox's own **MIT** skills are bundled in this slice (root
[`LICENSE`](../../LICENSE); see [`NOTICE.md`](NOTICE.md) here and the
repo-root [`../../NOTICE.md`](../../NOTICE.md) for attribution). Per
`docs/decisions/004-licence-policy.md`, external packs are **not copied**
into this bundle. In particular **EL4CTEO/gamedev-skills** (referenced
in issue #5; the researched `gamedev-skills/awesome-gamedev-agent-skills`
is Apache-2.0 and `EL4CTEO/roblox-skills` is MIT per decision 004 — both
vendor-*permitted* categories, but not vendored in this slice) can be
used by pointing `MADBLOX_SKILLS_DIR` at a user-installed checkout:

```bash
MADBLOX_SKILLS_DIR=/path/to/your/skills-pack   # path-list, platform delimiter
```

External dirs are routing-only: discovered and selectable by the router,
but the bundled-pack installer never copies them. No GPL/AGPL/
source-available/custom-licensed content is bundled.
