---
name: madblox-luau-quality
description: Keep Luau clean and honestly typed — StyLua formatting, --!strict typing, luau-lsp analyze with a Rojo sourcemap, and knowing what standalone analysis cannot prove.
---

# madblox-luau-quality

Write Luau that formats deterministically, typechecks as far as headless
tools honestly can, and gets verified in Studio for everything they cannot.
The toolchain and its limits are documented in research §4.4; the project
template (`devkit-template/`, landing via PR #10) carries the pins.

## When to use

- Writing or editing any `.luau` file in a Rojo project.
- A gate fails: `stylua --check`, `luau-lsp analyze`, or `rojo build`.
- Code review questions like "is this typed?", "will this run in Studio?",
  or "can I trust this clean check?".

## Inputs

- Rokit-pinned tools from `rokit.toml`: StyLua, Rojo, luau-lsp (exact pins
  in the project; do not substitute globally installed versions silently).
- Project config if present: `.stylua.toml` (formatter settings) and
  `.luaurc` (language/type settings, typically strict).
- A current sourcemap for analysis: `rojo sourcemap` output
  (`sourcemap.json`), generated from the current project tree.
- The files in scope: prefer formatting/checking only touched files unless
  the user asks for a tree-wide pass.

## Procedure

1. **Type from the first line.** New modules/scripts carry `--!strict`
   unless the project convention says otherwise (for example entry scripts
   where the project pins a different mode). Annotate public boundaries:
   exported functions, service/module APIs, and remote payloads.
2. **Format what you touched.** Run `stylua` on the files you edited, then
   confirm with `stylua --check <scope>` (the CI gate form). StyLua follows
   the Roblox Lua style guide deterministically — match the project's
   `.stylua.toml`, do not hand-format around it.
3. **Regenerate the sourcemap before analysing.** After tree changes:
   `rojo sourcemap` to refresh `sourcemap.json`, then
   `luau-lsp analyze --sourcemap sourcemap.json <src>` (flags per project
   CI). A stale sourcemap produces phantom missing-instance errors.
4. **Read results with the known limits (below).** Fix real errors in
   code/types. Do not silence them by sprinkling `any` casts or
   suppressions unless the value genuinely crosses an untyped boundary —
   and comment why when you do.
5. **Build.** `rojo build` confirms the tree still assembles into a place.
6. **Verify the rest in Studio.** Anything depending on real Roblox
   DataModel types (services, instances, events) still needs a Studio
   read-back or playtest (`madblox-studio-loop`, `madblox-playtest-debug`).
   State plainly which parts were proven headlessly and which were not.

## Safety & limits

- **Standalone `luau-lsp analyze` has no downloaded Roblox definitions.**
  Without engine definitions it cannot see Studio's real API types;
  DataModel-typed values can degrade to `any` upstream. A clean analyze is
  evidence about syntax and project-internal typing — it is **not** proof
  that Studio will accept the code or that APIs are used correctly.
- **Formatter churn is real cost.** Tree-wide reformatting creates huge,
  unreviewable diffs. Format touched files by default; widen scope only
  on request, and call out the churn when you do.
- **Strict is a tool, not a religion.** `--!strict` catches shape errors
  early; where strict fights a genuinely dynamic boundary, narrow the
  loosening to that boundary with a comment, rather than dropping the
  file out of strict entirely.
- **Pins rule.** If a check behaves differently locally vs CI, suspect
  tool version drift first: `rokit install` from the committed `rokit.toml`
  is the fix, not a locally favoured binary.

## Verification

- `stylua --check` clean on the touched scope.
- `luau-lsp analyze` with a freshly generated sourcemap: no new errors, or
  remaining errors explained (including which are standalone-definition
  artefacts vs real defects).
- `rojo build` succeeds.
- Studio verification done or explicitly deferred — never implied.

## Failure modes

- **Phantom instance errors:** stale sourcemap. Regenerate and re-run
  before changing any code.
- **"Clean" analyze, broken in Studio:** expected under the
  no-Roblox-definitions limit. Move the check to Studio; consider what
  the analyzer could not see and say so in the report.
- **Strict errors everywhere after enabling `--!strict`:** fix exported
  boundaries first, then internals; do not blanket-cast to `any` to make
  the red go away.
- **Format check fails on untouched files:** pre-existing drift. Report it,
  format only if the task owns those files.
- **Tool missing or wrong version:** re-run `rokit install`; on platform
  mismatches (see `madblox-rojo-project`), treat CI as the gate and report
  the local limitation honestly.
- **Lint/type tool disagrees with StyLua output:** StyLua defines style;
  fix the code to satisfy both (usually a line-break/clarity refactor),
  do not disable the formatter to win an argument.
