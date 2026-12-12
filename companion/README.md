# madblox companion — Studio MCP broker skeleton

Desktop companion (issue [#2](https://github.com/reduce/madblox/issues/2)) that
spawns Roblox Studio's official MCP helper (`StudioMCP`) over stdio and
re-exposes it to MCP clients over **loopback HTTP (127.0.0.1 only)**.

**Current slice (issue #3): chat with a user-configured agent, Explorer
selection context, and approval modes** on top of the #2 broker. Writes
exist only behind classification + the approval gate (below); there is
still no publish endpoint owned by madblox, and no credential handling.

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
| `MADBLOX_APPROVAL_MODE` | `read_only` (default) / `approve_edits` / `full_auto` |
| `MADBLOX_PROVIDER_MODE` | `spawn-claude` / `spawn-codex` / `openai` / `fake` (tests) |
| `MADBLOX_CLAUDE_CMD` / `MADBLOX_CODEX_CMD` | Explicit CLI binary for spawn mode (default: `claude` / `codex` on PATH) |
| `MADBLOX_PROVIDER_BASE_URL` | OpenAI-compatible endpoint base URL (default `http://127.0.0.1:11434/v1`) |
| `MADBLOX_PROVIDER_API_KEY` | Optional endpoint API key; omitted = no-key local endpoint. Env-only: never stored or logged |
| `MADBLOX_PROVIDER_MODEL` | Model name for the OpenAI-compatible endpoint |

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
  `POST /sessions/refresh`, `POST /sessions/select`, `GET /tools`
  (each tool annotated with its `toolClass`), `POST /tools/call`,
  `POST /refresh`. `POST /tools/call` accepts `{name, arguments}`
  (also `tool`/`args` or MCP-style `{params:{name,arguments}}`): every
  call is classified and gated before the broker forwards it; denials
  return `403` with a structured diagnostic and never reach Studio.
  Default approval mode over HTTP is `read_only` unless the embedding
  process passes a gate/mode.
- **Diagnostics** (`src/diagnostics.ts`): filesystem-level probe of the
  Studio app + helper (macOS `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP`,
  Windows `%LOCALAPPDATA%\Roblox\mcp.bat`), combined with runtime
  diagnostics from the broker. Codes: `OK`, `STUDIO_MISSING`,
  `HELPER_MISSING`, `HELPER_NOT_EXECUTABLE`, `HELPER_NOT_RESPONDING`,
  `HELPER_STALE_OR_INCOMPATIBLE`, `NO_SESSIONS`, `MULTIPLE_SESSIONS`,
  `BROKER_NOT_READY`, `PORT_IN_USE`, `UNKNOWN_STUDIO_ID`. Each carries an
  actionable hint.
- **Electron shell** (`src/main.ts`, `src/preload.ts`, `renderer/`): window
  with a `studio_id` picker, diagnostics panel, tool list, Explorer tree
  with click-to-attach selection, chat box, approval-mode select, and an
  approve/deny prompt over IPC (`contextBridge`, sandbox on, no
  nodeIntegration). The main process is the only GUI-coupled file; all
  broker/chat/approval logic is GUI-free and tested headlessly. The
  window itself was not launched/eyeballed in this environment.
- **Headless CLI** (`src/cli.ts`): `npm run start:headless`.
- **Tool classification** (`src/toolClassification.ts`): read-class vs
  write-class against the official Studio MCP taxonomy (research §4.1).
  Only explicitly listed observer tools are read-class; **unknown tools
  default to write-class**.
- **Approval engine** (`src/approvals.ts`): `read_only` denies all
  writes; `approve_edits` requires an async approval callback per write
  (deny / timeout / missing callback / callback error all deny);
  `full_auto` allows writes. Every denial is a structured diagnostic
  (`TOOL_WRITE_DENIED_READ_ONLY`, `TOOL_APPROVAL_DENIED`,
  `TOOL_APPROVAL_TIMEOUT`, `TOOL_APPROVAL_UNAVAILABLE`,
  `TOOL_APPROVAL_ERROR`) — never a silent drop. Reads never prompt.
- **Providers** (`src/providers.ts`): one `AgentProvider` interface
  (`probe` + `proposeTurn`) with spawn-CLI, OpenAI-compatible, and fake
  (test double) implementations — see "Provider modes" below.
- **Chat turn loop** (`src/chatTurn.ts`): prompt + Explorer selection
  context (assembled via read-class `inspect_instance` / `script_read`
  calls only) → provider proposes calls → gate per call → executor →
  per-step result + diff summary (old/new text lines where the call
  carries them). GUI-free and unit-tested.

## Tool classification (official Studio MCP taxonomy, research §4.1)

| Class | Tools |
|---|---|
| read | `list_roblox_studios`, `get_studio_state`, `search_game_tree`, `inspect_instance`, `list_place`, `script_read`, `script_search`, `script_grep`, `get_console_output`, `screen_capture`, `http_get`, `search_asset`, `wait_job_finished`, `skill` |
| write | `multi_edit`, `execute_luau`, `start_stop_play`, `character_navigation`, `user_keyboard_input`, `user_mouse_input`, `subagent`, `generate_animation`, `generate_mesh`, `generate_material`, `generate_procedural_model`, `generate_avatar`, `insert_asset`, `upload_image`, `store_image`, `open_place`, `save_place`, `close_place`, `submit_feedback`, `open_cloud_invoke` |
| write (default) | **any unknown tool name** — a Studio-added or renamed tool can never slip through as a read |

Rationale for the non-obvious write-class calls: `execute_luau` runs
arbitrary code; `start_stop_play` and the input/navigation tools mutate
session state; `subagent` may delegate to an acting agent; `open_place` /
`close_place` change the session's place; `save_place` persists mutations;
`open_cloud_invoke` / upload / store / generate tools are publish- or
spend-adjacent. No publish-class tool is exposed without write
classification (and therefore approval gating).

## Provider modes (decision 002 constraints)

- **Spawn-user-CLI** (`spawn-claude` / `spawn-codex`): madblox spawns the
  user's own installed, unmodified Claude Code / Codex CLI; that process
  holds the user's sign-in. madblox never sees, stores, or replays a
  subscription credential (decision 002 mode S). Whether driving a
  user's CLI under a personal subscription is permitted is **UNKNOWN**
  (002 §1–2) — UI copy makes no "bring your plan" claim. Tests exercise
  only the `--version` health probe (plus an injected runner); no real
  subscription turn runs in tests/CI.
- **OpenAI-compatible endpoint** (`openai`): user-supplied base URL +
  optional API key for any OpenAI-compatible endpoint, including local
  no-key servers. Config comes from process env only
  (`MADBLOX_PROVIDER_*`); madblox stores nothing beyond the current
  process env and never logs the key. A missing key sends no
  `Authorization` header (local mode).
- **Fake** (`fake`): scripted test double for the turn loop.

The Electron renderer wires the same APIs: Explorer tree from
`search_game_tree`, click-to-attach selection context, chat send via
`chat:send`, approval-mode select, and an approve/deny prompt driven by
the main process gate callback (timeout or window-close = deny). The
renderer/main are typechecked; launching the window by eye was not done
in this environment.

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

Issue #3 additions (2026-12-11):

9. **Classification defaults unknown → write.** Only the observer tools
   in the official taxonomy (research §4.1) are read-class; everything
   else — including publish/spend-adjacent tools (`save_place`,
   `open_cloud_invoke`, upload/store) — is write-class and gated. A
   future Studio tool can never silently become an unprompted read.
10. **Approval gate is a headless async callback.** Modes
    `read_only` / `approve_edits` / `full_auto`; in `approve_edits` a
    deny, timeout (default 30s), missing callback, or callback error
    all deny with a structured diagnostic. The Electron main process
    supplies a callback that forwards the request (with diff summary)
    to the renderer; no answer = deny. HTTP embeds the same gate, so
    classification + mode enforcement is provable without a GUI.
11. **Providers behind one interface, per decision 002.** (a)
    Spawn-user-CLI: spawn the user's own unmodified Claude Code/Codex;
    madblox holds no subscription credential and makes no "use your
    plan" claim (permission is UNKNOWN). (b) OpenAI-compatible:
    env-only base URL/key/model, local no-key supported, key never
    logged or persisted. (c) Fake scripted double for tests. No real
    subscription turn runs in tests/CI — spawn tests cover the
    `--version` probe and an injected runner only.
12. **Selection context is read-class only.** Chat turns assemble
    attached Explorer nodes via `inspect_instance` (and `script_read`
    for script-looking refs) through the same executor; a failed read
    degrades to a diagnostic, never a write.

## Proven vs blocked

**Proven** (`npm test`, 16/16, `node:test` vs the stub fixture; 7 from #2 + 9 new):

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
- Classification table cases: every §4.1 read tool reads, every write /
  publish-adjacent tool writes, unknown names default to write.
- All three approval modes headlessly: `read_only` denies writes with a
  diagnostic and never executes them; `approve_edits` allows on callback
  true and denies on false / timeout / missing callback / callback
  error; `full_auto` allows (unknown tools allowed with a warn).
- Selection-context assembly against the stub performs only read-class
  calls (`inspect_instance`, `script_read`) and attaches their results.
- Fake-provider end-to-end turns: prompt → proposed `multi_edit` →
  approve → stub applies it (result surfaced, diff summary present);
  deny path leaves the stub untouched.
- HTTP `POST /tools/call`: read allowed in `read_only`; write denied
  `403` + diagnostic; `full_auto` write and unknown-tool (write-class)
  call reach the stub; malformed body `400`.
- Provider probes without any real agent turn: spawn `--version`
  against a stand-in binary (ok) and a missing binary (structured
  diagnostic); OpenAI-compatible `/models` probe via fake fetch —
  no-key local mode sends no `Authorization` header; spawn
  `proposeTurn` parsing via an injected runner.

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
- **Live chat/agent turns are BLOCKED, not claimed.** No real Claude
  Code / Codex subscription turn and no live endpoint turn were run
  (Studio absent here; tests must not drive subscriptions). The spawn
  turn protocol (JSON stdin payload, JSON/NDJSON tool-call parsing,
  `claude -p` / `codex exec` turn args) is a documented **guess** in
  `src/providers.ts` until verified against the user's real CLIs.
  Likewise the exact `search_game_tree` / `inspect_instance` argument
  and result shapes are guesses (research §4.1 names the tools, not
  their schemas); the renderer unwraps plausible MCP envelopes.
  Issue #3's live demo criterion (prompt → approved change visible in
  a real place) stays open until Studio + a user-configured provider
  are exercised by eye (this PR uses `Refs #3`, not `Closes`).

## Safety

- Loopback-only (`127.0.0.1`); non-loopback binds are refused at startup.
- No credentials are handled, stored, or requested. Studio holds any Open
  Cloud credentials; this slice never asks for keys.
- Writes exist only behind classification + approval gating:
  `read_only` (the HTTP/server default) denies every write-class call,
  unknown tools default to write-class, and denials never reach Studio.
  Publish-class tools (`save_place`, `open_cloud_invoke`, upload/store)
  are write-class — never exposed ungated. No subscription credential
  is handled: spawn mode lets the user's own CLI hold its sign-in;
  endpoint keys come from env only and are never stored or logged.
- Official trust warning applies (research §4.1): MCP clients can reach any
  place the user can open in Studio — which is why the picker names every
  `studio_id` and selection is explicit when several sessions are open.
