# madblox companion — Studio MCP broker skeleton

Desktop companion (issue [#2](https://github.com/reduce/madblox/issues/2)) that
spawns Roblox Studio's official MCP helper (`StudioMCP`) over stdio and
re-exposes it to MCP clients over **loopback HTTP (127.0.0.1 only)**.

**This slice is list / pick / diagnose only** — no agent chat, no tool-call
endpoint, no writes, no publish, no credential handling.

## Run

```bash
cd companion
npm install --no-audit --no-fund
npx tsc --noEmit          # TYPECHECK_OK
npm test                  # build + node:test against the stub MCP server
npm start                 # Electron app (picker + diagnostics + tools)
npm run start:headless    # same broker logic, no GUI: probe, list, exit
```

Headless CLI exit codes: `0` when the helper connects (even with zero
sessions — that is reported as a `NO_SESSIONS` diagnostic), `2` when
Studio/the helper is missing or unresponsive. It never hangs waiting on a
missing binary.

### Environment variables

| Variable | Meaning |
|---|---|
| `MADBLOX_STUDIO_MCP_PATH` | Explicit StudioMCP helper path (overrides platform defaults) |
| `MADBLOX_STUDIO_MCP_CMD` | Explicit helper command line, whitespace-split (path + args) |
| `MADBLOX_BROKER_PORT` | Loopback HTTP port for the Electron app (default `43117`; `0` = ephemeral) |
| `MADBLOX_BROKER_TIMEOUT_MS` | Per-request timeout for handshake / tools/list / tools/call (default `5000`, CLI only) |

## What it does

- **Broker** (`src/broker.ts`): spawns the helper over stdio, completes the
  MCP handshake via the official SDK, caches `tools/list` passthrough, and
  refreshes the session registry via the read-only `list_roblox_studios`
  tool. `start()` never throws and never hangs — every failure is a
  diagnostic.
- **Session registry** (`src/sessions.ts`): normalizes `list_roblox_studios`
  results into picker data keyed by `studio_id`; refuses unknown ids;
  reports `NO_SESSIONS` / `MULTIPLE_SESSIONS` diagnostics.
- **Loopback HTTP** (`src/httpServer.ts`): binds `127.0.0.1` only (any other
  host is refused). `GET /health`, `GET /diagnostics`, `GET /sessions`,
  `POST /sessions/refresh`, `POST /sessions/select`, `GET /tools`,
  `POST /refresh`. There is deliberately **no `tools/call` endpoint** in
  this slice.
- **Diagnostics** (`src/diagnostics.ts`): filesystem-level probe of the
  Studio app + helper (macOS `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`,
  Windows `%LOCALAPPDATA%\Roblox\mcp.bat`), combined with runtime
  diagnostics from the broker. Codes: `OK`, `STUDIO_MISSING`,
  `HELPER_MISSING`, `HELPER_NOT_EXECUTABLE`, `HELPER_NOT_RESPONDING`,
  `HELPER_STALE_OR_INCOMPATIBLE`, `NO_SESSIONS`, `MULTIPLE_SESSIONS`,
  `BROKER_NOT_READY`, `PORT_IN_USE`, `UNKNOWN_STUDIO_ID`. Each carries an
  actionable hint.
- **Electron shell** (`src/main.ts`, `src/preload.ts`, `renderer/`): minimal
  window with a `studio_id` picker, diagnostics panel, and tool list over
  IPC (`contextBridge`, sandbox on, no nodeIntegration). The main process
  is the only GUI-coupled file; all broker logic is GUI-free and tested
  headlessly.
- **Headless CLI** (`src/cli.ts`): `npm run start:headless`.

## Test fixture

`test/stubMcp.ts` is a newline-delimited JSON-RPC MCP server on stdio that
the tests spawn as a stand-in for `StudioMCP`. Env controls:
`STUB_MCP_SESSIONS` (JSON array for `list_roblox_studios`, default two stub
sessions), `STUB_MCP_MODE=exit` (die immediately, like a broken/stale
helper).

## Stack decision log

Recorded 2026-12-11 for issue #2 (binding decision from the assignment,
rationale here):

1. **Electron + TypeScript.** Why: BloxBot (MIT) proves this exact shape —
   Electron main process, `StudioMcpBroker.ts` spawning StudioMCP over
   stdio, re-exposed over streamable HTTP on loopback (research
   `ropilot-like-roblox-studio.md` §3.8, §5 option A, §6 Phase 1). Node is
   present and signed-in tooling on this machine already runs on it
   (docs/decisions/001 §2). TypeScript gives one language for main,
   preload, broker, and tests, and the official MCP SDK ships TypeScript.
2. **Alternative — Tauri: rejected for this slice.** Smaller/camera-friendlier
   binaries, but it pulls in a Rust toolchain this machine's proven path
   does not need, and no BloxBot-equivalent broker exists there to copy.
   Revisit only if packaging size becomes the binding constraint.
3. **Alternative — plain Node/headless service only: rejected as the
   product, kept as the test seam.** Issue #2 asks for a desktop companion
   that launches and lets the user pick a session; a daemon alone is not
   demoable that way. But all logic lives in GUI-free modules behind a
   headless CLI, so it stays testable without launching a window.
4. **Alternative — web editor / Studio plugin transport: rejected**
   (research §5): neither can drive an already-open Studio session the way
   the official stdio MCP server does, and the official server supersedes
   plugin transports (research §4.3).
5. **Official MCP SDK over stdio: adopted.** `@modelcontextprotocol/sdk`
   1.32.2 installed cleanly in ~1.6s here; its CJS client
   (`client/index.js` + `client/stdio.js`) works under our CommonJS build.
   It is wrapped behind `McpClientLike` (`src/mcpClient.ts`) so a future
   hand-rolled JSON-RPC transport would touch one file. (Lesson baked in:
   capture helper stderr via the SDK's `stderr: "pipe"` option, not a
   caller-supplied stream, which `spawn` rejects.)
6. **Electron pinned as a devDependency** (`electron` 45.7.0; binary
   downloads on first `electron` invocation — `npx electron --version`
   verified `v45.7.0` here). Broker/tests never import Electron.
7. **Platform: macOS-first** per docs/decisions/005. The documented macOS
   helper path is the primary target; the documented Windows
   `%LOCALAPPDATA%\Roblox\mcp.bat` path is implemented but **untested**;
   Linux has no documented official path and yields a diagnostic unless
   `MADBLOX_STUDIO_MCP_PATH` is set.
8. **Loopback port default `43117`** is a guess (no collision avoidance
   standard exists); `PORT_IN_USE` is diagnosed and the in-window IPC
   picker keeps working.

## Proven vs blocked

**Proven** (`npm test`, 7/7, `node:test` vs the stub fixture):

- Broker spawns a stdio MCP server, handshakes, and lists tools
  (`list_roblox_studios`, `get_studio_state`, `multi_edit` passthrough).
- Session picker data distinguishes multiple sessions; unknown `studio_id`
  selection is refused without changing the selection;
  `MULTIPLE_SESSIONS` diagnostic names every id.
- Missing helper binary → `HELPER_MISSING` diagnostic, settles
  immediately (no hang, no crash); helper that exits immediately →
  `HELPER_NOT_RESPONDING`; zero sessions → `NO_SESSIONS`.
- HTTP bridge binds `127.0.0.1` only (non-loopback bind refused) and
  serves `/tools`, `/sessions`, `/sessions/select`, `/diagnostics`.
- Headless CLI on this (Studio-less) machine prints `STUDIO_MISSING` with
  install/enable hints and exits `2` in well under a second.
- `npx tsc --noEmit` clean (strict).

**Blocked / not proven here:**

- **Live Studio acceptance is BLOCKED, not claimed.** Roblox Studio is not
  installed on this Mac, so the built-in `StudioMCP` helper does not exist
  (docs/decisions/001-studio-mcp-spike.md §2–3; `tools/madblox-doctor.sh`
  reports `FAIL studio-app` / `FAIL studio-mcp`). To unblock, follow the
  runbook in 001 §4 (install latest Studio, enable Studio as MCP server,
  open a place), then re-run `npm run start:headless` / `npm start` and
  record `list_roblox_studios` against the real helper. Issue #2 stays
  open for that criterion (this PR uses `Refs #2`, not `Closes`).
- **Electron window launch not exercised in this environment.** The
  Electron binary runs (`--version`), and the main/preload/renderer code
  typechecks, but opening the actual window + IPC round-trip needs a
  desktop session to verify by eye. The broker underneath it is proven
  headlessly.
- **Exact `list_roblox_studios` result shape is a guess.** It could not be
  observed without Studio. `parseStudioList` accepts `content[].text`
  JSON, `structuredContent`, bare arrays, and `studios`/`sessions`/
  `results` wrappers, and is unit-tested for each; entries without an id
  are skipped rather than guessed. Confirm against the real helper when
  unblocked and tighten if needed.
- **Windows path untested** (see decision 7).

## Safety

- Loopback-only (`127.0.0.1`); non-loopback binds are refused at startup.
- No credentials are handled, stored, or requested. Studio holds any Open
  Cloud credentials; this slice never asks for keys.
- Read-only surface: the only tool invoked is `list_roblox_studios`; no
  HTTP `tools/call` endpoint exists. No chat, no edits, no publish.
- Official trust warning applies (research §4.1): MCP clients can reach any
  place the user can open in Studio — which is why the picker names every
  `studio_id` and selection is explicit when several sessions are open.
