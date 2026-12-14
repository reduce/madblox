# madblox

**madblox is a bring-your-own-AI (BYO-AI) companion for Roblox Studio.**
You keep the AI subscription you already pay for — Claude Code, Codex, or a
similar coding agent — and madblox gives that agent a safe, repeatable way
to work on your Roblox game: read the place, edit scripts, playtest in
Studio, look at the evidence, fix, and re-test. The model is yours; the
loop is madblox's.

This repository is the open-source, original-work core of that idea:
reusable agent **skills**, the **loops** that sequence them, and small
**tools** — plus the research that shaped them. A desktop companion app is
the longer-term direction the research recommends (built on Roblox's
official Studio MCP server).

**New here?** Read [`docs/getting-started.md`](docs/getting-started.md) for
a step-by-step guide from host check to a playtested place.

## Repository layout

| Path | What it is |
|---|---|
| [`skills/`](skills/) | madblox's own agent skills (`madblox-studio-loop`, `madblox-rojo-project`, `madblox-playtest-debug`, `madblox-luau-quality`), indexed in [`skills/README.md`](skills/README.md). |
| [`loops/`](loops/) | Agent loop definitions that sequence the skills (`dev-loop`, `playtest-fix-loop`, `ci-gate-loop`). Specs, not a runner. |
| [`tools/`](tools/) | Small helper scripts (starting with the `madblox-doctor.sh` host readiness check). |
| [`devkit-template/`](devkit-template/) | Rokit-pinned Rojo/Wally/StyLua project template with no-Studio CI gates. |
| [`companion/`](companion/) | Studio MCP broker (loopback HTTP, approval gates, playtest, assets, animation). |
| [`research/`](research/) | [`ropilot-like-roblox-studio.md`](research/ropilot-like-roblox-studio.md) — the dated, sourced research behind the design (§§4–6 cover the official Studio MCP landscape, architecture options, and the phased plan the skills follow). |

## Status — honestly

- **Spike #1 found Studio not installed** on the development machine, so
  the full prompt → edit → playtest → screenshot loop is **not yet proven
  locally**. The skills describe the official-MCP workflow from Roblox's
  documentation and the research; treat the in-Studio steps as documented
  procedure, not as locally demonstrated fact, until a machine with
  Studio runs them end to end.
- **Companion broker exists; the Electron window is unverified by eye.**
  Broker, approval, playtest, asset, and animation logic is tested
  headlessly against a stub MCP server, but the GUI was not launched in its
  development environment. No place is ever published automatically.
- **Licence policy is settled:** everything in this repo is original work
  under MIT. See [`NOTICE.md`](NOTICE.md) for credited inspiration
  (MIT/Apache-2.0 patterns) and the GPL/AGPL/source-available/custom
  projects that were reference-only and **not copied**.

## Licence

MIT — see [`LICENSE`](LICENSE). Attribution and inspiration notes are in
[`NOTICE.md`](NOTICE.md).
