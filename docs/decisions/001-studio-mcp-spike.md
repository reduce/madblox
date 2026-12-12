# 001 — Studio MCP spike: exact blocker (Studio not installed on this Mac)

- **Status:** Proposed — awaiting human approval (compliance/platform decisions gate merge)
- **Date:** 2026-12-11
- **Issue:** reduce/madblox#1
- **Outcome:** **Blocker recorded. The prompt → edit → playtest → screenshot loop was NOT
  demonstrated**, because Roblox Studio — which contains the official Studio MCP server — is
  not installed on the machine used for this spike. Nothing was published; no place was
  created, saved, or uploaded. The agent CLIs themselves are present and signed in (below).

## 1. What the loop requires (official mechanism)

- The Roblox Studio MCP server "is built into Roblox Studio", runs as a local process over
  `stdio`, and requires "the latest version of Roblox Studio" plus an MCP client:
  <https://create.roblox.com/docs/studio/mcp> (markdown: <https://create.roblox.com/docs/studio/mcp.md>)
- Official quick-connect clients include **Codex CLI** and **Claude Code**:
  <https://create.roblox.com/docs/studio/mcp.md>
- On macOS the server binary path is
  `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`:
  <https://create.roblox.com/docs/studio/mcp.md>
- The tool surface needed for the loop exists in the official server
  (`multi_edit`, `execute_luau`, `start_stop_play`, `screen_capture`,
  `user_keyboard_input`, `character_navigation`):
  <https://create.roblox.com/docs/studio/mcp> (see also
  `research/ropilot-like-roblox-studio.md` §4.1 in this repo)

## 2. Evidence gathered on this machine (2026-12-11)

Machine: macOS 27.0.1, `arm64` (`uname -m` / `sw_vers -productVersion`).

Verbatim probe output (compact re-run; secrets/redacted fields omitted by construction —
only `loggedIn`/`authMethod`/`subscriptionType` were selected from `claude auth status`):

```
$ uname -m; sw_vers -productVersion
arm64
27.0.1
$ which claude codex
/Users/TheHunta/.nvm/versions/node/v26.12.1/bin/claude
/opt/homebrew/bin/codex
$ claude --version; codex --version
2.1.337 (Claude Code)
codex-cli 0.174.0
$ ls /Applications | grep -i roblox
(exit 1)
$ test -x /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP
MISSING (exit 1)
$ ls -d /Applications/RobloxStudio.app
ls: cannot access '/Applications/RobloxStudio.app': No such file or directory
$ /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP </dev/null
bash: line 8: /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP: No such file or directory
$ claude mcp list | grep -i roblox
(grep exit 1)
$ codex mcp list | grep -i roblox
(grep exit 1)
$ claude auth status | jq -c {loggedIn,authMethod,subscriptionType}
{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"team"}
$ codex login status
Logged in using ChatGPT
$ mdfind RobloxStudio
(done)
```

Additional checks in the same session, all negative for Studio:

- `ls /Applications` (full listing) contains no Roblox entry; `find /Applications -maxdepth 2
  -iname '*roblox*'` and `find /Applications -maxdepth 4 -name 'StudioMCP'` returned nothing.
- `~/Library/Application Support/Roblox` does not exist.
- No running Roblox process (`ps aux | grep -i roblox` → none).

Positive findings (the client side is ready; only the Studio side is missing):

- Claude Code 2.1.337 is installed and reports `{"loggedIn":true,"authMethod":"claude.ai",…}`
  (`claude auth status`, fields selected as above).
- Codex CLI 0.174.0 is installed and reports `Logged in using ChatGPT`
  (`codex login status`).
- Neither client has any Roblox MCP server registered: `claude mcp list` and
  `codex mcp list` contain no `roblox`/`Roblox_Studio` entry (grep exit 1 above). This is
  expected — a server cannot be registered usefully against a binary that does not exist,
  and registering a dead command was deliberately **not** done (non-destructive scope).

## 3. Exact blocker

**Blocker:** Roblox Studio is not installed on this Mac, so the built-in Studio MCP server
(`/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`) does not exist. Without it,
no client (Claude Code, Codex, or any other) can connect, and no
prompt → edit → playtest → screenshot loop can be run on a sample place. This is an
environment blocker, not a finding that the official MCP loop fails: the same
configuration that failed here is the documented, supported configuration
(<https://create.roblox.com/docs/studio/mcp.md>).

Installing Roblox Studio and creating a Roblox account/place are actions outside this
spike's non-destructive scope (they would create accounts/places and require interactive
GUI sign-in); they were not attempted. Whether the account holder's organisation permits
installing Studio on this machine is **UNKNOWN** from primary sources available here.

## 4. To unblock (runbook for the follow-up spike)

1. Install latest Roblox Studio on a machine where that is permitted; confirm:
   `test -x /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`
   (path per <https://create.roblox.com/docs/studio/mcp.md>).
2. In Studio: Assistant → Manage MCP Servers → enable Studio as MCP server / quick-connect
   Claude Code and/or Codex CLI (quick-connect list:
   <https://create.roblox.com/docs/studio/mcp.md>).
   Respect the official warning: "MCP clients can read and modify content in any place you
   can open in Studio, not only the place you have open. Make sure to only connect clients
   you trust." (<https://create.roblox.com/docs/studio/mcp.md>)
3. Verify in the client: `claude mcp list` / `codex mcp list` should show the Roblox
   entry; in Studio the green indicator under "Enable Studio as MCP server" confirms the
   connection (<https://create.roblox.com/docs/studio/mcp.md>).
4. On a throwaway/sample place only (never publish): `list_roblox_studios` →
   `multi_edit`/`execute_luau` a trivial scripted change → `start_stop_play` →
   `screen_capture` → stop. Record tool outputs as evidence.
5. Re-run §2's probe first and paste its output into the follow-up writeup, so
   "Studio was present this time" is evidenced, not asserted.

## 5. What this spike does and does not prove

- Proves: both agent CLIs exist and are signed in on macOS arm64; no Roblox MCP server is
  registered in either (evidence §2).
- Does **not** prove: that Claude Code or Codex can drive this machine's Studio — there is
  no Studio here to drive. The loop remains **UNKNOWN** until §4 is executed.
- Does **not** prove anything about provider-terms permission to route subscriptions
  through a companion — see `002-provider-terms-subscription-routing.md`, which finds the
  Anthropic path materially more constrained than the OpenAI path.

## 6. Sources

- Roblox Creator Hub, "Connect to the Roblox Studio MCP server":
  <https://create.roblox.com/docs/studio/mcp> ·
  markdown: <https://create.roblox.com/docs/studio/mcp.md>
- Repo research §4.1 (tool surface, `studio_id`, trust warning):
  `research/ropilot-like-roblox-studio.md`
- Local probe output: §2 above (commands run 2026-12-11 on macOS 27.0.1 arm64)
