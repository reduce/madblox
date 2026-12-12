---
name: madblox-rojo-project
description: Work in a Rokit-pinned Rojo/Wally/StyLua project — scaffold or syncback onboarding, headless build/format/typecheck gates, and safe Studio sync.
---

# madblox-rojo-project

Treat a Rojo project on disk as the diffable source of truth: scaffold from
the madblox template, onboard an existing game with `rojo syncback`, and
gate every change headlessly (build, format, typecheck) before it goes near
Studio. Background: research §4.4 and §6 Phase 2.

## When to use

- Starting a new game/project, or onboarding an existing place into files.
- Any script change that should show up in `git diff` and CI rather than
  existing only inside a `.rbxl`/`.rbxlx` place file.
- You need no-Studio verification (build/format/lint) before a Studio
  session (see `madblox-studio-loop` and the `dev-loop` loop).

Do not use Rojo sync to push unreviewed changes into a place the user is
actively editing by hand in Studio. Resolve which side is authoritative
first.

## Inputs

- The madblox Dev Kit template at `devkit-template/` in this repo. Note:
  it lands via PR #10 — until that PR merges, reference the path but do not
  assume it exists on `main` yet.
- Rokit installed, with the project's `rokit.toml` pinning exact tool
  versions (Rojo, Wally, StyLua, luau-lsp). Never float versions.
- A clean (or knowingly dirty) git tree — syncback and sync both overwrite.
- For onboarding: the existing game saved as `.rbxlx` from Studio.

## Procedure

1. **Scaffold.** Copy `devkit-template/` (once merged) as the starting
   point, or adapt its `rokit.toml`, `default.project.json`, `.stylua.toml`,
   and `.luaurc` into an existing project. Run `rokit install` to fetch the
   pinned tools, then `wally install` for packages.
2. **Understand the tree mapping.** `default.project.json` maps project
   folders onto DataModel services (for example `src/server` →
   `ServerScriptService`, `src/shared` → `ReplicatedStorage`). Read the
   mapping before adding files; misplaced files sync to the wrong realm.
3. **Onboard an existing game (syncback).** Save the place as `.rbxlx` in
   Studio, lay out/adapt the project tree to match, run the syncback
   command in dry-run mode first (`rojo syncback` per the template README),
   review the proposed diff, then run it for real. Conversion of existing
   games is limited/manual — expect to hand-fix structure, not magic.
4. **Make changes on disk.** Edit `.luau` files in the mapped folders.
   Scripts that must run as the filesystem defines them belong here, not
   only in Studio.
5. **Run the headless gates** (exact commands per the template/CI):
   - `rojo build` — the project assembles into a place file without error.
   - `stylua --check <src>` — formatting is clean (format with `stylua`
     on touched files when editing; see `madblox-luau-quality`).
   - Typecheck via `luau-lsp analyze` with a fresh sourcemap
     (`rojo sourcemap`), subject to the limits in `madblox-luau-quality`.
   - `wally install` succeeds for any changed dependencies.
6. **Sync deliberately.** Only after gates pass and the user agrees:
   `rojo serve`/`rojo sync` (or the project's documented sync command, or
   the Rojo Studio plugin if the project uses two-way sync) — then verify
   in Studio per `madblox-studio-loop`.

## Safety & limits

- **Sync overwrites.** Check `git status` first; never sync into a place
  with unsaved Studio work you have not accounted for. Dry-run syncback
  before real syncback, always.
- **Generated files are not source.** Sourcemaps, build outputs (`.rbxlx`
  artefacts), and `Packages/` forests belong in `.gitignore`; do not commit
  them as if authored.
- **Pin everything.** Tool versions come from `rokit.toml`; if a tool
  misbehaves, fix the pin deliberately (and say so), do not hand-install a
  different version globally.
- Rojo sync makes Studio edits land in files and file edits land in Studio
  — that power cuts both ways. One authoritative side per file at a time.

## Verification

- `rojo build` exits cleanly and produces the expected artefact.
- `stylua --check` is clean on the touched source tree.
- `luau-lsp analyze` (with regenerated sourcemap) reports no new errors —
  with the standalone-definitions caveat documented in
  `madblox-luau-quality`.
- `git diff` shows exactly the intended files; after sync, a Studio
  read-back (per `madblox-studio-loop`) confirms the same content.

## Failure modes

- **Template not on `main` yet:** `devkit-template/` arrives via PR #10.
  Until merged, reuse its files by reference/PR branch, and say which.
- **Wally binary/platform mismatch:** a pinned Wally release may not run
  natively on the host (for example an x86_64-only macOS binary on Apple
  Silicon, as documented in PR #10). Treat CI (Linux) as the gate and
  report the local blocker honestly instead of silently skipping installs.
- **Tree-mapping mismatch:** files land in the wrong service/realm during
  sync. Stop, fix `default.project.json`, re-sync from a clean state.
- **Syncback surprises:** existing games convert imperfectly; review the
  full diff, hand-fix instances/models, and keep the original `.rbxlx`
  until the project builds and plays correctly.
- **Stale sourcemap:** typecheck results pointing at missing instances
  usually mean the sourcemap predates the current tree — regenerate it.
