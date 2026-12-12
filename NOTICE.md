# NOTICE

## madblox's own work

The skills, loops, and tools in this repository (`skills/`, `loops/`,
`tools/`, and the root documentation) are original work written for madblox
and released under the MIT licence in [`LICENSE`](LICENSE). No text or code
was copied from the third-party projects listed below. Where a project is
named, it is credited as inspiration or as a reference pattern only, and
its licence governs that project — not madblox.

Toolchain utilities that madblox projects use at arm's length (for example
Rojo, Wally, and StyLua under MPL-2.0, and Rokit under MIT) are installed
by the user through Rokit and are not vendored or redistributed by this
repository; their own licences apply to them.

## Inspiration and attribution (research §3)

These sources were studied while designing madblox's own skills and loops.
Studying an idea or a pattern is not the same as copying its expression:
the wording, structure, and code in this repository are madblox's own.

Licence-clean patterns (MIT / Apache-2.0 — may be studied and credited):

- **EL4CTEO/roblox-skills** (MIT) — a Roblox agent-skills pack; credited as
  a pattern for keeping Luau guidance current and CI-checked.
- **gamedev-skills/awesome-gamedev-agent-skills** (Apache-2.0) — a
  cross-engine skills library with a router; credited as a pattern for
  skill indexing and routing.
- **paralov/app-bloxbot-ai (BloxBot)** (MIT) — a desktop app built on
  Roblox's official Studio MCP server; credited as an architectural pattern
  for brokering Studio MCP locally.
- **genex-games/genex-desktop (Genex)** (MIT) — a multi-engine desktop app
  pattern in which a user's own coding agent drives the engine.
- **dillydog580/animate-roblox-characters** (MIT for its own code) —
  credited for its audit-oriented animation workflow pattern. Its bundled
  GPL-3.0 extension and its separately-sourced rig assets were **not**
  copied or redistributed; madblox covers no animation pipeline yet.

Reference-only — **not copied** (GPL / AGPL / source-available / custom):

- **ahujasid/mcp-for-blender** (GPL-3.0) — reference only.
- **wrong-nebula/sculta** (GPL-3.0) — reference only.
- **S4US/Roqer** (AGPL-3.0-or-later) — reference only, as a feature
  checklist. No Roqer code or text is included.
- **mifsopo1/MifBlender** (split licence: add-on MIT, MCP server
  source-available custom licence) — reference only. No server code, and
  no modified copy of the server, is included.
- **SyphoDev-yt/roblox-ai-skills** (custom free licence, not OSI; no paid
  bundles) — reference only. No skills text is included.

If any of the above projects is ever used beyond reference — for example,
run as a separate external process that the user installs themselves — that
use must respect the project's own licence at the time of use. Nothing in
this file grants rights in third-party work.
