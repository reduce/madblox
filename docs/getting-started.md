# Build your own Roblox game with madblox

A practical guide from a blank machine to a playtested Roblox place, using
madblox's skills, the Dev Kit template, and (optionally) the companion app.

This guide is deliberately blunt about what is proven and what is not. Read
[Status](#status-what-is-and-is-not-proven) before you plan around it.

## What madblox is

madblox is a **bring-your-own-AI** workflow for Roblox Studio. You keep the
coding agent you already use (Claude Code, Codex, Cursor, or anything that
speaks MCP), and madblox gives it:

| Piece | What it gives you | Where |
| --- | --- | --- |
| Skills | Instructions an agent loads so it drives Studio, Rojo, Luau, and playtests safely | [`skills/`](../skills/) |
| Loops | Written workflows (doctor → edit → gates → playtest → fix) with hard iteration caps | [`loops/`](../loops/) |
| Dev Kit template | A real, headless-buildable Rojo project with pinned tools | [`devkit-template/`](../devkit-template/) |
| Doctor | One command that says whether this machine can run the loop and what is missing | [`tools/madblox-doctor.sh`](../tools/madblox-doctor.sh) |
| Companion (optional) | Desktop broker that exposes Studio MCP over loopback HTTP with approval gates, playtest, assets | [`companion/`](../companion/) |

madblox does **not** contain a model, an AI subscription, a Roblox account,
or a publisher. The model is yours; the loop is madblox's.

## Prerequisites

| Need | Why | Check |
| --- | --- | --- |
| Roblox Studio (latest) | Contains the official `StudioMCP` server; everything in-Studio runs through it | Open Studio once |
| A coding agent with MCP support | Claude Code, Codex, Cursor, VS Code, etc. | `claude --version` / `codex --version` |
| Git | Rojo projects are diffable source; loops assume a clean tree | `git --version` |
| Node.js | Only for the optional companion (see [`companion/package.json`](../companion/package.json)) | `node --version` |
| Rokit + Rojo/Wally/StyLua/luau-lsp | Headless build/format/typecheck gates | Installed per-project below |

Roblox Studio's MCP server is enabled inside Studio:
**Assistant → Manage MCP Servers → "Enable Studio as MCP server"**. Official
docs and client quick-connect instructions:
<https://create.roblox.com/docs/studio/mcp>.

The server helper path differs per OS:

- macOS: `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`
- Windows: `%LOCALAPPDATA%\Roblox\mcp.bat`

Verify the path on the machine instead of trusting this table.

## Step 0 — Check the host

Clone this repository and run the doctor from its root:

```sh
git clone https://github.com/reduce/madblox.git
cd madblox
./tools/madblox-doctor.sh
```

Output is one `PASS|WARN|FAIL  <check>  <detail>` line per check plus a
summary. Exit `0` means no FAILs (WARNs are fine); exit `1` means the Studio
loop cannot run yet. The most common first result is:

```text
FAIL  studio-app  not found ... -- install Roblox Studio
FAIL  studio-mcp  StudioMCP helper not found ...
```

Fix those two, then re-run. Missing Rojo tools are WARNs here because the
project installs them itself in the next step.

## Step 1 — Start a game from the Dev Kit template

The template is a complete minimal Rojo project: a server script, a shared
module, and a workspace part. Copy it out; do not edit the template in
place.

```sh
cp -r devkit-template ~/my-game
cd ~/my-game
```

### Install the pinned toolchain

Rokit pins exact versions in [`rokit.toml`](../devkit-template/rokit.toml).
Install Rokit itself once per machine (this is the version the repository
pins and CI uses):

```sh
curl -sSf https://raw.githubusercontent.com/rojo-rbx/rokit/v1.2.0/scripts/install.sh | bash -s -- 1.2.0
export PATH="$HOME/.rokit/bin:$PATH"
```

Then install the project's tools:

```sh
rokit install
# First run asks you to trust each tool; approve, or pre-trust:
#   rokit trust rojo-rbx/rojo UpliftGames/wally JohnnyMorganz/stylua JohnnyMorganz/luau-lsp
# Headless/CI:
#   rokit install --no-trust-check
```

### Prove it builds before writing any game code

```sh
rojo build --output /tmp/my-game.rbxlx
ls -la /tmp/my-game.rbxlx

stylua --check src/
rojo sourcemap default.project.json --output sourcemap.json
luau-lsp analyze --sourcemap sourcemap.json src/
```

All four must pass. This is the no-Studio baseline: if the template does not
build, nothing later in the guide is trustworthy.

> **Apple Silicon note:** Wally 0.3.2 ships an x86_64 macOS binary. If
> `wally install` says "Bad CPU type in executable", install Rosetta 2
> (`softwareupdate --install-rosetta`) or run the Wally-dependent steps in CI
> on Linux.

## Step 2 — Understand the tree mapping

Rojo maps folders on disk to Roblox DataModel services. The template's
[`default.project.json`](../devkit-template/default.project.json) does this:

| Folder | Service | Runs where |
| --- | --- | --- |
| `src/server/` | `ServerScriptService` | Server only |
| `src/shared/` | `ReplicatedStorage` | Both, via `require` |
| `src/workspace/` | `Workspace` | The live 3D world |

Add files to the matching folder. A script placed in `src/shared/` is a
`ModuleScript`; one in `src/server/` ending `.server.luau` is a `Script`.
Getting this wrong is the usual cause of "it works in Studio but not from
Rojo" (or vice versa).

To edit the place live instead of rebuilding, run `rojo serve` and connect
with the Rojo Studio plugin. The headless build and the live sync are the
same project.

## Step 3 — Give your agent the skills

Skills are plain `SKILL.md` files with frontmatter; any agent that reads them
can use them.

```sh
# Claude Code (user-level)
mkdir -p ~/.claude/skills
cp -r skills/madblox-* ~/.claude/skills/

# Codex (user-level)
mkdir -p ~/.codex/skills
cp -r skills/madblox-* ~/.codex/skills/
```

For a single project, put them under `.claude/skills/` in the game repo
instead. If you do not want to install anything, point the agent at the
relevant file and let its frontmatter decide whether the skill applies.

Verify loading by asking the agent to name a skill and its trigger
conditions — not by checking that the files exist.

The four skills and when they matter:

| Skill | Ask the agent to use it when… |
| --- | --- |
| `madblox-studio-loop` | You need to read or edit the live place in Studio, pick a `studio_id`, and save without publishing |
| `madblox-rojo-project` | You are scaffolding a new game or onboarding an existing place into files |
| `madblox-luau-quality` | Luau formatting/typecheck gates fail, or you want a review of typing |
| `madblox-playtest-debug` | A bug only shows up at runtime; you need console/screenshot evidence and a bounded fix loop |

## Step 4 — Make your first change

Start with the smallest change that exercises the whole pipeline. In
`src/shared/Example.luau`, change the message:

```lua
function Example.message(): string
	return "hello from my game"
end
```

Run the gates again:

```sh
stylua --check src/
rojo build --output /tmp/my-game.rbxlx
rojo sourcemap default.project.json --output sourcemap.json
luau-lsp analyze --sourcemap sourcemap.json src/
```

Then prove it at runtime. Open the built place (`/tmp/my-game.rbxlx`) in
Studio, enable the MCP server, and ask your agent:

> Use `madblox-studio-loop`. List studios, pick the one with my game open,
> start a playtest, capture the console, and confirm the server printed
> `hello from my game`. Stop play when done.

The expected evidence is the `print` line from
`src/server/Example.server.luau`. If the console shows the old message, the
place you opened was not rebuilt or Rojo pointed at the wrong project.

### The request shape that works

Every runtime task should carry a **pass criterion** before the first run:

> After `<steps>`, `<observable>` must be `<value/state>`.

For example: "After the server starts, the Output window must contain
`hello from my game`." Without one, a playtest is a vibe check, not a test.

## Step 5 — Add real game code

The loop is the same for every feature:

1. **Write files** in the mapped folder (`src/server`, `src/shared`,
   `src/workspace`).
2. **Format**: `stylua src/`.
3. **Gate**: `stylua --check src/`, `rojo build`, fresh
   `rojo sourcemap` + `luau-lsp analyze`.
4. **Playtest** with a written scenario and pass criterion.
5. **Fix and re-run the same recipe** if it fails.
6. **Save** with `save_place` (Studio MCP) or commit the files. Neither
   publishes.

A concrete next feature: a coin pickup is a `Part` under `Workspace` plus a
server script listening to `Touched`, granting a value in a shared module.
Write it on disk, gate it headlessly, then prove it with a playtest that
walks a character into the part and checks the score in the console or UI.

Use `madblox-playtest-debug` for step 5; it enforces a default budget of 3
fix attempts so the agent reports instead of thrashing.

## Using the loops

`loops/*.yaml` are **specs**, not executables. No runner ships in this
repository yet. You can run one by handing it to your agent, or by following
it yourself. They are still useful as a contract: gates, evidence, iteration
caps, and stop conditions.

| Loop | Use it for | Cap |
| --- | --- | --- |
| `dev-loop.yaml` | One prompt: doctor → verify place → investigate → approve → edit → headless gates → playtest → save | 1 pass |
| `playtest-fix-loop.yaml` | Playtest → capture → diagnose → minimal fix → re-run the same recipe | 5 fixes |
| `ci-gate-loop.yaml` | The no-Studio gates (Rokit/Wally/Rojo/StyLua/luau-lsp) for PRs and CI | 1 pass |

Example invocation to an agent:

> Run `loops/dev-loop.yaml` for `~/my-game`. `prompt`: "The door should open
> when a player touches it." `approval_mode`: `approve_edits`. Stop at the
> first blocking failure and show me the evidence.

If a loop hits its cap, the correct outcome is `EXHAUSTED` — evidence
returned to you, not another silent retry.

## Optional: the companion app

The companion is a local broker, useful when you want approval gates,
playtest evidence capture, or a GUI instead of wiring MCP manually.

```sh
cd companion
npm install --no-audit --no-fund
npm test                    # stub-MCP contract tests
npm start                   # Electron app
npm run start:headless      # probe the helper, list sessions, exit
```

It binds `127.0.0.1` only and exposes `/health`, `/sessions`, `/tools`,
`/playtest/*`, `/assets/*`, and `/animation/*` over loopback HTTP. Writes are
classified and gated:

| `MADBLOX_APPROVAL_MODE` | Behaviour |
| --- | --- |
| `read_only` (default) | Every write-class call is denied; reads work |
| `approve_edits` | Each write waits for an explicit approval |
| `full_auto` | Writes proceed and are logged as evidence |

Unknown tools default to write-class. In `read_only` mode a playtest cannot
start (start is a write), so set `approve_edits` when you want the playtest
loop. Connection and provider settings are environment variables listed in
[`companion/README.md`](../companion/README.md); credentials are never
stored or logged, and Studio holds any Open Cloud scopes.

## Publishing is your call

No madblox loop, skill, or companion publishes a place, uploads a paid
asset, or spends Robux. `save_place` saves; it does not publish. When the
game is ready, publish manually in Studio (**File → Publish to Roblox**) and
complete Roblox's own moderation/experience settings. Treat anything that
offers to publish automatically as outside this toolchain.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `STUDIO_MISSING` / `HELPER_MISSING` | Studio absent, or the helper path moved after an update | Install/update Studio; re-check the official helper path |
| `HELPER_NOT_RESPONDING` | Studio hung or MCP server not enabled | Restart Studio, re-enable Studio as MCP server |
| `NO_SESSIONS` | Helper ran but no place is open | Open a place in Studio |
| `MULTIPLE_SESSIONS` | More than one Studio open | Pass the intended `studio_id` explicitly; never guess |
| `PORT_IN_USE` | Companion port conflict | `MADBLOX_BROKER_PORT=0` for ephemeral, or another port |
| `luau-lsp` clean but Studio errors | Standalone analysis has no Roblox API definitions | Treat the headless check as syntax/project typing only; verify in Studio |
| Phantom missing-instance errors | Stale `sourcemap.json` | Regenerate with `rojo sourcemap` before analyzing |
| `Bad CPU type in executable` (Wally on Apple Silicon) | x86_64-only Wally release | Install Rosetta 2 or gate Wally on Linux CI |
| Playtest loop ends `ERROR` in `read_only` | Starting play is a write-class call | Use `approve_edits` or `full_auto` |

## Status: what is and is not proven

Be precise when you rely on this repository:

- **The full prompt → edit → playtest → screenshot loop was not demonstrated
  end to end in the original spike** because Roblox Studio was not installed
  on the development machine. The skills document the official MCP procedure;
  the in-Studio steps are documented procedure, not locally demonstrated fact.
- **The loops have no runner.** They are machine-readable specs you or an
  agent execute.
- **The companion's Electron window was not launched/eyeballed** in its
  development environment; its broker, approval, playtest, and asset logic is
  tested headlessly against a stub MCP server.
- **Argument schemas for some Studio MCP tools are guesses** (for example
  `start_stop_play` and `screen_capture`); tool names and the `studio_id`
  rule come from official docs. Confirm against the live helper when you
  connect.
- **No publishing, no credential handling.** Studio owns Open Cloud scopes.

If a step here fails, the failure is real evidence — report it rather than
working around it. This guide should be updated when a machine with Studio
runs the loop end to end.
