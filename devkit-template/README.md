# madblox Dev Kit template

A minimal, real Rojo place you can build, format-check, and typecheck
**headlessly** — no Roblox Studio required. Start here for a new game, or
onboard an existing one with `rojo syncback` (below).

## Pinned toolchain

Versions are pinned in [`rokit.toml`](rokit.toml); `rokit install` fetches
exactly these builds. Chosen as the latest stable releases from each
project's GitHub releases when this template was written:

| Tool | Pinned version | Source |
| --- | --- | --- |
| Rokit (toolchain manager itself) | 1.2.0 | <https://github.com/rojo-rbx/rokit/releases/tag/v1.2.0> |
| Rojo | 7.7.1 | <https://github.com/rojo-rbx/rojo/releases/tag/v7.7.1> |
| Wally | 0.3.2 | <https://github.com/UpliftGames/wally/releases/tag/v0.3.2> |
| StyLua | 2.6.0 | <https://github.com/JohnnyMorganz/StyLua/releases/tag/v2.6.0> |
| luau-lsp | 1.70.1 | <https://github.com/JohnnyMorganz/luau-lsp/releases/tag/1.70.1> |

## Clone → first headless build

```sh
git clone https://github.com/reduce/madblox.git
cd madblox/devkit-template

# 1. Install the pinned Rokit itself (once per machine; macOS/Linux):
curl -sSf https://raw.githubusercontent.com/rojo-rbx/rokit/v1.2.0/scripts/install.sh | bash -s -- 1.2.0
#    Pinned to 1.2.0 — the same version CI installs (see table above).
#    The `v1.2.0` URL pins the installer script and `bash -s -- 1.2.0`
#    passes the version to it; with no argument it would install the
#    latest Rokit release instead.
#    then make sure ~/.rokit/bin is on your PATH, e.g.:
export PATH="$HOME/.rokit/bin:$PATH"

# 2. Install the pinned project tools:
rokit install
#    Rokit prompts once to trust each new tool the first time. Approve
#    each prompt, or trust them all up front:
#      rokit trust rojo-rbx/rojo UpliftGames/wally JohnnyMorganz/stylua JohnnyMorganz/luau-lsp
#    In headless/CI runs use:  rokit install --no-trust-check

# 3. Build the place headlessly:
rojo build --output /tmp/madblox-template-check.rbxlx
ls -la /tmp/madblox-template-check.rbxlx

# 4. Format-check and typecheck (the same gates CI runs):
stylua --check src/
rojo sourcemap default.project.json --output sourcemap.json
luau-lsp analyze --sourcemap sourcemap.json src/
```

To edit the place live in Studio instead, run `rojo serve` here and connect
with the Rojo Studio plugin — the headless build above is the same project.

## What's in the place

`default.project.json` maps three services to files. That is the whole
template — no game content beyond proving each kind of mapping:

| DataModel service | On disk | Proves |
| --- | --- | --- |
| `ServerScriptService` | `src/server/` (`Example.server.luau`) | a server `Script` child inside the service (not `init.*`, which would make the service node itself the `Script`) |
| `ReplicatedStorage` | `src/shared/` (`Example.luau`) | a shared `ModuleScript` required by the server script |
| `Workspace` | `src/workspace/` (`ExamplePart.model.json`) | a non-script instance (an anchored `Part`) |

Formatting is configured in [`.stylua.toml`](.stylua.toml) (tabs, width 120);
run `stylua src/` to apply it. Strict Luau mode is configured in
[`.luaurc`](.luaurc).

## Wally dependencies

[`wally.toml`](wally.toml) ships with no dependencies. Add some under
`[dependencies]` / `[server-dependencies]` / `[dev-dependencies]`, then:

```sh
wally install   # populates Packages/, ServerPackages/, DevPackages/ (gitignored)
```

and map the package folders into `default.project.json` (e.g.
`"Packages": { "$path": "Packages" }` under `ReplicatedStorage`).

> **Apple Silicon note:** Wally 0.3.2 (the latest stable release) ships an
> x86_64 macOS binary only, so on Apple Silicon `wally` needs Rosetta 2
> (`softwareupdate --install-rosetta`) or it fails with “Bad CPU type in
> executable”. CI runs on Linux and is unaffected.

## Onboarding an existing game (`rojo syncback`)

Syncback converts a saved place file into an on-disk Rojo layout. It
cannot add or remove Instances that exist only in the project file or
only in the place file, so start from a **clean** onboarding project —
not from this template's `default.project.json` and `src/` examples.
Reusing the template project aborts when your place lacks a service it
maps (e.g. `ReplicatedStorage`), and template example files that are
not part of your place get removed instead of converted.

1. In Roblox Studio, open your existing game and **Save to File** as a
   `.rbxlx` (or `.rbxl`) place file, e.g. `~/my-game.rbxlx`. Close Studio —
   syncback works on the file, not a live session. Note which top-level
   services your place actually has (Studio Explorer, before closing).
2. Create a clean onboarding project in a fresh, empty directory. Name
   only the services present in your place file, each mapped to its own
   **empty** directory — no template example files. The example below is
   for a place whose only service is `Workspace`; add a tree node and a
   matching empty directory for every other service your place has
   (e.g. `ServerScriptService`, `ReplicatedStorage`, `StarterGui`), and
   omit every template service your place does not have:

   ```sh
   # Run from your devkit-template checkout (where `rokit install`
   # put the pinned tools on PATH). Create one empty directory per
   # service present — `src/workspace` for the example below:
   mkdir -p ~/my-game/src/workspace
   ```

   and save this as `~/my-game/onboard.project.json`:

   ```json
   {
   	"name": "my-game",
   	"tree": {
   		"$className": "DataModel",
   		"Workspace": {
   			"$path": "src/workspace"
   		}
   	}
   }
   ```

3. Preview what syncback would write:

   ```sh
   rojo syncback --dry-run --input ~/my-game.rbxlx ~/my-game/onboard.project.json
   ```

4. Run it for real (drop `--dry-run`; add `--non-interactive` to skip the
   confirmation prompt):

   ```sh
   rojo syncback --input ~/my-game.rbxlx ~/my-game/onboard.project.json
   ```

5. Review the result like any other change — `git status` / `git diff`
   if the new directory is a repo — then prove the onboarded game
   builds headlessly:

   ```sh
   rojo build ~/my-game/onboard.project.json --output /tmp/my-game.rbxlx
   stylua --check ~/my-game/src/
   ```

   Once it builds, the generated `onboard.project.json` and `src/` are
   your game's Rojo project — e.g. copy them into your `devkit-template`
   checkout as its `default.project.json` and `src/`, replacing the
   template examples, if that is where the game will live.

   Syncback is not a complete, automatic conversion of every game:
   instances outside the services named in the clean project file, and
   some binary-only assets, need manual follow-up in the project file
   and on disk. The headless build in step 5 is how you know it worked.

## Headless gates and their limits

CI (`.github/workflows/devkit-template-ci.yml`, path-filtered to
`devkit-template/**`) runs on every push/PR touching this template:

1. `rokit install --no-trust-check` — pinned tools (Rojo, Wally, StyLua, luau-lsp)
2. `wally install` — validates `wally.toml`
3. `rojo build` — the place builds to `.rbxlx`, and contains a `Script` child inside the `ServerScriptService` item (regression guard for #16)
4. `stylua --check src/` — formatting matches `.stylua.toml`
5. `rojo sourcemap` + `luau-lsp analyze` — strict-mode Luau typecheck

The typecheck leg is real (it fails on strict type errors in your code),
with one explicit limitation: `luau-lsp analyze` in standalone mode does
not download Roblox API definitions, and DataModel instance types resolve
to `any` upstream. So misuse of Roblox APIs may not be caught headlessly —
it catches type errors in your own Luau, not every Studio-only mistake.
That trade-off is stated here rather than hidden.
