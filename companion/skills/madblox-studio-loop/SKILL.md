---
name: madblox-studio-loop
description: Drive Roblox Studio safely through the official Studio MCP server — connect, target one studio_id, inspect before editing, edit scripts, save without publishing.
---

# madblox-studio-loop

Connect an agent to Roblox Studio through the **official** Studio MCP server,
inspect a place before touching it, make small reviewed edits, and save —
never publish. This skill is about safe driving, not about game design.
Ground truth for the tool surface: the official docs at
https://create.roblox.com/docs/studio/mcp (research §4.1).

## When to use

- The task needs the live place: read the Explorer tree, inspect instances,
  read or edit scripts in Studio, check Studio state, or save a place.
- An edit must land in Studio rather than only on disk (see
  `madblox-rojo-project` for the filesystem-first alternative).
- You are setting up or verifying an MCP connection for any other madblox
  skill.

Do not use this skill to publish, to spend Robux, or to bypass moderation or
permission scopes. Do not use it when the change is fully expressible as a
Rojo project edit plus a headless build — prefer that path (see the
`dev-loop` loop).

## Inputs

- Roblox Studio installed (latest) with a place open, and Studio enabled as
  an MCP server (Assistant → Manage MCP Servers → "Enable Studio as MCP
  server").
- An MCP client the user trusts (for example Claude Code, Codex, Cursor, or
  VS Code via quick-connect, or a manual JSON config).
- The target place identified, and — when more than one Studio is running —
  the intended `studio_id`.
- The user's intended edit scope: read-only, or edit-and-save. Default to
  read-only until the user says otherwise.

## Procedure

1. **Confirm prerequisites.** Studio is installed and open, a place is open,
   and the MCP server is enabled. If Studio is not installed, stop and say
   so — do not improvise a substitute transport. (Spike #1 hit exactly this
   blocker; the loop is unproven on a machine without Studio.)
2. **Connect.** Use the client's quick-connect for Studio MCP where offered.
   Otherwise configure the local helper directly: on macOS
   `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`, on Windows
   `%LOCALAPPDATA%\Roblox\mcp.bat` (official docs are authoritative; verify
   the path on the user's machine rather than assuming).
3. **List and pick the target.** Call `list_roblox_studios` and select the
   `studio_id` for the intended place. Every subsequent call carries that
   `studio_id`. If several studios are open and the target is ambiguous,
   ask the user — never guess.
4. **Inspect before editing.** Use `search_game_tree` and
   `inspect_instance` to see what exists; use `script_search` (bounded) or
   `script_grep` (bounded) to find code, then `script_read` the exact
   scripts you intend to change. Note anything that looks user-edited
   recently; if a script changed since you read it, re-read before writing
   (stale-read refusal: never overwrite a human's fresher edit).
5. **Check state.** Call `get_studio_state` to confirm you are in Edit mode
   (not mid-playtest) before editing.
6. **Edit narrowly.** Prefer `multi_edit` for targeted script changes over
   wholesale rewrites. Keep each change small enough to describe in one
   sentence, and re-read the edited region afterwards to confirm the result.
7. **Verify in place.** Re-read the edited script, and check the console
   (`get_console_output`) for errors introduced by the edit.
8. **Save, never publish.** Use `save_place` when the user asked for a save.
   `save_place` does not publish; publishing, marketplace submission, and
   any `open_place`/`close_place` on another place need explicit user
   direction.

## Safety & limits

- **Trust warning (official):** an MCP client can read and modify content in
  *any* place the user can open in Studio, not only the currently open one.
  Only connect clients the user trusts, surface the target `studio_id` in
  every report, and prefer approval-gated/read-only modes where the client
  offers them.
- **Multiple sessions are a hazard, not a feature to exploit silently.**
  Multi-instance support means `studio_id` discipline is mandatory; a wrong
  id edits the wrong place.
- **Save ≠ publish.** Never publish, and never use `open_cloud_invoke`
  scopes that can publish, spend, or affect players without the user's
  explicit, scoped grant. Studio holds Open Cloud credentials; the client
  never sees them, and the user alone grants scopes (per-person, per-game
  Safe/Balanced/Full/Custom). Never ask the user to paste an API key.
- `execute_luau` runs code in Edit/Client/Server context — powerful and
  easy to misuse. Use it for diagnosis, not as a shortcut around editing
  scripts properly, and say which context you ran in.

## Verification

- The `studio_id` used is named in your report, and a read-back
  (`script_read` / `inspect_instance`) confirms the intended end state.
- `get_studio_state` confirms the expected mode before and after edits.
- Console output after the edit shows no new errors attributable to it.
- If you saved, say so explicitly; if you did not save, say that too.

## Failure modes

- **Studio not installed / MCP server not enabled:** stop, report the exact
  prerequisite missing, and offer the headless Rojo path instead.
- **Helper missing after a Studio update:** the local `StudioMCP` helper
  path may have moved; re-check the official docs/manual config rather
  than inventing a path.
- **Wrong or ambiguous `studio_id`:** re-list studios; do not retry edits
  against a guessed target.
- **Stale read:** the script changed under you (user editing in Studio).
  Re-read and re-decide; never force your older copy over theirs.
- **Permission/scope refusal from Open Cloud:** report the scope that was
  refused; the user grants or declines it in Studio — do not work around it.
- **No place open:** `list_roblox_studios` may succeed while edits still
  have nowhere to land; confirm a place is actually open.
