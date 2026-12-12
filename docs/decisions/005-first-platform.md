# 005 — First platform: macOS-first

- **Status:** Proposed — awaiting human approval.
- **Date:** 2026-12-11
- **Decision:** **macOS-first** (Apple Silicon first), Windows second, Linux UNKNOWN/later.

## 1. Evidence

1. **This machine / spike environment is macOS.** macOS 27.0.1, `arm64`; Claude Code
   2.1.337 and Codex CLI 0.174.0 present and signed in; Roblox Studio absent
   (`docs/decisions/001-studio-mcp-spike.md` §2). A macOS-first spike/dev loop can be
   executed here as soon as Studio is installed; no Windows machine was available to
   this spike.
2. **Official MCP path is documented for macOS and Windows** — macOS:
   `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`; Windows:
   `%LOCALAPPDATA%\Roblox\mcp.bat`
   (<https://create.roblox.com/docs/studio/mcp.md>). No official Linux path is documented
   there; Studio-on-Linux availability/support is therefore **UNKNOWN** from primary
   sources read here (research §3.10 notes Roqer relies on Linux/Vinegar, which is a
   third-party compatibility route, not an official one).
3. **Closest templates ship macOS builds, with Windows caveats.** BloxBot (MIT, the
   recommended architecture base) publishes releases for "macOS (Apple Silicon), Windows,
   Debian/Ubuntu" (research §3.8, `research/ropilot-like-roblox-studio.md`, ref [3]:
   <https://github.com/paralov/app-bloxbot-ai>). Genex is a "Windows preview unsigned"
   (research §3.7, ref [21]) — i.e. the other MIT reference app leads with Windows but
   unsigned, a packaging cost macOS-first avoids until proven necessary. Roqer's macOS
   support is explicitly untested (research §3.10, ref [23]) — evidence of a competitor
   gap on macOS, not evidence macOS is hard.
4. **Locality is forced by the architecture.** Studio MCP is a local `stdio` process
   attached to an open Studio session on the user's machine
   (<https://create.roblox.com/docs/studio/mcp.md>; research §4.5), so "platform" means
   "where users run Studio", and each OS needs its own spawn/diagnostics/packaging work.
   Sequencing is unavoidable; choosing the OS we can actually test wins.

## 2. Decision

- **P1 — macOS (Apple Silicon, then Intel UNKNOWN-tested):** companion shell, Studio MCP
  broker, spawn-CLI integration, diagnostics for missing helper/Studio-not-running.
  Target the documented binary path above.
- **P2 — Windows:** same broker over `%LOCALAPPDATA%\Roblox\mcp.bat`; code-signing/
  SmartScreen (BloxBot notes SmartScreen warnings, research §3.8) budgeted explicitly.
- **Later/UNKNOWN — Linux:** only via a supported Studio route; Vinegar-class
  compatibility is **UNKNOWN** as an official path and must not be promised.

## 3. Unknowns (explicit)

- Relative size of the macOS vs Windows Roblox-creator audience: **UNKNOWN** — no primary
  source read here quantifies it. macOS-first is justified by testability + template
  evidence (§1), not by market-share claims, and should be revisited if user evidence
  contradicts it.
- Whether current Roblox Studio runs natively on this machine's macOS version once
  installed: **UNKNOWN** until `001` §4 runbook is executed (Studio was absent).
- Intel Mac support need: **UNKNOWN**.

## 4. Sources

- <https://create.roblox.com/docs/studio/mcp.md>
- `docs/decisions/001-studio-mcp-spike.md` §2 (local probe evidence)
- Repo research §§3.7–3.10, 4.1, 4.5, 7.5: `research/ropilot-like-roblox-studio.md`
  (BloxBot <https://github.com/paralov/app-bloxbot-ai>; Genex
  <https://github.com/genex-games/genex-desktop>; Roqer <https://github.com/S4US/Roqer>)
