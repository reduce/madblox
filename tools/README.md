# madblox tools

Small, dependency-light scripts the loops call as steps. Currently one tool:

## `madblox-doctor.sh` — host readiness check

Answers one question before any loop touches Studio: *can this machine run
the Studio loop, and what is missing?* It checks for the Roblox Studio app,
the `StudioMCP` helper binary inside it, an agent CLI (`claude` and/or
`codex`), the Rojo toolchain (`rokit`, `rojo`, `stylua`, `luau-lsp`,
`wally`), Blender, `git`, and `gh`, and prints one line per check.

### Usage

```sh
./tools/madblox-doctor.sh
```

No arguments. Works from any working directory. Requires only bash and
macOS/Linux core utilities (`command`, `test`, `printf`, `head`); the
`StudioMCP` binary is only tested for presence/executability, never run
(it is a stdio MCP server and would block), and tool `--version` probes
run with stdin from `/dev/null` so an LSP-style tool cannot hang the check.

### Output format

One line per check, stable and greppable:

```text
PASS|WARN|FAIL  <check>  <detail>
SUMMARY  pass=<n> warn=<n> fail=<n>
```

`<detail>` is the resolved path (plus the first line of `--version` when the
tool provides one) on success, or what was searched and how to fix it on
failure. Example (a machine without Roblox Studio — the FAILs and the exit
code are the correct, intended signal, not a doctor bug):

```text
FAIL  studio-app  not found in /Applications, ~/Applications, or on PATH (RobloxStudio) -- install Roblox Studio
FAIL  studio-mcp  StudioMCP helper not found ...
```

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No FAILs. WARNs may be present; they never affect the exit code. |
| `1` | At least one FAIL. The Studio loop cannot run on this host as-is. |

### Checks and severity

Required = missing it means a loop step cannot run at all. Severity is what
the doctor emits when the check fails; required checks FAIL, optional
checks WARN.

| Check | What it looks for | Required? | If missing |
| --- | --- | --- | --- |
| `studio-app` | `/Applications/RobloxStudio.app`, `~/Applications/RobloxStudio.app`, or `RobloxStudio` on PATH | **Required** (Studio loop) | FAIL |
| `studio-mcp` | `StudioMCP` inside the app bundle (`Contents/MacOS/StudioMCP` on macOS, per the official docs), or on PATH | **Required** (Studio loop) | FAIL |
| `claude` | `claude` on PATH or in `~/.rokit/bin` | One of `claude`/`codex` required | WARN (individually) |
| `codex` | `codex` on PATH or in `~/.rokit/bin` | One of `claude`/`codex` required | WARN (individually) |
| `agent-cli` | Aggregate: at least one of `claude` / `codex` present | **Required** | FAIL only if *both* are missing |
| `rokit` | PATH or `~/.rokit/bin/rokit` | Required to install project tools, but projects pin and install them — see note | WARN |
| `rojo` | PATH or `~/.rokit/bin/rojo` | Required by the Rojo gates (blocking there) | WARN |
| `stylua` | PATH or `~/.rokit/bin/stylua` | Required by the Rojo gates (blocking there) | WARN |
| `luau-lsp` | PATH or `~/.rokit/bin/luau-lsp` | Required by the Luau quality gate (blocking there) | WARN |
| `wally` | PATH or `~/.rokit/bin/wally` | Optional — only projects with `wally.toml` need it | WARN |
| `blender` | `blender` on PATH, or `/Applications/Blender.app` / `~/Applications/Blender.app` | Optional — only Blender asset steps need it | WARN |
| `git` | `git` on PATH | **Required** (Rojo projects are git working trees; edits must be diffable) | FAIL |
| `gh` | `gh` on PATH | Optional — for the PR workflow, not for running a loop | WARN |

Why the Rojo toolchain is WARN here but blocking inside the loops: those
tools are pinned per project in `rokit.toml` and installed by
`rokit install` as a loop step, so their absence on a freshly cloned machine
is expected and fixable mid-loop. The doctor reports the state; the loop
gates that actually need a tool (`rojo build`, `stylua --check`,
`luau-lsp analyze`) are blocking and will fail loudly if the tool is still
missing when they run. `wally` and `blender` are the genuinely optional
ones: a loop that never touches Wally packages or Blender assets runs fine
without them.

Tool resolution order for every PATH-based check: PATH first, then
`~/.rokit/bin/<tool>` (where rokit installs pinned tools). If a tool is
found only in `~/.rokit/bin`, the detail line shows that path, so the
evidence shows where it came from.

### How the loops invoke the doctor (step 0)

- **`dev-loop`** runs the doctor as its first step with `gate: blocking`,
  `on_fail: abort`. Exit `1` (any FAIL — no Studio, no `StudioMCP`, no agent
  CLI, or no git) stops the loop before Studio is touched; the full doctor
  output is preserved as step evidence. WARN-only results (exit `0`)
  proceed, and the Rojo gates later in the loop block if a warned-about
  tool is still missing by then.
- **`playtest-fix-loop`** has no doctor step of its own: it is entered from
  `dev-loop` (doctor already passed) or invoked directly, in which case the
  skill steps fail fast on their own if Studio is unreachable. Direct
  invokers who want the same guarantee can run the doctor first manually.
- **`ci-gate-loop`** runs the doctor as an **advisory** first step
  (`gate: advisory`, `on_fail: continue`): on a headless CI machine the
  `studio-app` / `studio-mcp` / `agent-cli` FAILs are expected and must not
  block the headless gates. The blocking steps are the gates themselves
  (`rokit install`, `wally install`, `rojo build`, `stylua --check`,
  `rojo sourcemap` + `luau-lsp analyze`).

So, on a machine without Roblox Studio: the doctor correctly FAILs
`studio-app` and `studio-mcp` and exits `1`. That blocks `dev-loop`, and
is exactly why `ci-gate-loop` exists as the no-Studio path.
